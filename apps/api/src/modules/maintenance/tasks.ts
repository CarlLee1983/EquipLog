import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { coverageOn } from '../contracts/service';
import { findEquipment } from '../equipment/service';
import { findFile } from '../files/service';
import {
  createUnassignedWorkOrderInTx,
  lockOpenWorkOrder,
  lockWorkOrder,
  readableWorkOrder,
  viewOf,
  WorkOrderError,
  type Viewer,
  type WorkOrderView,
} from '../work-orders/service';
import { UNVISITED_STATUSES, type WorkOrderStatus } from '../work-orders/status';
import type { TemplateItem } from './repository';
import {
  findTask,
  listResults,
  listTasksOfWorkOrder,
  listTasksOnUnvisitedOrders,
  setFollowUp,
  upsertResult,
  type ResultRow,
  type TaskRow,
} from './tasks-repository';

export type TaskErrorCode = 'task_not_found' | 'invalid_result' | 'photo_not_found' | 'no_abnormal_result' | 'follow_up_exists';

export class TaskError extends Error {
  constructor(
    readonly code: TaskErrorCode,
    /** 一併回給呼叫端的欄位（哪個項目無效、已開的急修工單 id）。 */
    readonly detail: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

/** 設備在到期日已不在這份排程的合約內（GLOSSARY「定保任務」：已產生但設備離開合約者顯示警示）。 */
export const LEFT_CONTRACT_WARNING = 'equipment_left_contract';
export type TaskWarning = typeof LEFT_CONTRACT_WARNING;

export interface ResultView {
  value: unknown;
  abnormal: boolean;
  recordedBy: string;
  recordedAt: Date;
}

export interface TaskView {
  id: string;
  scheduleId: string;
  equipmentId: string;
  dueOn: string;
  workOrderId: string;
  template: TaskRow['template'];
  /** 範本項目（建立當下的版本複製），index 是檢查結果對應的項目位置。 */
  items: (TemplateItem & { index: number; result: ResultView | null })[];
  /** 任一項目異常。 */
  abnormal: boolean;
  followUpWorkOrderId: string | null;
  warning: TaskWarning | null;
  createdAt: Date;
}

const resultView = (r: ResultRow): ResultView => ({ value: r.value, abnormal: r.abnormal, recordedBy: r.recordedBy, recordedAt: r.recordedAt });

async function warningOf(tx: Tx, task: TaskRow, workOrderStatus: WorkOrderStatus): Promise<TaskWarning | null> {
  if (!UNVISITED_STATUSES.includes(workOrderStatus)) return null;
  return (await coverageOn(tx, task.equipmentId, task.dueOn))?.contractId === task.contractId ? null : LEFT_CONTRACT_WARNING;
}

async function toView(tx: Tx, task: TaskRow, results: ResultRow[], workOrderStatus: WorkOrderStatus): Promise<TaskView> {
  const byIndex = new Map(results.map((r) => [r.itemIndex, r]));
  return {
    id: task.id,
    scheduleId: task.scheduleId,
    equipmentId: task.equipmentId,
    dueOn: task.dueOn,
    workOrderId: task.workOrderId,
    template: task.template,
    items: task.items.map((item, index) => ({ ...item, index, result: byIndex.has(index) ? resultView(byIndex.get(index)!) : null })),
    abnormal: results.some((r) => r.abnormal),
    followUpWorkOrderId: task.followUpWorkOrderId,
    warning: await warningOf(tx, task, workOrderStatus),
    createdAt: task.createdAt,
  };
}

/** 定保工單上的任務（含檢查結果與警示）；讀取權限同工單：看全部的角色一律可以，技師須被指派。 */
export function listWorkOrderTasks(deps: Deps, providerId: string, viewer: Viewer, workOrderId: string): Promise<TaskView[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const workOrder = await readableWorkOrder(tx, viewer, workOrderId);
    const tasks = await listTasksOfWorkOrder(tx, workOrderId);
    const results = await listResults(tx, tasks.map((t) => t.id));
    return Promise.all(tasks.map((task) => toView(tx, task, results.get(task.id) ?? [], workOrder.status)));
  });
}

export interface TaskWarningEntry {
  code: TaskWarning;
  taskId: string;
  workOrderId: string;
  workOrderNumber: number;
  siteName: string;
  equipmentId: string;
  dueOn: string;
}

/** 已產生、還沒到場的定保工單上，設備已離開合約的任務；由櫃檯決定是否取消那張工單。 */
export function listTaskWarnings(deps: Deps, providerId: string): Promise<TaskWarningEntry[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const warnings: TaskWarningEntry[] = [];
    for (const task of await listTasksOnUnvisitedOrders(tx)) {
      if ((await warningOf(tx, task, task.workOrderStatus)) === null) continue;
      warnings.push({
        code: LEFT_CONTRACT_WARNING,
        taskId: task.id,
        workOrderId: task.workOrderId,
        workOrderNumber: task.workOrderNumber,
        siteName: task.siteName,
        equipmentId: task.equipmentId,
        dueOn: task.dueOn,
      });
    }
    return warnings;
  });
}

export interface ResultInput {
  index: number;
  value?: unknown;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/**
 * 依項目類型檢查並正規化填寫的值，數值項目順便判定是否異常。
 * 合理範圍含邊界（剛好等於下限或上限不算異常）；範圍用任務複製的項目，不隨範本修改變動。
 */
async function checkValue(tx: Tx, item: TemplateItem, value: unknown): Promise<{ value: unknown; abnormal: boolean } | null> {
  switch (item.type) {
    case 'check':
      return typeof value === 'boolean' ? { value, abnormal: false } : null;
    case 'text':
      return isText(value) ? { value: value.trim(), abnormal: false } : null;
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      return { value, abnormal: (item.min !== undefined && value < item.min) || (item.max !== undefined && value > item.max) };
    }
    case 'photo': {
      if (!Array.isArray(value) || value.length === 0 || !value.every(isText)) return null;
      const ids = [...new Set(value as string[])];
      for (const id of ids) if (!(await findFile(tx, id))) throw new TaskError('photo_not_found');
      return { value: ids, abnormal: false };
    }
  }
}

/**
 * 技師逐項填寫檢查結果（同一項重記即覆寫，所以重送冪等）。須被指派到這張工單、工單未結；
 * 一次全部驗證通過才寫入，任何一項無效整批不寫。回傳更新後的任務。
 */
export function recordTaskResults(deps: Deps, actor: Actor, taskId: string, inputs: ResultInput[]): Promise<TaskView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const task = await findTask(tx, taskId);
    if (!task) throw new TaskError('task_not_found');
    const workOrder = await lockOpenWorkOrder(tx, task.workOrderId, actor.accountId);
    const now = deps.clock.now();
    for (const { index, value } of inputs) {
      const item = task.items[index];
      const checked = item && (await checkValue(tx, item, value));
      if (!checked) throw new TaskError('invalid_result', { index });
      await upsertResult(tx, { providerId: actor.providerId, taskId, itemIndex: index, ...checked, recordedBy: actor.accountId, recordedAt: now });
    }
    return toView(tx, task, (await listResults(tx, [taskId])).get(taskId) ?? [], workOrder.status);
  });
}

const rangeText = (item: TemplateItem) => `${item.min ?? ''}～${item.max ?? ''}${item.unit ? ` ${item.unit}` : ''}`;

/** 預設的報修原話：列出異常項目、填的值與合理範圍。 */
function describeAbnormal(sourceNumber: number, items: TemplateItem[], abnormal: ResultRow[]): string {
  const lines = abnormal.map((r) => {
    const item = items[r.itemIndex]!;
    return `${item.name} ${r.value}${item.unit ? ` ${item.unit}` : ''}（合理範圍 ${rangeText(item)}）`;
  });
  return `定保異常（來源工單 #${sourceNumber}）：${lines.join('；')}`;
}

/**
 * 從任務的異常另開急修工單並記來源工單（規格故事 56）：據點取設備目前的據點，設備就是這台，待派工。
 * 每個任務最多一張；鎖住來源工單（與填寫檢查結果同一把鎖），並行重複開單排隊，後到的收到 follow_up_exists。
 * 來源工單已完工也可以開（巡檢結果在完工後才被發現異常）。
 */
export function openEmergencyFromTask(deps: Deps, actor: Actor, taskId: string, reportedText: string | null): Promise<WorkOrderView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const found = await findTask(tx, taskId);
    if (!found) throw new TaskError('task_not_found');
    const source = await lockWorkOrder(tx, found.workOrderId);
    if (!source) throw new WorkOrderError('work_order_not_found');
    // 工單列鎖住之後再讀，才看得到並行的另一次開單結果。
    const task = (await findTask(tx, taskId))!;
    if (task.followUpWorkOrderId !== null) throw new TaskError('follow_up_exists', { workOrderId: task.followUpWorkOrderId });
    const abnormal = ((await listResults(tx, [taskId])).get(taskId) ?? []).filter((r) => r.abnormal);
    if (abnormal.length === 0) throw new TaskError('no_abnormal_result');

    const equipment = (await findEquipment(tx, task.equipmentId))!;
    const created = await createUnassignedWorkOrderInTx(tx, deps.clock, actor.providerId, {
      kind: 'emergency',
      siteId: equipment.siteId,
      equipmentIds: [task.equipmentId],
      reportedText: reportedText ?? describeAbnormal(source.number, task.items, abnormal),
      calledAt: deps.clock.now(),
      scheduledStart: null,
      scheduledEnd: null,
      sourceWorkOrderId: source.id,
    });
    await setFollowUp(tx, task.id, created.id);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'work_order.created',
      targetType: 'work_order',
      targetId: created.id,
      before: null,
      after: { kind: 'emergency', siteId: created.siteId, equipmentIds: [task.equipmentId], sourceWorkOrderId: source.id, maintenanceTaskId: task.id },
    });
    return viewOf(tx, created.id);
  });
}
