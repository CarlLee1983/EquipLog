import type { Tx } from '../../db/client';
import type { BillingStatus, DetailRow, StatementRow } from './repository';

/** 月結單上調整明細那一列的類型（與計費明細的 source_kind 並列）。 */
export const ADJUSTMENT_KIND = 'adjustment';

/** 調整明細（GLOSSARY）：月結單確認後的錯誤所做的正或負金額修正，連回原計費明細，列入下一期月結單。 */
export interface AdjustmentRow {
  id: string;
  originalDetailId: string;
  originalStatementId: string;
  customerId: string;
  /** 含稅新台幣整數元，正為加收、負為退減。 */
  amount: number;
  reason: string;
  status: BillingStatus;
  statementId: string | null;
  createdBy: string;
  createdAt: Date;
  /** 原列的內容（月結單上的調整列要連回工單、服務單版本與據點）。 */
  original: Pick<
    DetailRow,
    'workOrderId' | 'workOrderNumber' | 'sheetVersionId' | 'sheetVersionNo' | 'siteId' | 'siteName' | 'siteAddress' | 'equipmentLabel' | 'serviceDate' | 'description' | 'sourceKind'
  >;
}

const COLUMNS = `a.id, a.original_detail_id, a.original_statement_id, a.customer_id, a.amount, a.reason, a.status, a.statement_id, a.created_by, a.created_at,
  d.work_order_id, d.work_order_number, d.sheet_version_id, d.sheet_version_no, d.site_id, d.site_name, d.site_address, d.equipment_label,
  to_char(d.service_date, 'YYYY-MM-DD') AS service_date, d.description, d.source_kind`;

const FROM = 'billing_adjustments a JOIN billing_details d ON d.id = a.original_detail_id';

const toAdjustment = (row: Record<string, any>): AdjustmentRow => ({
  id: row.id,
  originalDetailId: row.original_detail_id,
  originalStatementId: row.original_statement_id,
  customerId: row.customer_id,
  amount: row.amount,
  reason: row.reason,
  status: row.status,
  statementId: row.statement_id,
  createdBy: row.created_by,
  createdAt: row.created_at,
  original: {
    workOrderId: row.work_order_id,
    workOrderNumber: row.work_order_number,
    sheetVersionId: row.sheet_version_id,
    sheetVersionNo: row.sheet_version_no,
    siteId: row.site_id,
    siteName: row.site_name,
    siteAddress: row.site_address,
    equipmentLabel: row.equipment_label,
    serviceDate: row.service_date,
    description: row.description,
    sourceKind: row.source_kind,
  },
});

export interface NewAdjustment {
  providerId: string;
  originalDetailId: string;
  /** 原列所屬的月結單；「下一期」以它的期間迄日判定。 */
  originalStatement: Pick<StatementRow, 'id' | 'periodEnd' | 'customerId'>;
  amount: number;
  reason: string;
  createdBy: string;
  createdAt: Date;
}

export async function insertAdjustment(tx: Tx, a: NewAdjustment): Promise<AdjustmentRow> {
  const [row] = await tx`
    INSERT INTO billing_adjustments (provider_id, original_detail_id, original_statement_id, original_period_end, customer_id, amount, reason,
                                     created_by, created_at)
    VALUES (${a.providerId}, ${a.originalDetailId}, ${a.originalStatement.id}, ${a.originalStatement.periodEnd}, ${a.originalStatement.customerId},
            ${a.amount}, ${a.reason}, ${a.createdBy}, ${a.createdAt})
    RETURNING id`;
  const [created] = await tx`SELECT ${tx.unsafe(COLUMNS)} FROM ${tx.unsafe(FROM)} WHERE a.id = ${row.id}`;
  return toAdjustment(created);
}

export async function adjustmentsOfWorkOrder(tx: Tx, workOrderId: string): Promise<AdjustmentRow[]> {
  const rows = await tx`SELECT ${tx.unsafe(COLUMNS)} FROM ${tx.unsafe(FROM)} WHERE d.work_order_id = ${workOrderId} ORDER BY a.seq`;
  return rows.map(toAdjustment);
}

export async function adjustmentsOfStatement(tx: Tx, statementId: string): Promise<AdjustmentRow[]> {
  const rows = await tx`SELECT ${tx.unsafe(COLUMNS)} FROM ${tx.unsafe(FROM)} WHERE a.statement_id = ${statementId} ORDER BY a.seq`;
  return rows.map(toAdjustment);
}

/**
 * 這張草稿該收的調整明細：同客戶、尚未列月結、原列所屬月結單的期間迄日早於本期起日，
 * 而且本期是原列之後最早的一張草稿（更早的草稿先收；已確認的月結單不在草稿之列，之後才建的調整順延到下一張草稿）。
 */
export async function eligibleAdjustments(tx: Tx, statement: Pick<StatementRow, 'id' | 'customerId' | 'periodStart'>): Promise<AdjustmentRow[]> {
  const rows = await tx`
    SELECT ${tx.unsafe(COLUMNS)} FROM ${tx.unsafe(FROM)}
    WHERE a.status = 'unbilled' AND a.customer_id = ${statement.customerId} AND a.original_period_end < ${statement.periodStart}
      AND NOT EXISTS (
        SELECT 1 FROM statements earlier
        WHERE earlier.customer_id = a.customer_id AND earlier.status = 'draft' AND earlier.id <> ${statement.id}
          AND earlier.period_start > a.original_period_end AND earlier.period_start < ${statement.periodStart})
    ORDER BY a.seq`;
  return rows.map(toAdjustment);
}

/** 讓草稿收的調整明細剛好是 ids：不在名單內的放開，名單內的掛上。 */
export async function setAdjustmentMembers(tx: Tx, statementId: string, ids: string[]): Promise<void> {
  await tx`UPDATE billing_adjustments SET statement_id = NULL WHERE statement_id = ${statementId} AND status = 'unbilled' AND id <> ALL(${tx.array(ids, 'UUID')}::uuid[])`;
  await tx`UPDATE billing_adjustments SET statement_id = ${statementId} WHERE id = ANY(${tx.array(ids, 'UUID')}::uuid[]) AND status = 'unbilled'`;
}

export async function markAdjustments(tx: Tx, statementId: string, from: BillingStatus, to: BillingStatus): Promise<void> {
  await tx`UPDATE billing_adjustments SET status = ${to} WHERE statement_id = ${statementId} AND status = ${from}`;
}
