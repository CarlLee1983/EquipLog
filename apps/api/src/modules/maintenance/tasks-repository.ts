import type { Tx } from '../../db/client';
import { UNVISITED_STATUSES, type WorkOrderStatus } from '../work-orders/status';
import type { TemplateItem } from './repository';

export interface TaskRow {
  id: string;
  scheduleId: string;
  /** 排程所屬的合約；涵蓋判斷要看這份合約。 */
  contractId: string;
  equipmentId: string;
  /** YYYY-MM-DD。 */
  dueOn: string;
  workOrderId: string;
  /** 建立當下複製的範本版本。 */
  template: { id: string; version: number; name: string };
  items: TemplateItem[];
  followUpWorkOrderId: string | null;
  createdAt: Date;
}

export interface ResultRow {
  itemIndex: number;
  value: unknown;
  abnormal: boolean;
  recordedBy: string;
  recordedAt: Date;
}

const toTask = (row: Record<string, any>): TaskRow => ({
  id: row.id,
  scheduleId: row.schedule_id,
  contractId: row.contract_id,
  equipmentId: row.equipment_id,
  dueOn: row.due_on,
  workOrderId: row.work_order_id,
  template: { id: row.template_id, version: row.template_version, name: row.template_name },
  items: row.items,
  followUpWorkOrderId: row.follow_up_work_order_id,
  createdAt: row.created_at,
});

const toResult = (row: Record<string, any>): ResultRow => ({
  itemIndex: row.item_index,
  value: row.value,
  abnormal: row.abnormal,
  recordedBy: row.recorded_by,
  recordedAt: row.recorded_at,
});

const taskColumns = (tx: Tx) => tx`t.id, t.schedule_id, s.contract_id, t.equipment_id, to_char(t.due_on, 'YYYY-MM-DD') AS due_on,
  t.work_order_id, t.template_id, t.template_version, t.template_name, t.items, t.follow_up_work_order_id, t.created_at`;

/** 每日產生作業的範圍：每維保商設定的天數（預設 14）。 */
export async function getHorizonDays(tx: Tx): Promise<number> {
  const [row] = await tx`SELECT maintenance_horizon_days FROM providers`;
  return row.maintenance_horizon_days;
}

/** 同一維保商的每日產生作業一次只跑一個（交易結束自動放開）；重跑與並行都靠它排隊。 */
export async function lockGeneration(tx: Tx, providerId: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`maintenance-generation:${providerId}`}, 0))`;
}

/** 範圍內已存在的任務唯一鍵（排程＋設備＋到期日），格式 `${scheduleId}|${equipmentId}|${dueOn}`。 */
export async function listTaskKeys(tx: Tx, from: string, to: string): Promise<Set<string>> {
  const rows = await tx`
    SELECT schedule_id, equipment_id, to_char(due_on, 'YYYY-MM-DD') AS due_on FROM maintenance_tasks
    WHERE due_on BETWEEN ${from}::date AND ${to}::date`;
  return new Set(rows.map((r: Record<string, any>) => taskKey(r.schedule_id, r.equipment_id, r.due_on)));
}

export const taskKey = (scheduleId: string, equipmentId: string, dueOn: string) => `${scheduleId}|${equipmentId}|${dueOn}`;

/** 該據點該到期日、還沒有到場的定保工單（新產生的任務併進它）；有多張取編號最小的。 */
export async function findUnvisitedWorkOrderFor(tx: Tx, siteId: string, dueOn: string): Promise<{ id: string; number: number } | null> {
  const [row] = await tx`
    SELECT w.id, w.seq::int AS number FROM work_orders w
    WHERE w.site_id = ${siteId} AND w.kind = 'preventive' AND w.status = ANY(${tx.array([...UNVISITED_STATUSES], 'TEXT')})
      AND EXISTS (SELECT 1 FROM maintenance_tasks t WHERE t.work_order_id = w.id AND t.due_on = ${dueOn}::date)
    ORDER BY w.seq LIMIT 1`;
  return row ? { id: row.id, number: row.number } : null;
}

export interface NewTask {
  providerId: string;
  scheduleId: string;
  equipmentId: string;
  dueOn: string;
  workOrderId: string;
  template: { id: string; version: number; name: string };
  items: TemplateItem[];
  createdAt: Date;
}

export async function insertTask(tx: Tx, task: NewTask): Promise<void> {
  await tx`
    INSERT INTO maintenance_tasks (provider_id, schedule_id, equipment_id, due_on, work_order_id, template_id, template_version, template_name, items, created_at)
    VALUES (${task.providerId}, ${task.scheduleId}, ${task.equipmentId}, ${task.dueOn}::date, ${task.workOrderId}, ${task.template.id},
            ${task.template.version}, ${task.template.name}, ${JSON.stringify(task.items)}::text::jsonb, ${task.createdAt})`;
}

export async function findTask(tx: Tx, id: string): Promise<TaskRow | null> {
  const [row] = await tx`SELECT ${taskColumns(tx)} FROM maintenance_tasks t JOIN maintenance_schedules s ON s.id = t.schedule_id WHERE t.id = ${id}`;
  return row ? toTask(row) : null;
}

export async function listTasksOfWorkOrder(tx: Tx, workOrderId: string): Promise<TaskRow[]> {
  const rows = await tx`
    SELECT ${taskColumns(tx)} FROM maintenance_tasks t JOIN maintenance_schedules s ON s.id = t.schedule_id
    WHERE t.work_order_id = ${workOrderId} ORDER BY t.seq`;
  return rows.map(toTask);
}

export interface TaskOnOrder extends TaskRow {
  workOrderNumber: number;
  siteName: string;
  workOrderStatus: WorkOrderStatus;
}

/** 掛在還沒有到場的工單上的任務（警示的候選），依到期日與建立順序。 */
export async function listTasksOnUnvisitedOrders(tx: Tx): Promise<TaskOnOrder[]> {
  const rows = await tx`
    SELECT ${taskColumns(tx)}, w.seq::int AS work_order_number, w.site_name, w.status AS work_order_status
    FROM maintenance_tasks t JOIN maintenance_schedules s ON s.id = t.schedule_id JOIN work_orders w ON w.id = t.work_order_id
    WHERE w.status = ANY(${tx.array([...UNVISITED_STATUSES], 'TEXT')})
    ORDER BY t.due_on, t.seq`;
  return rows.map((row: Record<string, any>) => ({
    ...toTask(row),
    workOrderNumber: row.work_order_number,
    siteName: row.site_name,
    workOrderStatus: row.work_order_status,
  }));
}

export async function listResults(tx: Tx, taskIds: string[]): Promise<Map<string, ResultRow[]>> {
  const grouped = new Map<string, ResultRow[]>();
  if (taskIds.length === 0) return grouped;
  const rows = await tx`
    SELECT task_id, item_index, value, abnormal, recorded_by, recorded_at FROM maintenance_task_results
    WHERE task_id = ANY(${tx.array(taskIds, 'UUID')}::uuid[]) ORDER BY task_id, item_index`;
  for (const row of rows) grouped.set(row.task_id, [...(grouped.get(row.task_id) ?? []), toResult(row)]);
  return grouped;
}

/** 每個項目一列，重記即覆寫（同一請求重送結果相同）。 */
export async function upsertResult(
  tx: Tx,
  result: { providerId: string; taskId: string; itemIndex: number; value: unknown; abnormal: boolean; recordedBy: string; recordedAt: Date },
): Promise<void> {
  await tx`
    INSERT INTO maintenance_task_results (provider_id, task_id, item_index, value, abnormal, recorded_by, recorded_at)
    VALUES (${result.providerId}, ${result.taskId}, ${result.itemIndex}, ${JSON.stringify(result.value)}::text::jsonb, ${result.abnormal},
            ${result.recordedBy}, ${result.recordedAt})
    ON CONFLICT (task_id, item_index) DO UPDATE
      SET value = EXCLUDED.value, abnormal = EXCLUDED.abnormal, recorded_by = EXCLUDED.recorded_by, recorded_at = EXCLUDED.recorded_at`;
}

export async function setFollowUp(tx: Tx, taskId: string, workOrderId: string): Promise<void> {
  await tx`UPDATE maintenance_tasks SET follow_up_work_order_id = ${workOrderId} WHERE id = ${taskId}`;
}

/**
 * 設備合併：被合併設備的任務改指向保留的設備；保留的設備在同一排程同一到期日已有任務的，捨棄被合併的那一列（連同它的檢查結果）。
 * 回傳改指向與捨棄的列數。
 */
export async function reassignTaskEquipment(tx: Tx, fromId: string, toId: string): Promise<{ moved: number; dropped: number }> {
  const duplicate = () => tx`SELECT f.id FROM maintenance_tasks f
    WHERE f.equipment_id = ${fromId}
      AND EXISTS (SELECT 1 FROM maintenance_tasks t WHERE t.schedule_id = f.schedule_id AND t.due_on = f.due_on AND t.equipment_id = ${toId})`;
  await tx`DELETE FROM maintenance_task_results WHERE task_id IN (${duplicate()})`;
  const dropped = await tx`DELETE FROM maintenance_tasks WHERE id IN (${duplicate()}) RETURNING id`;
  const moved = await tx`UPDATE maintenance_tasks SET equipment_id = ${toId} WHERE equipment_id = ${fromId} RETURNING id`;
  return { moved: moved.length, dropped: dropped.length };
}
