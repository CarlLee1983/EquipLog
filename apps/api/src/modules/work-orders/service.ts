import type { Clock } from '../../clock';
import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { listProviderTechnicians } from '../accounts/service';
import { recordOperation } from '../audit/service';
import { hasAnyRole, type Role } from '../auth/roles';
import type { AuthDeps } from '../auth/service';
import { hasLockedDetails } from '../billing/repository';
import { CustomerError, findCustomerIn, findSiteIn, getCustomer, getSite, type CustomerView, type SiteView } from '../customers/service';
import { listProviderEquipment } from '../equipment/service';
import { todayInTaipei } from '../maintenance/due-dates';
import {
  assignmentsOf,
  callsOf,
  equipmentIdsOf,
  findWorkOrder,
  getReworkWindowDays,
  insertCall,
  insertEquipmentLinks,
  insertWorkOrder,
  isAssigned,
  isAssignedToSite as isAssignedToSiteRow,
  latestCompletedSince,
  latestSummaryByEquipment,
  listAssignedOpen,
  listOpenSummariesBySites,
  listWorkOrders,
  lockWorkOrder,
  replaceAssignments,
  summariesByIds,
  updateDispatch,
  updateStatus,
  type AssignmentRow,
  type CallRow,
  type PersonSnapshot,
  type WorkOrderFilter,
  type WorkOrderRow,
  type WorkOrderSummary,
} from './repository';
import { CLOSED_STATUSES, type WorkOrderKind, type WorkOrderStatus } from './status';

export { findWorkOrder, getReworkWindowDays, insertEquipmentLinks as linkWorkOrderEquipment, lockWorkOrder, reassignEquipment as reassignWorkOrderEquipment } from './repository';
export type { PersonSnapshot, WorkOrderSummary } from './repository';

const DAY_MS = 24 * 60 * 60 * 1000;

export type WorkOrderErrorCode =
  | 'site_not_found'
  | 'work_order_not_found'
  | 'contact_not_found'
  | 'equipment_not_at_site'
  | 'invalid_technician'
  | 'lead_required'
  | 'work_order_closed'
  | 'billing_locked'
  | 'not_assigned'
  | 'invalid_transition'
  | 'service_sheet_unsigned'
  | 'responsible_not_found';

export class WorkOrderError extends Error {
  constructor(readonly code: WorkOrderErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

/** 從據點或其客戶的聯絡人挑選（contactId），或直接手打。 */
export type PersonInput = { contactId: string } | PersonSnapshot;

export interface AssignmentInput {
  leadTechnicianId: string | null;
  assistantTechnicianIds: string[];
}

export interface CreateWorkOrderInput {
  kind: WorkOrderKind;
  siteId: string;
  equipmentIds: string[];
  reportedText: string;
  reporter: PersonInput | null;
  siteContact: PersonInput | null;
  impact: string | null;
  /** 省略即現在。 */
  calledAt?: Date;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  assignment: AssignmentInput;
}

export interface WorkOrderView extends WorkOrderRow {
  equipmentIds: string[];
  leadTechnicianId: string | null;
  assistantTechnicianIds: string[];
  /** 第一通以外補記的來電，依來電時間排列；第一通在工單本身。 */
  calls: CallRow[];
}

const sameFields = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

export async function toViews(tx: Tx, rows: WorkOrderRow[]): Promise<WorkOrderView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [equipment, assignments, calls] = await Promise.all([equipmentIdsOf(tx, ids), assignmentsOf(tx, ids), callsOf(tx, ids)]);
  return rows.map((row) => {
    const mine = assignments.get(row.id) ?? [];
    return {
      ...row,
      equipmentIds: equipment.get(row.id) ?? [],
      leadTechnicianId: mine.find((a) => a.role === 'lead')?.accountId ?? null,
      assistantTechnicianIds: mine.filter((a) => a.role === 'assistant').map((a) => a.accountId),
      calls: calls.get(row.id) ?? [],
    };
  });
}

export async function viewOf(tx: Tx, id: string): Promise<WorkOrderView> {
  const row = await findWorkOrder(tx, id);
  if (!row) throw new WorkOrderError('work_order_not_found');
  return (await toViews(tx, [row]))[0]!;
}

const isOpen = (status: WorkOrderStatus) => !CLOSED_STATUSES.includes(status);

export interface SiteContext {
  site: SiteView;
  customer: CustomerView | null;
}

export async function loadSiteContext(deps: Deps, providerId: string, siteId: string): Promise<SiteContext> {
  try {
    const site = await getSite(deps, providerId, siteId);
    const customer = site.customerId === null ? null : await getCustomer(deps, providerId, site.customerId);
    return { site, customer };
  } catch (error) {
    throw error instanceof CustomerError ? new WorkOrderError('site_not_found') : error;
  }
}

export function resolvePerson(input: PersonInput | null, context: SiteContext): PersonSnapshot | null {
  if (input === null) return null;
  if (!('contactId' in input)) return { name: input.name, phone: input.phone, role: input.role };
  const contact = [...context.site.contacts, ...(context.customer?.contacts ?? [])].find((c) => c.id === input.contactId);
  if (!contact) throw new WorkOrderError('contact_not_found');
  return { name: contact.name, phone: contact.phone, role: contact.role };
}

async function assertEquipmentAtSite(deps: Deps, providerId: string, siteId: string, equipmentIds: string[]): Promise<void> {
  if (equipmentIds.length === 0) return;
  const atSite = new Set((await listProviderEquipment(deps, providerId, siteId)).map((e) => e.id));
  if (!equipmentIds.every((id) => atSite.has(id))) throw new WorkOrderError('equipment_not_at_site');
}

/** 主責一位、協助另計；協助不能獨自存在，同一人不重複計入。回傳整理後的指派列。 */
async function resolveAssignments(deps: Deps, providerId: string, input: AssignmentInput): Promise<AssignmentRow[]> {
  const assistants = [...new Set(input.assistantTechnicianIds)].filter((id) => id !== input.leadTechnicianId);
  if (input.leadTechnicianId === null) {
    if (assistants.length > 0) throw new WorkOrderError('lead_required');
    return [];
  }
  const technicians = new Set((await listProviderTechnicians(deps, providerId)).map((t) => t.id));
  if (![input.leadTechnicianId, ...assistants].every((id) => technicians.has(id))) throw new WorkOrderError('invalid_technician');
  return [
    { accountId: input.leadTechnicianId, role: 'lead' },
    ...assistants.map((accountId): AssignmentRow => ({ accountId, role: 'assistant' })),
  ];
}

const assignmentSnapshot = (w: Pick<WorkOrderView, 'status' | 'leadTechnicianId' | 'assistantTechnicianIds' | 'scheduledStart' | 'scheduledEnd'>) => ({
  status: w.status,
  leadTechnicianId: w.leadTechnicianId,
  assistantTechnicianIds: w.assistantTechnicianIds,
  scheduledStart: w.scheduledStart,
  scheduledEnd: w.scheduledEnd,
});

/** 誰在讀：櫃檯、對帳人員、負責人看全部工單；只有技師角色的帳號只看指派給自己的。 */
export interface Viewer {
  accountId: string;
  seesAll: boolean;
}

export const viewerOf = (account: { id: string; roles: readonly Role[] }): Viewer => ({
  accountId: account.id,
  seesAll: hasAnyRole(account.roles, ['counter', 'reconciler']),
});

export async function createWorkOrder(deps: Deps, actor: Actor, input: CreateWorkOrderInput): Promise<WorkOrderView> {
  const context = await loadSiteContext(deps, actor.providerId, input.siteId);
  const equipmentIds = [...new Set(input.equipmentIds)];
  await assertEquipmentAtSite(deps, actor.providerId, input.siteId, equipmentIds);
  const assignments = await resolveAssignments(deps, actor.providerId, input.assignment);
  const reporter = resolvePerson(input.reporter, context);
  const siteContact = resolvePerson(input.siteContact, context);
  const { site, customer } = context;
  const now = deps.clock.now();

  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const created = await insertWorkOrder(tx, {
      providerId: actor.providerId,
      kind: input.kind,
      status: assignments.length > 0 ? 'dispatched' : 'pending_dispatch',
      siteId: site.id,
      site: { name: site.name, address: site.address, phone: site.phone },
      customer: customer && {
        id: customer.id,
        brandName: customer.brandName,
        taxId: customer.taxId,
        invoiceTitle: customer.invoiceTitle,
      },
      reportedText: input.reportedText,
      reporter,
      siteContact,
      impact: input.impact,
      calledAt: input.calledAt ?? now,
      scheduledStart: input.scheduledStart,
      scheduledEnd: input.scheduledEnd,
      createdAt: now,
    });
    await insertEquipmentLinks(tx, actor.providerId, created.id, equipmentIds);
    await replaceAssignments(tx, actor.providerId, created.id, assignments, now);
    const view = await viewOf(tx, created.id);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'work_order.created',
      targetType: 'work_order',
      targetId: created.id,
      before: null,
      after: { kind: view.kind, siteId: view.siteId, equipmentIds: view.equipmentIds, ...assignmentSnapshot(view) },
    });
    return view;
  });
}

export interface SystemWorkOrderInput {
  kind: WorkOrderKind;
  siteId: string;
  equipmentIds: string[];
  reportedText: string;
  calledAt: Date;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  /** 巡檢異常另開的急修工單記下產生它的工單。 */
  sourceWorkOrderId: string | null;
}

/**
 * 在呼叫端的交易內建立「待派工」工單，給系統自己產生的工單用（每日定保、異常另開的急修）：沒有報修人與現場聯絡人，
 * 據點與客戶快照取交易內目前的內容。設備屬於據點由呼叫端保證，操作紀錄也由呼叫端決定要不要寫。
 */
export async function createUnassignedWorkOrderInTx(tx: Tx, clock: Clock, providerId: string, input: SystemWorkOrderInput): Promise<WorkOrderRow> {
  const site = await findSiteIn(tx, input.siteId);
  if (!site) throw new WorkOrderError('site_not_found');
  const customer = site.customerId === null ? null : await findCustomerIn(tx, site.customerId);
  const created = await insertWorkOrder(tx, {
    providerId,
    kind: input.kind,
    status: 'pending_dispatch',
    siteId: site.id,
    site: { name: site.name, address: site.address, phone: site.phone },
    customer: customer && { id: customer.id, brandName: customer.brandName, taxId: customer.taxId, invoiceTitle: customer.invoiceTitle },
    reportedText: input.reportedText,
    reporter: null,
    siteContact: null,
    impact: null,
    calledAt: input.calledAt,
    scheduledStart: input.scheduledStart,
    scheduledEnd: input.scheduledEnd,
    sourceWorkOrderId: input.sourceWorkOrderId,
    createdAt: clock.now(),
  });
  await insertEquipmentLinks(tx, providerId, created.id, input.equipmentIds);
  return created;
}

export function getWorkOrder(deps: Deps, providerId: string, id: string): Promise<WorkOrderView> {
  return withProvider(deps.sql, providerId, (tx) => viewOf(tx, id));
}

export function listProviderWorkOrders(deps: Deps, providerId: string, filter: WorkOrderFilter): Promise<WorkOrderView[]> {
  return withProvider(deps.sql, providerId, async (tx) => toViews(tx, await listWorkOrders(tx, filter)));
}

export interface DispatchInput extends AssignmentInput {
  /** undefined 不動、null 清除約定時段。 */
  scheduled?: { start: Date; end: Date } | null;
}

/** 重新指派主責與協助（也用來第一次派工）；已完工或取消的工單不能再指派。沒有實際變更就不寫入也不留紀錄。 */
export async function dispatchWorkOrder(deps: Deps, actor: Actor, id: string, input: DispatchInput): Promise<WorkOrderView> {
  const assignments = await resolveAssignments(deps, actor.providerId, input);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await lockWorkOrder(tx, id);
    if (!current) throw new WorkOrderError('work_order_not_found');
    if (!isOpen(current.status)) throw new WorkOrderError('work_order_closed');
    const before = await viewOf(tx, id);
    const window =
      input.scheduled === undefined
        ? { scheduledStart: current.scheduledStart, scheduledEnd: current.scheduledEnd }
        : { scheduledStart: input.scheduled?.start ?? null, scheduledEnd: input.scheduled?.end ?? null };
    // 待派工與已派工之間隨主責有無切換；處理中、暫停等狀態由到場流程管理，不在這裡改。
    const status: WorkOrderStatus =
      current.status === 'pending_dispatch' || current.status === 'dispatched'
        ? assignments.length > 0
          ? 'dispatched'
          : 'pending_dispatch'
        : current.status;
    await replaceAssignments(tx, actor.providerId, id, assignments, deps.clock.now());
    await updateDispatch(tx, id, { status, ...window });
    const after = await viewOf(tx, id);
    if (sameFields(assignmentSnapshot(before), assignmentSnapshot(after))) return after;
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'work_order.dispatched',
      targetType: 'work_order',
      targetId: id,
      before: assignmentSnapshot(before),
      after: assignmentSnapshot(after),
    });
    return after;
  });
}

export interface CallInput {
  content: string;
  caller: PersonInput | null;
  /** 省略即現在。 */
  calledAt?: Date;
}

/** 同一件事再次來電：在既有的未結工單上補一筆來電，不開新單。 */
export async function addCall(deps: Deps, actor: Actor, workOrderId: string, input: CallInput): Promise<CallRow> {
  const existing = await withProvider(deps.sql, actor.providerId, (tx) => findWorkOrder(tx, workOrderId));
  if (!existing) throw new WorkOrderError('work_order_not_found');
  const caller = resolvePerson(input.caller, await loadSiteContext(deps, actor.providerId, existing.siteId));
  const now = deps.clock.now();
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await lockWorkOrder(tx, workOrderId);
    if (!current) throw new WorkOrderError('work_order_not_found');
    if (!isOpen(current.status)) throw new WorkOrderError('work_order_closed');
    return insertCall(tx, {
      providerId: actor.providerId,
      workOrderId,
      calledAt: input.calledAt ?? now,
      content: input.content,
      caller,
      createdBy: actor.accountId,
      createdAt: now,
    });
  });
}

// ---- 技師端：只看指派給自己（主責或協助）的工單 ----

/** 今天要處理的指派（規則見 listAssignedOpen）。 */
export function listAssignedWorkOrders(deps: Deps, providerId: string, accountId: string): Promise<WorkOrderView[]> {
  const today = todayInTaipei(deps.clock.now());
  return withProvider(deps.sql, providerId, async (tx) => toViews(tx, await listAssignedOpen(tx, accountId, today)));
}

/** 工單不存在回 work_order_not_found；技師讀不是指派給自己的工單回 not_assigned。 */
export async function readableWorkOrder(tx: Tx, viewer: Viewer, id: string): Promise<WorkOrderRow> {
  const row = await findWorkOrder(tx, id);
  if (!row) throw new WorkOrderError('work_order_not_found');
  if (!viewer.seesAll && !(await isAssigned(tx, viewer.accountId, id))) throw new WorkOrderError('not_assigned');
  return row;
}

export function getWorkOrderFor(deps: Deps, providerId: string, viewer: Viewer, id: string): Promise<WorkOrderView> {
  return withProvider(deps.sql, providerId, async (tx) => {
    await readableWorkOrder(tx, viewer, id);
    return viewOf(tx, id);
  });
}

/** 讀該據點設備的履歷：看全部的角色一律可以，技師須目前被指派到這個據點的未結工單。 */
export async function mayReadSite(tx: Tx, viewer: Viewer, siteId: string): Promise<boolean> {
  return viewer.seesAll || isAssignedToSiteRow(tx, viewer.accountId, siteId);
}

export function isAssignedToSite(deps: Deps, providerId: string, accountId: string, siteId: string): Promise<boolean> {
  return withProvider(deps.sql, providerId, (tx) => isAssignedToSiteRow(tx, accountId, siteId));
}

/**
 * 到場要寫入前呼叫：鎖住工單，確認帳號被指派、工單未結；第一次到場把「已派工」轉為「處理中」。
 * 與重新派工共用同一把工單列鎖，所以改派與到場不會交錯。
 */
export async function lockWorkOrderForVisit(tx: Tx, accountId: string, id: string): Promise<WorkOrderRow> {
  const current = await lockWorkOrder(tx, id);
  if (!current) throw new WorkOrderError('work_order_not_found');
  if (!(await isAssigned(tx, accountId, id))) throw new WorkOrderError('not_assigned');
  if (!isOpen(current.status)) throw new WorkOrderError('work_order_closed');
  if (current.status !== 'dispatched') return current;
  await updateStatus(tx, id, 'in_progress');
  return { ...current, status: 'in_progress' };
}

/**
 * 寫入報價或授權前呼叫：鎖住工單（同一工單的報價寫入因此排隊），已完工或取消回 work_order_closed。
 * 帶 assignedTo 時帳號須被指派到這張工單，否則回 not_assigned（技師只能在自己的工單上動作）。
 */
export async function lockOpenWorkOrder(tx: Tx, id: string, assignedTo?: string): Promise<WorkOrderRow> {
  const current = await lockWorkOrder(tx, id);
  if (!current) throw new WorkOrderError('work_order_not_found');
  if (assignedTo !== undefined && !(await isAssigned(tx, assignedTo, id))) throw new WorkOrderError('not_assigned');
  if (!isOpen(current.status)) throw new WorkOrderError('work_order_closed');
  return current;
}

/**
 * 完工後修正（用料數量、補記授權）前呼叫：鎖住工單，未結或已結束但計費明細還沒列月結的都可以；
 * 已有列月結的明細（月結單已確認）回 billing_locked，只能改用調整明細。帶 assignedTo 時帳號須被指派（not_assigned）。
 * 與完工、簽收、月結確認共用同一把工單列鎖，所以判斷與後續寫入之間不會有月結確認插進來。
 */
export async function lockCorrectableWorkOrder(tx: Tx, id: string, assignedTo?: string): Promise<WorkOrderRow> {
  const current = await lockWorkOrder(tx, id);
  if (!current) throw new WorkOrderError('work_order_not_found');
  if (assignedTo !== undefined && !(await isAssigned(tx, assignedTo, id))) throw new WorkOrderError('not_assigned');
  if (!isOpen(current.status) && (await hasLockedDetails(tx, id))) throw new WorkOrderError('billing_locked');
  return current;
}

/**
 * 服務單凍結與簽收前呼叫：鎖住工單，確認帳號被指派。與到場寫入共用同一把工單列鎖，所以簽收與內容修改不會交錯；
 * 工單結束後仍可簽收（取消或完工之前已凍結的版本），所以不檢查工單是否未結，也不改變工單狀態。
 */
export async function lockWorkOrderForSheet(tx: Tx, accountId: string, id: string): Promise<WorkOrderRow> {
  const current = await lockWorkOrder(tx, id);
  if (!current) throw new WorkOrderError('work_order_not_found');
  if (!(await isAssigned(tx, accountId, id))) throw new WorkOrderError('not_assigned');
  return current;
}

/** 工單上被指派的帳號（主責與協助）。 */
export async function assignedAccountIds(tx: Tx, workOrderId: string): Promise<string[]> {
  return ((await assignmentsOf(tx, [workOrderId])).get(workOrderId) ?? []).map((a) => a.accountId);
}

/** 履歷與用料列表上顯示工單用的精簡內容。 */
export function findWorkOrderSummaries(tx: Tx, ids: string[]): Promise<Map<string, WorkOrderSummary>> {
  return summariesByIds(tx, ids);
}

// ---- 給接單搜尋讀取（需在 withProvider 交易內呼叫，同 files/service 的 findFile） ----

/** 各據點的未結工單。 */
export async function findOpenWorkOrders(tx: Tx, siteIds: string[]): Promise<Map<string, WorkOrderSummary[]>> {
  return siteIds.length === 0 ? new Map() : listOpenSummariesBySites(tx, siteIds);
}

/** 每台設備最近一張工單（最近一筆處置的來源）。 */
export async function findLatestWorkOrders(tx: Tx, equipmentIds: string[]): Promise<Map<string, WorkOrderSummary>> {
  return equipmentIds.length === 0 ? new Map() : latestSummaryByEquipment(tx, equipmentIds);
}

/**
 * 回修提示：設備在維保商設定的天數內（預設 90，含剛好滿天數的那一刻）有完工工單。
 * 天數邊界以注入的時鐘計算，「完工」依工單的 completed_at。
 */
export async function findReworkHints(tx: Tx, clock: Clock, equipmentIds: string[]): Promise<Map<string, WorkOrderSummary>> {
  if (equipmentIds.length === 0) return new Map();
  const since = new Date(clock.now().getTime() - (await getReworkWindowDays(tx)) * DAY_MS);
  return latestCompletedSince(tx, equipmentIds, since);
}
