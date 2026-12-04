import { isCheckViolation, isExclusionViolation, type Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { endCoverageOnMove, reassignContractEquipment } from '../contracts/service';
import { changeSiteIn, lockSite, type SiteInput, type SiteView } from '../customers/service';
import { todayInTaipei } from '../maintenance/due-dates';
import { reassignScheduleEquipment, reassignTaskEquipment } from '../maintenance/service';
import { reassignVisitEquipment } from '../visits/service';
import { reassignWorkOrderEquipment } from '../work-orders/service';
import {
  closeOpenLocation,
  listEquipment,
  deleteEquipment,
  insertLocation,
  lockEquipmentAll,
  relocateEquipment,
  type EquipmentRow,
} from './repository';
import { EquipmentError, fieldsOf, findEquipment } from './service';

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

const snapshotOf = (e: EquipmentRow) => ({ siteId: e.siteId, ...fieldsOf(e) });

/**
 * 搬到另一個據點（GLOSSARY「位置歷程」）：結束舊據點的期間、開始新據點的期間，店內位置清空、別名保留。
 * 設備換了客戶時，同一個交易內結束舊客戶合約對它的涵蓋（搬移日為台北時間的今天）。
 */
export function moveEquipment(deps: Deps, actor: Actor, id: string, siteId: string): Promise<EquipmentRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    if ((await lockEquipmentAll(tx, [id])).length === 0) throw new EquipmentError('equipment_not_found');
    const current = (await findEquipment(tx, id))!;
    // 鎖住新據點，客戶改掛（changeSite）與搬入不會交錯，涵蓋才不會依過時的客戶判斷。
    const site = await lockSite(tx, siteId);
    if (!site) throw new EquipmentError('site_not_found');
    if (site.id === current.siteId) throw new EquipmentError('same_site');

    const now = deps.clock.now();
    await closeOpenLocation(tx, id, now);
    await insertLocation(tx, { providerId: actor.providerId, equipmentId: id, siteId: site.id, startedAt: now });
    await relocateEquipment(tx, id, site.id);
    await endCoverageOnMove(tx, deps.clock, actor, { equipmentId: id, newCustomerId: site.customerId, movedOn: todayInTaipei(now) });

    const equipment = (await findEquipment(tx, id))!;
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'equipment.moved',
      targetType: 'equipment',
      targetId: id,
      before: { siteId: current.siteId, location: current.location },
      after: { siteId: equipment.siteId, location: equipment.location },
    });
    return equipment;
  });
}

/**
 * 修改據點。改掛到另一個客戶（含退回客戶待確認）時，據點上每台設備舊客戶合約的涵蓋在同一交易內於今天（台北時間）結束，
 * 與設備搬店同一條規則；沒換客戶（只改名稱、地址或改掛同一客戶）不影響涵蓋。
 */
export function changeSite(deps: Deps, actor: Actor, id: string, patch: Partial<SiteInput>): Promise<SiteView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const { site, previousCustomerId } = await changeSiteIn(tx, deps.clock, actor, id, patch);
    if (site.customerId !== previousCustomerId) {
      const movedOn = todayInTaipei(deps.clock.now());
      for (const equipment of await listEquipment(tx, id)) {
        await endCoverageOnMove(tx, deps.clock, actor, { equipmentId: equipment.id, newCustomerId: site.customerId, movedOn });
      }
    }
    return site;
  });
}

async function mergedTasks(tx: Tx, fromId: string, toId: string) {
  const { moved, dropped } = await reassignTaskEquipment(tx, fromId, toId);
  return { maintenanceTasks: moved, maintenanceTasksDropped: dropped };
}

/**
 * 合併重複的設備：保留 keepId，把 duplicateId 的工單關聯、到場紀錄（檢查、用料、工時）、合約成員、保養排程與定保任務
 * 移到保留的設備上（保留的設備在同一排程同一到期日已有任務時，被合併的那筆任務連同檢查結果捨棄），再刪除被合併的設備（它的位置歷程一併刪除，內容留在操作紀錄）。
 * 引用設備的新資料表要在這裡補上改指向，test/relocation.test.ts 會掃描外鍵確認沒有漏。
 */
export async function mergeEquipment(deps: Deps, actor: Actor, keepId: string, duplicateId: string): Promise<EquipmentRow> {
  if (keepId === duplicateId) throw new EquipmentError('same_equipment');
  try {
    return await withProvider(deps.sql, actor.providerId, async (tx) => {
      if ((await lockEquipmentAll(tx, [keepId, duplicateId])).length < 2) throw new EquipmentError('equipment_not_found');
      const keep = (await findEquipment(tx, keepId))!;
      const duplicate = (await findEquipment(tx, duplicateId))!;

      const moved = {
        workOrders: await reassignWorkOrderEquipment(tx, duplicateId, keepId),
        ...(await reassignVisitEquipment(tx, duplicateId, keepId)),
        contracts: await reassignContractEquipment(tx, duplicateId, keepId),
        schedules: await reassignScheduleEquipment(tx, duplicateId, keepId),
        ...(await mergedTasks(tx, duplicateId, keepId)),
      };
      await deleteEquipment(tx, duplicateId);

      await recordOperation(tx, deps.clock, {
        providerId: actor.providerId,
        actorAccountId: actor.accountId,
        action: 'equipment.merged',
        targetType: 'equipment',
        targetId: keepId,
        before: { merged: { id: duplicateId, ...snapshotOf(duplicate) }, keep: snapshotOf(keep) },
        after: { mergedInto: keepId, moved },
      });
      return keep;
    });
  } catch (error) {
    // 排除約束是 DEFERRABLE，在 COMMIT 才擋下；工時相加超過單列上限（24 小時）違反 CHECK。
    if (isExclusionViolation(error)) throw new EquipmentError('merge_coverage_conflict');
    if (isCheckViolation(error)) throw new EquipmentError('merge_labor_overflow');
    throw error;
  }
}
