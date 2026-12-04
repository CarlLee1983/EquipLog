import type { Clock } from '../../clock';
import type { Sql } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { coverageOn } from '../contracts/service';
import { findEquipment } from '../equipment/service';
import { createUnassignedWorkOrderInTx, linkWorkOrderEquipment } from '../work-orders/service';
import { addDays, dueDates, taipeiDayWindow, todayInTaipei } from './due-dates';
import { findCurrentVersion, listSchedules, type ScheduleRow, type TemplateVersion } from './repository';
import { findUnvisitedWorkOrderFor, getHorizonDays, insertTask, listTaskKeys, lockGeneration, taskKey } from './tasks-repository';

type Deps = { sql: Sql; clock: Clock };

export interface GenerationResult {
  /** 產生範圍：台北時間今天（含）到 through（含）。 */
  today: string;
  through: string;
  tasksCreated: number;
  /** 本次動到的定保工單；created 為 false 表示併進既有、還沒到場的工單。 */
  workOrders: { id: string; number: number; siteId: string; dueOn: string; created: boolean }[];
  /** 範圍內到期、但設備在到期日已不在排程的合約內而略過的筆數。 */
  skippedUncovered: number;
}

interface Candidate {
  schedule: ScheduleRow;
  equipmentId: string;
  dueOn: string;
}

/** 範圍內每個（排程、設備、到期日），依到期日與排程建立順序。 */
function candidatesIn(schedules: ScheduleRow[], from: string, to: string): Candidate[] {
  return schedules
    .flatMap((schedule) =>
      dueDates(schedule, from, to).flatMap((dueOn) => schedule.equipmentIds.map((equipmentId) => ({ schedule, equipmentId, dueOn }))),
    )
    .sort((a, b) => a.dueOn.localeCompare(b.dueOn));
}

/**
 * 每日產生作業：為台北時間今天起、未來 N 天（每維保商設定，預設 14）內到期的（排程、設備、到期日）建立定保任務，
 * 同據點同到期日合併成一張定保工單，並複製「建立當下」的範本版本。
 * 設備在到期日不在排程的合約內就不產生；已存在的任務（含被取消的定保工單上的）不重複產生。
 * 整個作業在同一個交易內、以維保商為單位排隊，並行或重跑都不會多出任務。
 */
export function generateMaintenanceTasks(deps: Deps, providerId: string): Promise<GenerationResult> {
  return withProvider(deps.sql, providerId, async (tx) => {
    await lockGeneration(tx, providerId);
    const today = todayInTaipei(deps.clock.now());
    const through = addDays(today, await getHorizonDays(tx));
    const existing = await listTaskKeys(tx, today, through);

    let skippedUncovered = 0;
    const fresh: Candidate[] = [];
    for (const candidate of candidatesIn(await listSchedules(tx), today, through)) {
      const { schedule, equipmentId, dueOn } = candidate;
      if (existing.has(taskKey(schedule.id, equipmentId, dueOn))) continue;
      // 涵蓋要來自排程所屬的合約：設備換了客戶、被移出合約，或另一份合約接手，這份排程都不再為它產生。
      if ((await coverageOn(tx, equipmentId, dueOn))?.contractId !== schedule.contractId) {
        skippedUncovered++;
        continue;
      }
      fresh.push(candidate);
    }

    const templates = new Map<string, TemplateVersion>();
    const siteOf = new Map<string, string>();
    const groups = new Map<string, Candidate[]>();
    for (const candidate of fresh) {
      if (!siteOf.has(candidate.equipmentId)) siteOf.set(candidate.equipmentId, (await findEquipment(tx, candidate.equipmentId))!.siteId);
      const key = `${candidate.dueOn}|${siteOf.get(candidate.equipmentId)}`;
      groups.set(key, [...(groups.get(key) ?? []), candidate]);
    }

    const result: GenerationResult = { today, through, tasksCreated: 0, workOrders: [], skippedUncovered };
    for (const group of groups.values()) {
      const { dueOn } = group[0]!;
      const siteId = siteOf.get(group[0]!.equipmentId)!;
      const equipmentIds = [...new Set(group.map((c) => c.equipmentId))];
      const joined = await findUnvisitedWorkOrderFor(tx, siteId, dueOn);
      if (joined) await linkWorkOrderEquipment(tx, providerId, joined.id, equipmentIds);
      const workOrder =
        joined ??
        (await createUnassignedWorkOrderInTx(tx, deps.clock, providerId, {
          kind: 'preventive',
          siteId,
          equipmentIds,
          reportedText: `定期保養（到期日 ${dueOn}）`,
          calledAt: deps.clock.now(),
          // 約定時段 = 到期日當天，技師的「今日指派」從到期日起才會出現。
          scheduledStart: taipeiDayWindow(dueOn).start,
          scheduledEnd: taipeiDayWindow(dueOn).end,
          sourceWorkOrderId: null,
        }));
      result.workOrders.push({ id: workOrder.id, number: workOrder.number, siteId, dueOn, created: joined === null });

      for (const { schedule, equipmentId } of group) {
        if (!templates.has(schedule.templateId)) templates.set(schedule.templateId, (await findCurrentVersion(tx, schedule.templateId))!);
        const version = templates.get(schedule.templateId)!;
        await insertTask(tx, {
          providerId,
          scheduleId: schedule.id,
          equipmentId,
          dueOn,
          workOrderId: workOrder.id,
          template: { id: schedule.templateId, version: version.version, name: version.name },
          items: version.items,
          createdAt: deps.clock.now(),
        });
        result.tasksCreated++;
      }
    }
    return result;
  });
}

export interface ProviderGeneration {
  providerId: string;
  result?: GenerationResult;
  /** 該維保商的作業失敗時的訊息；一家失敗不影響其他維保商。 */
  error?: string;
}

/**
 * 替所有維保商各跑一次每日產生作業（排程器與管理指令用）。維保商清單要跨維保商讀，所以走擁有者連線 admin；
 * 實際產生仍走受 RLS 約束的 app 連線，與 API 內的路徑相同。
 */
export async function generateForAllProviders(connections: { admin: Sql; app: Sql }, clock: Clock): Promise<ProviderGeneration[]> {
  const providers = await connections.admin`SELECT id FROM providers ORDER BY created_at, id`;
  const outcomes: ProviderGeneration[] = [];
  for (const { id } of providers) {
    try {
      outcomes.push({ providerId: id, result: await generateMaintenanceTasks({ sql: connections.app, clock }, id) });
    } catch (error) {
      outcomes.push({ providerId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}
