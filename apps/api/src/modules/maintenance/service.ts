import type { Clock } from '../../clock';
import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { lockContractInTx, uncoveredEquipmentInTx } from '../contracts/service';
import { dueDates, todayInTaipei } from './due-dates';
import {
  findCurrentVersion,
  findSchedule,
  insertSchedule,
  insertTemplate,
  insertVersion,
  listCurrentTemplates,
  listSchedules,
  listVersions,
  lockTemplate,
  templateExists,
  type ScheduleRow,
  type TemplateItem,
  type TemplateRow,
  type TemplateVersion,
} from './repository';

export { reassignScheduleEquipment } from './repository';
export { reassignTaskEquipment } from './tasks-repository';
export type { ItemType, ScheduleRow, TemplateItem, TemplateRow, TemplateVersion } from './repository';

export type MaintenanceErrorCode =
  | 'template_not_found'
  | 'schedule_not_found'
  | 'contract_not_found'
  | 'equipment_not_in_contract'
  | 'period_outside_contract'
  | 'invalid_period';

export class MaintenanceError extends Error {
  constructor(
    readonly code: MaintenanceErrorCode,
    /** 造成錯誤的設備（不在合約內、或合約沒有涵蓋整段排程期間）。 */
    readonly equipmentIds: string[] = [],
  ) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

export type TemplateView = TemplateRow & { versions: TemplateVersion[] };

export interface TemplateInput {
  name: string;
  items: TemplateItem[];
}

export interface NewSchedule {
  contractId: string;
  templateId: string;
  equipmentIds: string[];
  intervalMonths: number;
  startOn: string;
  endOn: string;
}

/** 固定欄位順序、只留該類型有的欄位，讓「有沒有實際變更」的比較不受 jsonb 重排鍵順序影響。 */
const canonicalItem = (item: TemplateItem): TemplateItem =>
  item.type === 'number'
    ? { name: item.name, type: item.type, required: item.required, unit: item.unit, min: item.min, max: item.max }
    : { name: item.name, type: item.type, required: item.required };

const snapshot = (version: Pick<TemplateVersion, 'version' | 'name' | 'items'>) => ({
  version: version.version,
  name: version.name,
  items: version.items.map(canonicalItem),
});

const sameContent = (a: TemplateInput, b: TemplateInput) =>
  JSON.stringify({ name: a.name, items: a.items.map(canonicalItem) }) === JSON.stringify({ name: b.name, items: b.items.map(canonicalItem) });

async function templateView(tx: Tx, id: string): Promise<TemplateView> {
  const versions = await listVersions(tx, id);
  const current = versions[versions.length - 1]!;
  return { id, ...current, versions };
}

export function createTemplate(deps: Deps, actor: Actor, input: TemplateInput): Promise<TemplateView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const now = deps.clock.now();
    const id = await insertTemplate(tx, actor.providerId, now);
    const version = { version: 1, name: input.name, items: input.items.map(canonicalItem), createdAt: now };
    await insertVersion(tx, { ...version, providerId: actor.providerId, templateId: id });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'maintenance_template.created',
      targetType: 'maintenance_template',
      targetId: id,
      before: null,
      after: snapshot(version),
    });
    return templateView(tx, id);
  });
}

export function listTemplates(deps: Deps, providerId: string): Promise<TemplateRow[]> {
  return withProvider(deps.sql, providerId, (tx) => listCurrentTemplates(tx));
}

export function getTemplate(deps: Deps, providerId: string, id: string): Promise<TemplateView> {
  return withProvider(deps.sql, providerId, async (tx) => {
    if (!(await templateExists(tx, id))) throw new MaintenanceError('template_not_found');
    return templateView(tx, id);
  });
}

/** 修改名稱或項目：新增一個版本，舊版本保留。內容沒有實際變更就不新增版本、不留紀錄。 */
export function reviseTemplate(deps: Deps, actor: Actor, id: string, patch: Partial<TemplateInput>): Promise<TemplateView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    if (!(await lockTemplate(tx, id))) throw new MaintenanceError('template_not_found');
    const current = (await findCurrentVersion(tx, id))!;
    const next: TemplateInput = { name: patch.name ?? current.name, items: patch.items ?? current.items };
    if (sameContent(current, next)) return templateView(tx, id);
    const version = { version: current.version + 1, name: next.name, items: next.items.map(canonicalItem), createdAt: deps.clock.now() };
    await insertVersion(tx, { ...version, providerId: actor.providerId, templateId: id });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'maintenance_template.updated',
      targetType: 'maintenance_template',
      targetId: id,
      before: snapshot(current),
      after: snapshot(version),
    });
    return templateView(tx, id);
  });
}

/**
 * 在合約下建立排程。鎖住合約後檢查：期間（起訖日皆含）落在合約期間內、設備都在這份合約內且合約涵蓋整段排程期間；
 * 合約的修改也鎖同一列，所以檢查與寫入之間合約不會被改。
 */
export function createSchedule(deps: Deps, actor: Actor, input: NewSchedule): Promise<ScheduleRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    if (input.endOn < input.startOn) throw new MaintenanceError('invalid_period');
    const contract = await lockContractInTx(tx, input.contractId);
    if (!contract) throw new MaintenanceError('contract_not_found');
    if (!(await templateExists(tx, input.templateId))) throw new MaintenanceError('template_not_found');
    if (input.startOn < contract.startOn || input.endOn > contract.endOn) throw new MaintenanceError('period_outside_contract');
    const uncovered = await uncoveredEquipmentInTx(tx, input.contractId, input.equipmentIds, input.startOn, input.endOn);
    if (uncovered.length > 0) throw new MaintenanceError('equipment_not_in_contract', uncovered);

    const id = await insertSchedule(tx, { ...input, providerId: actor.providerId, createdAt: deps.clock.now() });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'maintenance_schedule.created',
      targetType: 'maintenance_schedule',
      targetId: id,
      before: null,
      after: { ...input, equipmentIds: [...input.equipmentIds].sort() },
    });
    return (await findSchedule(tx, id))!;
  });
}

/**
 * 這份合約下、依合約目前內容（期間與設備清單）已不成立的排程識別碼：期間超出合約，或有設備不再被合約涵蓋整段排程期間。
 * 合約修改（changeContract）在自己的交易內寫入後呼叫，有結果就整筆回復，所以事後縮短期間、移除設備都不會留下超出合約的排程。
 */
export async function schedulesOutsideContract(tx: Tx, contractId: string): Promise<string[]> {
  const contract = await lockContractInTx(tx, contractId);
  if (!contract) return [];
  const broken: string[] = [];
  for (const schedule of await listSchedules(tx, contractId)) {
    const outside = schedule.startOn < contract.startOn || schedule.endOn > contract.endOn;
    if (outside || (await uncoveredEquipmentInTx(tx, contractId, schedule.equipmentIds, schedule.startOn, schedule.endOn)).length > 0) broken.push(schedule.id);
  }
  return broken;
}

export function listProviderSchedules(deps: Deps, providerId: string, contractId?: string): Promise<ScheduleRow[]> {
  return withProvider(deps.sql, providerId, (tx) => listSchedules(tx, contractId));
}

export function getSchedule(deps: Deps, providerId: string, id: string): Promise<ScheduleRow> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const schedule = await findSchedule(tx, id);
    if (!schedule) throw new MaintenanceError('schedule_not_found');
    return schedule;
  });
}

/** 排程的到期日（固定日曆）；from 預設為台北時間的今天，to 預設為排程結束日。 */
export async function scheduleDueDates(
  deps: Deps,
  providerId: string,
  id: string,
  range: { from?: string; to?: string },
): Promise<string[]> {
  const schedule = await getSchedule(deps, providerId, id);
  return dueDates(schedule, range.from ?? todayInTaipei(deps.clock.now()), range.to);
}
