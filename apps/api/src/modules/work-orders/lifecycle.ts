import type { Clock } from '../../clock';
import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { listAccountsIn } from '../accounts/service';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { isLatestSheetSigned } from '../service-sheets/service';
import {
  clearHold,
  isAssigned,
  listOnHold,
  lockWorkOrder,
  markCancelled,
  markCompleted,
  updateHold,
  type HoldDetails,
  type WorkOrderRow,
} from './repository';
import { WorkOrderError, toViews, viewOf, type WorkOrderView } from './service';
import { CLOSED_STATUSES, type HoldReason } from './status';

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;

/** canManage：櫃檯（含負責人）可操作任何工單；只有技師角色的帳號只能操作被指派給自己的工單。 */
export type LifecycleActor = { providerId: string; accountId: string; canManage: boolean };

const sameFields = (a: object | null, b: object | null) => JSON.stringify(a) === JSON.stringify(b);

async function lockForTransition(tx: Tx, actor: LifecycleActor, id: string): Promise<WorkOrderRow> {
  const current = await lockWorkOrder(tx, id);
  if (!current) throw new WorkOrderError('work_order_not_found');
  if (!actor.canManage && !(await isAssigned(tx, actor.accountId, id))) throw new WorkOrderError('not_assigned');
  if (CLOSED_STATUSES.includes(current.status)) throw new WorkOrderError('work_order_closed');
  return current;
}

const holdSnapshot = (w: Pick<WorkOrderRow, 'status' | 'hold'>) => ({ status: w.status, hold: w.hold });

export interface HoldInput {
  reason: HoldReason;
  responsibleId: string;
  followUpOn: string;
  note: string | null;
}

/** 暫停（待料、待報價核可、待回訪）：處理中的工單才能暫停；已暫停再送一次即更新原因、責任人、追蹤日。 */
export function holdWorkOrder(deps: Deps, actor: LifecycleActor, id: string, input: HoldInput): Promise<WorkOrderView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await lockForTransition(tx, actor, id);
    if (current.status !== 'in_progress' && current.status !== 'on_hold') throw new WorkOrderError('invalid_transition');
    const responsible = (await listAccountsIn(tx)).find((account) => account.id === input.responsibleId);
    if (!responsible || responsible.disabledAt !== null) throw new WorkOrderError('responsible_not_found');
    const hold: HoldDetails = { ...input };
    if (current.status === 'on_hold' && sameFields(current.hold, hold)) return viewOf(tx, id);
    await updateHold(tx, id, hold);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'work_order.held',
      targetType: 'work_order',
      targetId: id,
      before: holdSnapshot(current),
      after: { status: 'on_hold', hold },
    });
    return viewOf(tx, id);
  });
}

async function resume(tx: Tx, clock: Clock, actor: Pick<LifecycleActor, 'providerId' | 'accountId'>, current: WorkOrderRow): Promise<void> {
  await clearHold(tx, current.id, 'in_progress');
  await recordOperation(tx, clock, {
    providerId: actor.providerId,
    actorAccountId: actor.accountId,
    action: 'work_order.resumed',
    targetType: 'work_order',
    targetId: current.id,
    before: holdSnapshot(current),
    after: { status: 'in_progress', hold: null },
  });
}

/** 恢復：回到處理中並清掉暫停資料。 */
export function resumeWorkOrder(deps: Deps, actor: LifecycleActor, id: string): Promise<WorkOrderView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await lockForTransition(tx, actor, id);
    if (current.status !== 'on_hold') throw new WorkOrderError('invalid_transition');
    await resume(tx, deps.clock, actor, current);
    return viewOf(tx, id);
  });
}

/** 暫停中的工單又有新的到場：視同恢復（呼叫端已鎖住工單，與新增到場同一個交易）。 */
export async function resumeOnVisit(tx: Tx, clock: Clock, actor: Pick<LifecycleActor, 'providerId' | 'accountId'>, current: WorkOrderRow): Promise<void> {
  if (current.status === 'on_hold') await resume(tx, clock, actor, current);
}

/**
 * 工單完工或取消後、在同一個交易內要做的後續（例如產生計費明細：規格「計費規則」）。
 * 由 app.ts 組裝進路由，讓 work-orders 不必認識 billing（billing 依賴 work-orders，不能反過來）。
 */
export type AfterClose = (tx: Tx, providerId: string, closed: WorkOrderView) => Promise<void>;

async function close(tx: Tx, providerId: string, id: string, afterClose: AfterClose): Promise<WorkOrderView> {
  const closed = await viewOf(tx, id);
  await afterClose(tx, providerId, closed);
  return closed;
}

/**
 * 完工：處理中的工單，且最後一版服務單已簽收；沒簽收就必須記錄未簽收理由（規格「工單狀態」）。
 * 檢查、用料、工時都由資料庫保證指定了設備（t020_01 的 equipment_id NOT NULL），所以這裡不必再檢。
 */
export function completeWorkOrder(
  deps: Deps,
  actor: LifecycleActor,
  id: string,
  unsignedReason: string | null,
  afterClose: AfterClose,
): Promise<WorkOrderView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await lockForTransition(tx, actor, id);
    if (current.status !== 'in_progress') throw new WorkOrderError('invalid_transition');
    const signed = await isLatestSheetSigned(tx, id);
    if (!signed && unsignedReason === null) throw new WorkOrderError('service_sheet_unsigned');
    const reason = signed ? null : unsignedReason;
    await markCompleted(tx, id, deps.clock.now(), reason);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'work_order.completed',
      targetType: 'work_order',
      targetId: id,
      before: { status: current.status },
      after: { status: 'completed', unsignedReason: reason },
    });
    return close(tx, actor.providerId, id, afterClose);
  });
}

/** 取消：任何未結狀態都可以（到場之後也行），必須記原因；已產生的到場內容與服務單照留。 */
export function cancelWorkOrder(deps: Deps, actor: LifecycleActor, id: string, reason: string, afterClose: AfterClose): Promise<WorkOrderView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await lockForTransition(tx, actor, id);
    await markCancelled(tx, id, deps.clock.now(), reason);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'work_order.cancelled',
      targetType: 'work_order',
      targetId: id,
      before: { status: current.status },
      after: { status: 'cancelled', reason },
    });
    return close(tx, actor.providerId, id, afterClose);
  });
}

/** 待料／待回訪清單：暫停中的工單依追蹤日由近到遠，可只看某個原因。 */
export function listHeldWorkOrders(deps: Deps, providerId: string, reason: HoldReason | null): Promise<(WorkOrderView & { hold: HoldDetails & { responsibleName: string } })[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const [views, accounts] = await Promise.all([toViews(tx, await listOnHold(tx, reason)), listAccountsIn(tx)]);
    const names = new Map(accounts.map((account) => [account.id, account.name]));
    return views.map((view) => ({ ...view, hold: { ...view.hold!, responsibleName: names.get(view.hold!.responsibleId) ?? '' } }));
  });
}
