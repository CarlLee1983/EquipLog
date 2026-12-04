import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import type { Role } from '../auth/roles';
import { loadVisitViews } from '../visits/content';
import { WorkOrderError, findWorkOrder, lockWorkOrder, lockWorkOrderForSheet, viewerOf } from '../work-orders/service';
import type { WorkOrderRow } from '../work-orders/repository';
import { CLOSED_STATUSES } from '../work-orders/status';
import { applyReworkWaiver, detailsOfWorkOrder, hasLockedDetails, type DetailRow } from './repository';
import {
  findReworkCase,
  insertReworkCase,
  listUnjudgedCases,
  recordVerdict,
  relinkReworkCase,
  type ReworkCaseRow,
  type ReworkVerdict,
} from './rework-repository';

export type ReworkErrorCode =
  | 'rework_case_not_found'
  | 'original_not_found'
  | 'original_not_completed'
  | 'same_work_order'
  | 'rework_already_judged'
  | 'work_order_not_closed'
  | 'details_locked'
  | 'invalid_selection';

export class ReworkError extends Error {
  constructor(readonly code: ReworkErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;

const detailKey = (d: Pick<DetailRow, 'sourceKind' | 'sourceId'>) => `${d.sourceKind}:${d.sourceId}`;

/**
 * 標記為疑似回修並連到原工單（GLOSSARY「疑似回修」）。櫃檯（含負責人）可標任何工單，技師只能標被指派給自己的；
 * 原工單必須已完工且不是自己。判定前可改連另一張原工單，判定後不能再標；明細已列月結後標記也沒有意義，一併拒絕。
 * 同一張原工單重複標記是冪等的（不重複記錄）。
 */
export function markRework(
  deps: Deps,
  actor: { providerId: string; account: { id: string; roles: readonly Role[] } },
  workOrderId: string,
  originalWorkOrderId: string,
): Promise<ReworkCaseRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    // 技師的指派檢查沿用服務單簽收的鎖法：鎖住工單、確認被指派，不要求工單未結（完工後仍可補標）。
    const workOrder = viewerOf(actor.account).seesAll ? await lockWorkOrder(tx, workOrderId) : await lockWorkOrderForSheet(tx, actor.account.id, workOrderId);
    if (!workOrder) throw new WorkOrderError('work_order_not_found');
    if (originalWorkOrderId === workOrderId) throw new ReworkError('same_work_order');
    const original = await findWorkOrder(tx, originalWorkOrderId);
    if (!original) throw new ReworkError('original_not_found');
    if (original.status !== 'completed') throw new ReworkError('original_not_completed');

    const existing = await findReworkCase(tx, workOrderId);
    if (existing?.verdict) throw new ReworkError('rework_already_judged');
    if (existing?.originalWorkOrderId === originalWorkOrderId) return existing;
    if (await hasLockedDetails(tx, workOrderId)) throw new ReworkError('details_locked');

    const marked = existing
      ? await relinkReworkCase(tx, workOrderId, originalWorkOrderId)
      : await insertReworkCase(tx, {
          providerId: actor.providerId,
          workOrderId,
          originalWorkOrderId,
          markedBy: actor.account.id,
          markedAt: deps.clock.now(),
        });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.account.id,
      action: 'rework.marked',
      targetType: 'work_order',
      targetId: workOrderId,
      before: existing && { originalWorkOrderId: existing.originalWorkOrderId },
      after: { originalWorkOrderId, originalWorkOrderNumber: original.number },
    });
    return marked;
  });
}

export interface ReworkScreen {
  case: ReworkCaseRow;
  workOrder: Pick<WorkOrderRow, 'id' | 'number' | 'status' | 'completedAt' | 'cancelledAt'> & { siteName: string };
  /** 本工單的計費明細；判定「不收費」就是標在這些列上。 */
  details: DetailRow[];
  /** 原工單並排給負責人看：到場日與用料、計費明細（含保固到期日）。 */
  original: {
    id: string;
    number: number;
    completedAt: Date | null;
    visits: { id: string; startedAt: Date; endedAt: Date | null; parts: { name: string; quantity: number; unit: string | null; equipmentId: string }[] }[];
    details: DetailRow[];
  };
}

async function screenOf(tx: Tx, reworkCase: ReworkCaseRow): Promise<ReworkScreen> {
  const workOrder = (await findWorkOrder(tx, reworkCase.workOrderId))!;
  const original = (await findWorkOrder(tx, reworkCase.originalWorkOrderId))!;
  const [details, originalDetails, originalVisits] = await Promise.all([
    detailsOfWorkOrder(tx, workOrder.id),
    detailsOfWorkOrder(tx, original.id),
    loadVisitViews(tx, original.id),
  ]);
  return {
    case: reworkCase,
    workOrder: {
      id: workOrder.id,
      number: workOrder.number,
      status: workOrder.status,
      completedAt: workOrder.completedAt,
      cancelledAt: workOrder.cancelledAt,
      siteName: workOrder.site.name,
    },
    details,
    original: {
      id: original.id,
      number: original.number,
      completedAt: original.completedAt,
      visits: originalVisits.map((visit) => ({
        id: visit.id,
        startedAt: visit.startedAt,
        endedAt: visit.endedAt,
        parts: visit.parts.map((part) => ({ name: part.name, quantity: part.quantity, unit: part.unit, equipmentId: part.equipmentId })),
      })),
      details: originalDetails,
    },
  };
}

/** 判定畫面：本工單與原工單並排。 */
export function getReworkScreen(deps: Pick<AuthDeps, 'sql'>, providerId: string, workOrderId: string): Promise<ReworkScreen> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const reworkCase = await findReworkCase(tx, workOrderId);
    if (!reworkCase) throw new ReworkError('rework_case_not_found');
    return screenOf(tx, reworkCase);
  });
}

export interface PendingRework {
  workOrderId: string;
  workOrderNumber: number;
  status: WorkOrderRow['status'];
  siteName: string;
  originalWorkOrderId: string;
  originalWorkOrderNumber: number;
  markedAt: Date;
}

/** 待判定回修清單：所有未判定的疑似回修工單（不論工單是否已完工）。 */
export function listPendingRework(deps: Pick<AuthDeps, 'sql'>, providerId: string): Promise<PendingRework[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const items: PendingRework[] = [];
    for (const reworkCase of await listUnjudgedCases(tx)) {
      const workOrder = (await findWorkOrder(tx, reworkCase.workOrderId))!;
      const original = (await findWorkOrder(tx, reworkCase.originalWorkOrderId))!;
      items.push({
        workOrderId: workOrder.id,
        workOrderNumber: workOrder.number,
        status: workOrder.status,
        siteName: workOrder.site.name,
        originalWorkOrderId: original.id,
        originalWorkOrderNumber: original.number,
        markedAt: reworkCase.markedAt,
      });
    }
    return items;
  });
}

export interface JudgeInput {
  verdict: ReworkVerdict;
  /** 判定理由（必填，進操作紀錄）。 */
  reason: string;
  /** 部分收費時不收費的計費明細 id；其餘結論為 null。 */
  waivedDetailIds: string[] | null;
}

/**
 * 回修判定（只有負責人）：保固內免費（本工單每一列不收費）、部分收費（選取的列不收費）、一般維修（照常收費）。
 * 結論落在本工單未列月結的計費明細上（rework_waived、應收 0），之後重新產生明細時照結論標記。
 * 工單必須已完工或取消（計費明細要先產生才有列可標）；明細已列月結後不能再判定。同一把工單列鎖與完工、簽收共用。
 */
export function judgeRework(
  deps: Deps,
  actor: { providerId: string; accountId: string },
  workOrderId: string,
  input: JudgeInput,
): Promise<ReworkScreen> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const workOrder = await lockWorkOrder(tx, workOrderId);
    if (!workOrder) throw new WorkOrderError('work_order_not_found');
    const previous = await findReworkCase(tx, workOrderId);
    if (!previous) throw new ReworkError('rework_case_not_found');
    if (!CLOSED_STATUSES.includes(workOrder.status)) throw new ReworkError('work_order_not_closed');
    if (await hasLockedDetails(tx, workOrderId)) throw new ReworkError('details_locked');

    const details = await detailsOfWorkOrder(tx, workOrderId);
    let waived: DetailRow[] = [];
    if (input.verdict === 'free') waived = details;
    if (input.verdict === 'partial') {
      const ids = new Set(input.waivedDetailIds);
      waived = details.filter((d) => ids.has(d.id));
      if (waived.length !== ids.size || waived.length === details.length) throw new ReworkError('invalid_selection');
    }
    const waivedKeys = waived.map(detailKey);
    const judged = await recordVerdict(tx, workOrderId, {
      verdict: input.verdict,
      reason: input.reason,
      waivedLines: input.verdict === 'partial' ? waivedKeys : [],
      judgedBy: actor.accountId,
      judgedAt: deps.clock.now(),
    });
    await applyReworkWaiver(tx, workOrderId, input.verdict === 'free' ? null : waivedKeys);

    const waivedIds = new Set(waived.map((d) => d.id));
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'rework.judged',
      targetType: 'work_order',
      targetId: workOrderId,
      before: { verdict: previous.verdict, reason: previous.reason },
      after: {
        verdict: judged.verdict,
        reason: judged.reason,
        originalWorkOrderId: judged.originalWorkOrderId,
        waivedLines: waived.map((d) => ({ id: d.id, description: d.description, standardAmount: d.standardAmount })),
        chargedAmount: details.reduce((sum, d) => (d.covered || waivedIds.has(d.id) ? sum : sum + d.standardAmount), 0),
      },
    });
    return screenOf(tx, judged);
  });
}
