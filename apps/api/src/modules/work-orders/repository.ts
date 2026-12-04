import type { Tx } from '../../db/client';
import { CLOSED_STATUSES, type AssignmentRole, type HoldReason, type WorkOrderKind, type WorkOrderStatus } from './status';

/** 人員快照：報修人、現場聯絡人、來電者；存當下的內容，不連回聯絡人表。 */
export interface PersonSnapshot {
  name: string;
  phone: string | null;
  role: string | null;
}

/** 暫停中的工單才有：原因、責任人、追蹤日（YYYY-MM-DD）與備註（例如所需零件）。 */
export interface HoldDetails {
  reason: HoldReason;
  responsibleId: string;
  followUpOn: string;
  note: string | null;
}

export interface WorkOrderRow {
  id: string;
  /** 建立順序，畫面上的工單編號。 */
  number: number;
  kind: WorkOrderKind;
  status: WorkOrderStatus;
  siteId: string;
  /** 建立當下的據點快照；據點日後改址或改名不影響。 */
  site: { name: string; address: string; phone: string | null };
  /** 建立當下的客戶快照；null 即「客戶待確認」。 */
  customer: { id: string; brandName: string; taxId: string | null; invoiceTitle: string | null } | null;
  reportedText: string;
  reporter: PersonSnapshot | null;
  siteContact: PersonSnapshot | null;
  impact: string | null;
  calledAt: Date;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  completedAt: Date | null;
  /** 完工時最後服務單未簽收所記的理由；有簽收則為 null。 */
  unsignedReason: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  hold: HoldDetails | null;
  /** 巡檢異常另開的急修工單才有：產生它的定保工單。 */
  sourceWorkOrderId: string | null;
  /** 這張工單已有計費明細列入月結單：之後的修正只能用調整明細（billing 在月結單確認時寫入）。 */
  billingLocked: boolean;
  createdAt: Date;
}

export interface CallRow {
  id: string;
  workOrderId: string;
  calledAt: Date;
  content: string;
  caller: PersonSnapshot | null;
  createdBy: string;
  createdAt: Date;
}

export interface AssignmentRow {
  accountId: string;
  role: AssignmentRole;
}

/** 搜尋結果與設備履歷用的精簡工單。 */
export interface WorkOrderSummary {
  id: string;
  number: number;
  kind: WorkOrderKind;
  status: WorkOrderStatus;
  reportedText: string;
  calledAt: Date;
  completedAt: Date | null;
  equipmentIds: string[];
}

const person = (name: string | null, phone: string | null, role: string | null): PersonSnapshot | null =>
  name === null ? null : { name, phone, role };

const toWorkOrder = (row: Record<string, any>): WorkOrderRow => ({
  id: row.id,
  number: row.number,
  kind: row.kind,
  status: row.status,
  siteId: row.site_id,
  site: { name: row.site_name, address: row.site_address, phone: row.site_phone },
  customer:
    row.customer_id === null
      ? null
      : { id: row.customer_id, brandName: row.customer_brand_name, taxId: row.customer_tax_id, invoiceTitle: row.customer_invoice_title },
  reportedText: row.reported_text,
  reporter: person(row.reporter_name, row.reporter_phone, row.reporter_role),
  siteContact: person(row.site_contact_name, row.site_contact_phone, row.site_contact_role),
  impact: row.impact,
  calledAt: row.called_at,
  scheduledStart: row.scheduled_start,
  scheduledEnd: row.scheduled_end,
  completedAt: row.completed_at,
  unsignedReason: row.unsigned_reason,
  cancelledAt: row.cancelled_at,
  cancelReason: row.cancel_reason,
  hold:
    row.hold_reason === null
      ? null
      : { reason: row.hold_reason, responsibleId: row.hold_responsible_id, followUpOn: row.hold_follow_up_text, note: row.hold_note },
  sourceWorkOrderId: row.source_work_order_id,
  billingLocked: row.billing_locked,
  createdAt: row.created_at,
});

const toCall = (row: Record<string, any>): CallRow => ({
  id: row.id,
  workOrderId: row.work_order_id,
  calledAt: row.called_at,
  content: row.content,
  caller: person(row.caller_name, row.caller_phone, row.caller_role),
  createdBy: row.created_by,
  createdAt: row.created_at,
});

const toSummary = (row: Record<string, any>): WorkOrderSummary => ({
  id: row.id,
  number: row.number,
  kind: row.kind,
  status: row.status,
  reportedText: row.reported_text,
  calledAt: row.called_at,
  completedAt: row.completed_at,
  equipmentIds: row.equipment_ids,
});

const closedStatuses = (tx: Tx) => tx.array([...CLOSED_STATUSES], 'TEXT');

// 工單列的欄位：編號與追蹤日（date 欄位轉成 YYYY-MM-DD 文字，不經時區）。
const columns = (tx: Tx) => tx`*, seq::int AS number, to_char(hold_follow_up_on, 'YYYY-MM-DD') AS hold_follow_up_text`;

export interface NewWorkOrder {
  providerId: string;
  kind: WorkOrderKind;
  status: WorkOrderStatus;
  siteId: string;
  site: WorkOrderRow['site'];
  customer: WorkOrderRow['customer'];
  reportedText: string;
  reporter: PersonSnapshot | null;
  siteContact: PersonSnapshot | null;
  impact: string | null;
  calledAt: Date;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  sourceWorkOrderId?: string | null;
  createdAt: Date;
}

export async function insertWorkOrder(tx: Tx, w: NewWorkOrder): Promise<WorkOrderRow> {
  const [row] = await tx`
    INSERT INTO work_orders (
      provider_id, kind, status, site_id, site_name, site_address, site_phone,
      customer_id, customer_brand_name, customer_tax_id, customer_invoice_title,
      reported_text, reporter_name, reporter_phone, reporter_role,
      site_contact_name, site_contact_phone, site_contact_role,
      impact, called_at, scheduled_start, scheduled_end, source_work_order_id, created_at)
    VALUES (
      ${w.providerId}, ${w.kind}, ${w.status}, ${w.siteId}, ${w.site.name}, ${w.site.address}, ${w.site.phone},
      ${w.customer?.id ?? null}, ${w.customer?.brandName ?? null}, ${w.customer?.taxId ?? null}, ${w.customer?.invoiceTitle ?? null},
      ${w.reportedText}, ${w.reporter?.name ?? null}, ${w.reporter?.phone ?? null}, ${w.reporter?.role ?? null},
      ${w.siteContact?.name ?? null}, ${w.siteContact?.phone ?? null}, ${w.siteContact?.role ?? null},
      ${w.impact}, ${w.calledAt}, ${w.scheduledStart}, ${w.scheduledEnd}, ${w.sourceWorkOrderId ?? null}, ${w.createdAt})
    RETURNING ${columns(tx)}`;
  return toWorkOrder(row);
}

export async function insertEquipmentLinks(tx: Tx, providerId: string, workOrderId: string, equipmentIds: string[]): Promise<void> {
  if (equipmentIds.length === 0) return;
  await tx`
    INSERT INTO work_order_equipment (provider_id, work_order_id, equipment_id)
    SELECT ${providerId}, ${workOrderId}, unnest(${tx.array(equipmentIds, 'UUID')}::uuid[])
    ON CONFLICT DO NOTHING`;
}

/** 鎖住該列直到交易結束；RLS 之外的維保商讀不到，回 null。 */
export async function lockWorkOrder(tx: Tx, id: string): Promise<WorkOrderRow | null> {
  const [row] = await tx`SELECT ${columns(tx)} FROM work_orders WHERE id = ${id} FOR UPDATE`;
  return row ? toWorkOrder(row) : null;
}

/** 月結單確認時，在已鎖住工單的交易內把這些工單標為「計費明細已列月結」。 */
export async function markBillingLocked(tx: Tx, workOrderIds: string[]): Promise<void> {
  await tx`UPDATE work_orders SET billing_locked = true WHERE id = ANY(${tx.array(workOrderIds, 'UUID')}::uuid[])`;
}

export async function findWorkOrder(tx: Tx, id: string): Promise<WorkOrderRow | null> {
  const [row] = await tx`SELECT ${columns(tx)} FROM work_orders WHERE id = ${id}`;
  return row ? toWorkOrder(row) : null;
}

export interface WorkOrderFilter {
  siteId?: string;
  equipmentId?: string;
  openOnly?: boolean;
}

/** 新的在前（來電時間，同刻以編號決勝）。 */
export async function listWorkOrders(tx: Tx, filter: WorkOrderFilter): Promise<WorkOrderRow[]> {
  const siteId = filter.siteId ?? null;
  const equipmentId = filter.equipmentId ?? null;
  const rows = await tx`
    SELECT ${columns(tx)} FROM work_orders
    WHERE (${siteId}::uuid IS NULL OR site_id = ${siteId})
      AND (${equipmentId}::uuid IS NULL OR id IN (SELECT work_order_id FROM work_order_equipment WHERE equipment_id = ${equipmentId}))
      AND (NOT ${filter.openOnly ?? false} OR NOT (status = ANY(${closedStatuses(tx)})))
    ORDER BY called_at DESC, seq DESC`;
  return rows.map(toWorkOrder);
}

export async function equipmentIdsOf(tx: Tx, workOrderIds: string[]): Promise<Map<string, string[]>> {
  const rows = await tx`
    SELECT work_order_id, equipment_id FROM work_order_equipment
    WHERE work_order_id = ANY(${tx.array(workOrderIds, 'UUID')}::uuid[])
    ORDER BY equipment_id`;
  return groupBy(rows, (r) => r.work_order_id, (r) => r.equipment_id as string);
}

export async function assignmentsOf(tx: Tx, workOrderIds: string[]): Promise<Map<string, AssignmentRow[]>> {
  const rows = await tx`
    SELECT work_order_id, account_id, role FROM work_order_assignments
    WHERE work_order_id = ANY(${tx.array(workOrderIds, 'UUID')}::uuid[])
    ORDER BY role, created_at, account_id`;
  return groupBy(rows, (r) => r.work_order_id, (r) => ({ accountId: r.account_id as string, role: r.role as AssignmentRole }));
}

export async function callsOf(tx: Tx, workOrderIds: string[]): Promise<Map<string, CallRow[]>> {
  const rows = await tx`
    SELECT * FROM work_order_calls
    WHERE work_order_id = ANY(${tx.array(workOrderIds, 'UUID')}::uuid[])
    ORDER BY called_at, seq`;
  return groupBy(rows, (r) => r.work_order_id, toCall);
}

function groupBy<T>(rows: Record<string, any>[], key: (row: Record<string, any>) => string, value: (row: Record<string, any>) => T): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) grouped.set(key(row), [...(grouped.get(key(row)) ?? []), value(row)]);
  return grouped;
}

export async function replaceAssignments(
  tx: Tx,
  providerId: string,
  workOrderId: string,
  assignments: AssignmentRow[],
  createdAt: Date,
): Promise<void> {
  await tx`DELETE FROM work_order_assignments WHERE work_order_id = ${workOrderId}`;
  for (const a of assignments) {
    await tx`
      INSERT INTO work_order_assignments (provider_id, work_order_id, account_id, role, created_at)
      VALUES (${providerId}, ${workOrderId}, ${a.accountId}, ${a.role}, ${createdAt})`;
  }
}

export async function updateDispatch(
  tx: Tx,
  id: string,
  values: { status: WorkOrderStatus; scheduledStart: Date | null; scheduledEnd: Date | null },
): Promise<void> {
  await tx`
    UPDATE work_orders SET status = ${values.status}, scheduled_start = ${values.scheduledStart}, scheduled_end = ${values.scheduledEnd}
    WHERE id = ${id}`;
}

export async function insertCall(
  tx: Tx,
  call: { providerId: string; workOrderId: string; calledAt: Date; content: string; caller: PersonSnapshot | null; createdBy: string; createdAt: Date },
): Promise<CallRow> {
  const [row] = await tx`
    INSERT INTO work_order_calls (provider_id, work_order_id, called_at, content, caller_name, caller_phone, caller_role, created_by, created_at)
    VALUES (${call.providerId}, ${call.workOrderId}, ${call.calledAt}, ${call.content}, ${call.caller?.name ?? null},
            ${call.caller?.phone ?? null}, ${call.caller?.role ?? null}, ${call.createdBy}, ${call.createdAt})
    RETURNING *`;
  return toCall(row);
}

// ---- 搜尋與履歷用的唯讀查詢 ----

/** 各據點的未結工單，編號小的在前。 */
export async function listOpenSummariesBySites(tx: Tx, siteIds: string[]): Promise<Map<string, WorkOrderSummary[]>> {
  const rows = await tx`
    SELECT site_id, w.id, w.seq::int AS number, w.kind, w.status, w.reported_text, w.called_at, w.completed_at,
           ARRAY(SELECT e.equipment_id FROM work_order_equipment e WHERE e.work_order_id = w.id ORDER BY e.equipment_id) AS equipment_ids FROM work_orders w
    WHERE site_id = ANY(${tx.array(siteIds, 'UUID')}::uuid[]) AND NOT (status = ANY(${closedStatuses(tx)}))
    ORDER BY seq`;
  return groupBy(rows, (r) => r.site_id, toSummary);
}

/** 每台設備最近一張（來電時間最新）的工單，任何狀態。 */
export async function latestSummaryByEquipment(tx: Tx, equipmentIds: string[]): Promise<Map<string, WorkOrderSummary>> {
  const rows = await tx`
    SELECT DISTINCT ON (l.equipment_id) l.equipment_id AS linked_equipment_id, w.id, w.seq::int AS number, w.kind, w.status, w.reported_text, w.called_at, w.completed_at,
           ARRAY(SELECT e.equipment_id FROM work_order_equipment e WHERE e.work_order_id = w.id ORDER BY e.equipment_id) AS equipment_ids
    FROM work_order_equipment l JOIN work_orders w ON w.id = l.work_order_id
    WHERE l.equipment_id = ANY(${tx.array(equipmentIds, 'UUID')}::uuid[])
    ORDER BY l.equipment_id, w.called_at DESC, w.seq DESC`;
  return new Map(rows.map((r: Record<string, any>) => [r.linked_equipment_id as string, toSummary(r)]));
}

/** 每台設備在 since（含）之後完工的最近一張工單。 */
export async function latestCompletedSince(tx: Tx, equipmentIds: string[], since: Date): Promise<Map<string, WorkOrderSummary>> {
  const rows = await tx`
    SELECT DISTINCT ON (l.equipment_id) l.equipment_id AS linked_equipment_id, w.id, w.seq::int AS number, w.kind, w.status, w.reported_text, w.called_at, w.completed_at,
           ARRAY(SELECT e.equipment_id FROM work_order_equipment e WHERE e.work_order_id = w.id ORDER BY e.equipment_id) AS equipment_ids
    FROM work_order_equipment l JOIN work_orders w ON w.id = l.work_order_id
    WHERE l.equipment_id = ANY(${tx.array(equipmentIds, 'UUID')}::uuid[]) AND w.status = 'completed' AND w.completed_at >= ${since}
    ORDER BY l.equipment_id, w.completed_at DESC, w.seq DESC`;
  return new Map(rows.map((r: Record<string, any>) => [r.linked_equipment_id as string, toSummary(r)]));
}

// ---- 技師端：指派範圍內的唯讀查詢 ----

export async function isAssigned(tx: Tx, accountId: string, workOrderId: string): Promise<boolean> {
  const [row] = await tx`SELECT 1 AS found FROM work_order_assignments WHERE work_order_id = ${workOrderId} AND account_id = ${accountId}`;
  return row !== undefined;
}

/** 帳號目前是否被指派到該據點的未結工單；技師讀設備履歷與在現場新增設備的範圍（工單完工、取消或改派後就失效）。 */
export async function isAssignedToSite(tx: Tx, accountId: string, siteId: string): Promise<boolean> {
  const [row] = await tx`
    SELECT 1 AS found FROM work_order_assignments a JOIN work_orders w ON w.id = a.work_order_id
    WHERE a.account_id = ${accountId} AND w.site_id = ${siteId} AND NOT (w.status = ANY(${closedStatuses(tx)}))
    LIMIT 1`;
  return row !== undefined;
}

/**
 * 指派給帳號（主責或協助）的未結工單，今天（台北日期，YYYY-MM-DD）要處理的：沒有約定時段，或約定時段開始日不晚於今天（逾期未做的也留著）。
 * 約定時段早的在前，沒有時段的排在後面。
 */
export async function listAssignedOpen(tx: Tx, accountId: string, today: string): Promise<WorkOrderRow[]> {
  const rows = await tx`
    SELECT ${columns(tx)} FROM work_orders w
    WHERE w.id IN (SELECT work_order_id FROM work_order_assignments WHERE account_id = ${accountId})
      AND NOT (w.status = ANY(${closedStatuses(tx)}))
      AND (w.scheduled_start IS NULL OR (w.scheduled_start AT TIME ZONE 'Asia/Taipei')::date <= ${today}::date)
    ORDER BY w.scheduled_start NULLS LAST, w.seq`;
  return rows.map(toWorkOrder);
}

export async function updateStatus(tx: Tx, id: string, status: WorkOrderStatus): Promise<void> {
  await tx`UPDATE work_orders SET status = ${status} WHERE id = ${id}`;
}

// ---- 暫停、恢復、取消、完工（狀態與附加欄位同時寫入，資料庫的 CHECK 保證兩者一致） ----

export async function updateHold(tx: Tx, id: string, hold: HoldDetails): Promise<void> {
  await tx`
    UPDATE work_orders SET status = 'on_hold', hold_reason = ${hold.reason}, hold_responsible_id = ${hold.responsibleId},
      hold_follow_up_on = ${hold.followUpOn}::date, hold_note = ${hold.note}
    WHERE id = ${id}`;
}

/** 回到指定狀態並清掉暫停資料。 */
export async function clearHold(tx: Tx, id: string, status: WorkOrderStatus): Promise<void> {
  await tx`
    UPDATE work_orders SET status = ${status}, hold_reason = NULL, hold_responsible_id = NULL, hold_follow_up_on = NULL, hold_note = NULL
    WHERE id = ${id}`;
}

export async function markCompleted(tx: Tx, id: string, completedAt: Date, unsignedReason: string | null): Promise<void> {
  await tx`UPDATE work_orders SET status = 'completed', completed_at = ${completedAt}, unsigned_reason = ${unsignedReason} WHERE id = ${id}`;
}

export async function markCancelled(tx: Tx, id: string, cancelledAt: Date, reason: string): Promise<void> {
  await tx`
    UPDATE work_orders SET status = 'cancelled', cancelled_at = ${cancelledAt}, cancel_reason = ${reason},
      hold_reason = NULL, hold_responsible_id = NULL, hold_follow_up_on = NULL, hold_note = NULL
    WHERE id = ${id}`;
}

/** 暫停中的工單，追蹤日近的在前（同日以編號決勝）；可只看某個原因。 */
export async function listOnHold(tx: Tx, reason: HoldReason | null): Promise<WorkOrderRow[]> {
  const rows = await tx`
    SELECT ${columns(tx)} FROM work_orders
    WHERE status = 'on_hold' AND (${reason}::text IS NULL OR hold_reason = ${reason})
    ORDER BY hold_follow_up_on, seq`;
  return rows.map(toWorkOrder);
}

export async function summariesByIds(tx: Tx, ids: string[]): Promise<Map<string, WorkOrderSummary>> {
  if (ids.length === 0) return new Map();
  const rows = await tx`
    SELECT w.id, w.seq::int AS number, w.kind, w.status, w.reported_text, w.called_at, w.completed_at,
           ARRAY(SELECT e.equipment_id FROM work_order_equipment e WHERE e.work_order_id = w.id ORDER BY e.equipment_id) AS equipment_ids
    FROM work_orders w WHERE w.id = ANY(${tx.array(ids, 'UUID')}::uuid[])`;
  return new Map(rows.map((r: Record<string, any>) => [r.id as string, toSummary(r)]));
}

export async function getReworkWindowDays(tx: Tx): Promise<number> {
  const [row] = await tx`SELECT rework_window_days FROM providers`;
  return row.rework_window_days;
}

/** 設備合併：被合併設備的工單關聯改指向保留的設備（同一張工單已有保留設備的，直接捨棄重複的那列）；回傳處理的列數。 */
export async function reassignEquipment(tx: Tx, fromId: string, toId: string): Promise<number> {
  await tx`
    DELETE FROM work_order_equipment f
    WHERE f.equipment_id = ${fromId}
      AND EXISTS (SELECT 1 FROM work_order_equipment t WHERE t.work_order_id = f.work_order_id AND t.equipment_id = ${toId})`;
  const rows = await tx`UPDATE work_order_equipment SET equipment_id = ${toId} WHERE equipment_id = ${fromId} RETURNING work_order_id`;
  return rows.length;
}
