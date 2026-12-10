import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { adjustmentsOfWorkOrder, insertAdjustment, type AdjustmentRow } from './adjustments-repository';
import { findDetail, findStatement } from './repository';
import { BillingError } from './statements';

export type { AdjustmentRow } from './adjustments-repository';

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

/** 一張工單的計費明細所收到的調整明細（對帳人員查看）。 */
export function listWorkOrderAdjustments(deps: Pick<AuthDeps, 'sql'>, providerId: string, workOrderId: string): Promise<AdjustmentRow[]> {
  return withProvider(deps.sql, providerId, (tx) => adjustmentsOfWorkOrder(tx, workOrderId));
}

export interface AdjustmentInput {
  /** 含稅新台幣整數元，正為加收、負為退減；不為 0。 */
  amount: number;
  reason: string;
}

/**
 * 月結單確認後才發現的錯誤：對原計費明細建立調整明細（正或負、原因），歸給原月結單的客戶，列入下一期月結單。
 * 原列必須已列月結（未列月結的明細請直接修正後重跑，見 detail_not_billed）。調整只增不改不刪；調整錯了就再建一筆反向的。
 */
export function createAdjustment(deps: Deps, actor: Actor, detailId: string, input: AdjustmentInput): Promise<AdjustmentRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const detail = await findDetail(tx, detailId);
    if (!detail) throw new BillingError('detail_not_found');
    const statement = detail.statementId === null || detail.status === 'unbilled' ? null : await findStatement(tx, detail.statementId);
    if (!statement) throw new BillingError('detail_not_billed');
    const adjustment = await insertAdjustment(tx, {
      providerId: actor.providerId,
      originalDetailId: detail.id,
      originalStatement: statement,
      amount: input.amount,
      reason: input.reason,
      createdBy: actor.accountId,
      createdAt: deps.clock.now(),
    });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'billing_adjustment.created',
      targetType: 'billing_adjustment',
      targetId: adjustment.id,
      before: null,
      after: {
        originalDetailId: detail.id,
        originalStatementId: statement.id,
        workOrderId: detail.workOrderId,
        workOrderNumber: detail.workOrderNumber,
        description: detail.description,
        customerId: statement.customerId,
        amount: input.amount,
        reason: input.reason,
      },
    });
    return adjustment;
  });
}
