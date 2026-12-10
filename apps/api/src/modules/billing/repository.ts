import type { Tx } from '../../db/client';
import type { AuthorizationStatus, QuoteLineKind } from '../quotes/kinds';

export const BILLING_STATUSES = ['unbilled', 'billed', 'posted'] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];

export const STATEMENT_STATUSES = ['draft', 'confirmed', 'posted'] as const;
export type StatementStatus = (typeof STATEMENT_STATUSES)[number];

/** 計費明細（GLOSSARY）：一列收費紀錄，金額皆為含稅新台幣整數元。 */
export interface DetailRow {
  id: string;
  workOrderId: string;
  workOrderNumber: number;
  sourceKind: QuoteLineKind;
  sourceId: string;
  sheetVersionId: string;
  sheetVersionNo: number;
  siteId: string;
  siteName: string;
  siteAddress: string;
  /** 工單建立時的客戶快照；null 即客戶待確認。 */
  customerId: string | null;
  billedOn: string;
  visitId: string | null;
  equipmentId: string | null;
  equipmentLabel: string | null;
  serviceDate: string | null;
  description: string;
  quantity: number;
  unit: string | null;
  unitPrice: number;
  standardAmount: number;
  contractId: string | null;
  covered: boolean;
  receivable: number;
  /** 回修判定把這一列標為「不收費（回修保固）」；與合約涵蓋各自獨立，任一為真應收就是 0。 */
  reworkWaived: boolean;
  warrantyExpiresOn: string | null;
  /** 報價沒有對應項目、以價目表標準價計價的明細沒有報價項目。 */
  quoteLineId: string | null;
  authorization: AuthorizationStatus;
  status: BillingStatus;
  statementId: string | null;
  createdAt: Date;
}

export type NewDetail = Omit<DetailRow, 'id' | 'status' | 'statementId' | 'createdAt'> & { providerId: string; createdAt: Date };

export interface StatementRow {
  id: string;
  /** 月結單編號（畫面上的號碼）。 */
  number: number;
  customerId: string;
  customerBrandName: string;
  customerTaxId: string | null;
  customerInvoiceTitle: string | null;
  periodStart: string;
  periodEnd: string;
  status: StatementStatus;
  generatedAt: Date;
  confirmedAt: Date | null;
  confirmedBy: string | null;
  pdfFileId: string | null;
  postedAt: Date | null;
  postedBy: string | null;
  createdAt: Date;
}

const DETAIL_COLUMNS = `id, work_order_id, work_order_number, source_kind, source_id, sheet_version_id, sheet_version_no, site_id, site_name,
  site_address, customer_id, to_char(billed_on, 'YYYY-MM-DD') AS billed_on, visit_id, equipment_id, equipment_label,
  to_char(service_date, 'YYYY-MM-DD') AS service_date, description, quantity, unit, unit_price, standard_amount, contract_id, covered,
  receivable, rework_waived, to_char(warranty_expires_on, 'YYYY-MM-DD') AS warranty_expires_on, quote_line_id, authorization_status, status,
  statement_id, created_at`;

const toDetail = (row: Record<string, any>): DetailRow => ({
  id: row.id,
  workOrderId: row.work_order_id,
  workOrderNumber: row.work_order_number,
  sourceKind: row.source_kind,
  sourceId: row.source_id,
  sheetVersionId: row.sheet_version_id,
  sheetVersionNo: row.sheet_version_no,
  siteId: row.site_id,
  siteName: row.site_name,
  siteAddress: row.site_address,
  customerId: row.customer_id,
  billedOn: row.billed_on,
  visitId: row.visit_id,
  equipmentId: row.equipment_id,
  equipmentLabel: row.equipment_label,
  serviceDate: row.service_date,
  description: row.description,
  quantity: Number(row.quantity),
  unit: row.unit,
  unitPrice: row.unit_price,
  standardAmount: row.standard_amount,
  contractId: row.contract_id,
  covered: row.covered,
  receivable: row.receivable,
  reworkWaived: row.rework_waived,
  warrantyExpiresOn: row.warranty_expires_on,
  quoteLineId: row.quote_line_id,
  authorization: row.authorization_status,
  status: row.status,
  statementId: row.statement_id,
  createdAt: row.created_at,
});

const toStatement = (row: Record<string, any>): StatementRow => ({
  id: row.id,
  number: Number(row.seq),
  customerId: row.customer_id,
  customerBrandName: row.customer_brand_name,
  customerTaxId: row.customer_tax_id,
  customerInvoiceTitle: row.customer_invoice_title,
  periodStart: row.period_start,
  periodEnd: row.period_end,
  status: row.status,
  generatedAt: row.generated_at,
  confirmedAt: row.confirmed_at,
  confirmedBy: row.confirmed_by,
  pdfFileId: row.pdf_file_id,
  postedAt: row.posted_at,
  postedBy: row.posted_by,
  createdAt: row.created_at,
});

const STATEMENT_COLUMNS = `id, seq, customer_id, customer_brand_name, customer_tax_id, customer_invoice_title,
  to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end, status, generated_at, confirmed_at, confirmed_by,
  pdf_file_id, posted_at, posted_by, created_at`;

// ---- 計費明細 ----

/** 以「工單＋來源紀錄」為鍵寫入；已列月結（或已入帳）的列不動。 */
export async function upsertDetail(tx: Tx, d: NewDetail): Promise<void> {
  await tx`
    INSERT INTO billing_details (provider_id, work_order_id, work_order_number, source_kind, source_id, sheet_version_id, sheet_version_no,
      site_id, site_name, site_address, customer_id, billed_on, visit_id, equipment_id, equipment_label, service_date, description,
      quantity, unit, unit_price, standard_amount, contract_id, covered, receivable, rework_waived, warranty_expires_on, quote_line_id,
      authorization_status, created_at)
    VALUES (${d.providerId}, ${d.workOrderId}, ${d.workOrderNumber}, ${d.sourceKind}, ${d.sourceId}, ${d.sheetVersionId}, ${d.sheetVersionNo},
      ${d.siteId}, ${d.siteName}, ${d.siteAddress}, ${d.customerId}, ${d.billedOn}, ${d.visitId}, ${d.equipmentId}, ${d.equipmentLabel},
      ${d.serviceDate}, ${d.description}, ${d.quantity}, ${d.unit}, ${d.unitPrice}, ${d.standardAmount}, ${d.contractId}, ${d.covered},
      ${d.receivable}, ${d.reworkWaived}, ${d.warrantyExpiresOn}, ${d.quoteLineId}, ${d.authorization}, ${d.createdAt})
    ON CONFLICT (work_order_id, source_kind, source_id) DO UPDATE SET
      work_order_number = EXCLUDED.work_order_number, sheet_version_id = EXCLUDED.sheet_version_id, sheet_version_no = EXCLUDED.sheet_version_no,
      site_id = EXCLUDED.site_id, site_name = EXCLUDED.site_name, site_address = EXCLUDED.site_address, customer_id = EXCLUDED.customer_id,
      billed_on = EXCLUDED.billed_on, visit_id = EXCLUDED.visit_id, equipment_id = EXCLUDED.equipment_id,
      equipment_label = EXCLUDED.equipment_label, service_date = EXCLUDED.service_date, description = EXCLUDED.description,
      quantity = EXCLUDED.quantity, unit = EXCLUDED.unit, unit_price = EXCLUDED.unit_price, standard_amount = EXCLUDED.standard_amount,
      contract_id = EXCLUDED.contract_id, covered = EXCLUDED.covered, receivable = EXCLUDED.receivable, rework_waived = EXCLUDED.rework_waived,
      warranty_expires_on = EXCLUDED.warranty_expires_on, quote_line_id = EXCLUDED.quote_line_id,
      authorization_status = EXCLUDED.authorization_status
    WHERE billing_details.status = 'unbilled'`;
}

/** 刪掉這張工單未列月結、且不在 keep 內的明細（完工後修正時「多刪」的部分）。keep 的元素是 `種類:來源識別碼`。 */
export async function deleteUnbilledExcept(tx: Tx, workOrderId: string, keep: string[]): Promise<void> {
  await tx`
    DELETE FROM billing_details
    WHERE work_order_id = ${workOrderId} AND status = 'unbilled' AND (source_kind || ':' || source_id) <> ALL(${tx.array(keep, 'TEXT')}::text[])`;
}

/**
 * 回修判定落在這張工單未列月結的明細上：waivedKeys 內的列（`種類:來源識別碼`）標不收費、應收 0，其餘列還原；
 * waivedKeys 為 null 表示每一列都不收費。
 */
export async function applyReworkWaiver(tx: Tx, workOrderId: string, waivedKeys: string[] | null): Promise<void> {
  await tx`
    UPDATE billing_details d SET rework_waived = w.waived, receivable = CASE WHEN d.covered OR w.waived THEN 0 ELSE d.standard_amount END
    FROM (
      SELECT id, ${waivedKeys === null}::boolean OR (source_kind || ':' || source_id) = ANY(${tx.array(waivedKeys ?? [], 'TEXT')}::text[]) AS waived
      FROM billing_details WHERE work_order_id = ${workOrderId} AND status = 'unbilled'
    ) w
    WHERE d.id = w.id`;
}

export async function hasLockedDetails(tx: Tx, workOrderId: string): Promise<boolean> {
  const [row] = await tx`SELECT EXISTS (SELECT 1 FROM billing_details WHERE work_order_id = ${workOrderId} AND status <> 'unbilled') AS locked`;
  return row.locked;
}

export async function findDetail(tx: Tx, id: string): Promise<DetailRow | null> {
  const [row] = await tx`SELECT ${tx.unsafe(DETAIL_COLUMNS)} FROM billing_details WHERE id = ${id}`;
  return row ? toDetail(row) : null;
}

export async function detailsOfWorkOrder(tx: Tx, workOrderId: string): Promise<DetailRow[]> {
  const rows = await tx`SELECT ${tx.unsafe(DETAIL_COLUMNS)} FROM billing_details WHERE work_order_id = ${workOrderId} ORDER BY seq`;
  return rows.map(toDetail);
}

/** 尚未列月結的明細；customerId 給定時只取該客戶與客戶待確認（customer_id 為 null）的列。 */
export async function listUnbilledDetails(tx: Tx, customerId?: string): Promise<DetailRow[]> {
  const rows =
    customerId === undefined
      ? await tx`SELECT ${tx.unsafe(DETAIL_COLUMNS)} FROM billing_details WHERE status = 'unbilled' ORDER BY work_order_number, seq`
      : await tx`
          SELECT ${tx.unsafe(DETAIL_COLUMNS)} FROM billing_details
          WHERE status = 'unbilled' AND (customer_id = ${customerId} OR customer_id IS NULL) ORDER BY work_order_number, seq`;
  return rows.map(toDetail);
}

export async function detailsOfStatement(tx: Tx, statementId: string): Promise<DetailRow[]> {
  const rows = await tx`
    SELECT ${tx.unsafe(DETAIL_COLUMNS)} FROM billing_details WHERE statement_id = ${statementId}
    ORDER BY site_name, site_id, work_order_number, seq`;
  return rows.map(toDetail);
}

/** 讓草稿的成員剛好是 ids：不在名單內的未列月結明細放開，名單內的掛上。 */
export async function setDraftMembers(tx: Tx, statementId: string, ids: string[]): Promise<void> {
  await tx`UPDATE billing_details SET statement_id = NULL WHERE statement_id = ${statementId} AND status = 'unbilled' AND id <> ALL(${tx.array(ids, 'UUID')}::uuid[])`;
  await tx`UPDATE billing_details SET statement_id = ${statementId} WHERE id = ANY(${tx.array(ids, 'UUID')}::uuid[]) AND status = 'unbilled'`;
}

export async function markDetails(tx: Tx, statementId: string, from: BillingStatus, to: BillingStatus): Promise<void> {
  await tx`UPDATE billing_details SET status = ${to} WHERE statement_id = ${statementId} AND status = ${from}`;
}

// ---- 月結單 ----

export interface DraftHeader {
  providerId: string;
  customer: { id: string; brandName: string; taxId: string | null; invoiceTitle: string | null };
  periodStart: string;
  periodEnd: string;
  now: Date;
}

/** 建立（或重跑）草稿：同客戶同期別只有一張；已確認的月結單不動，回 null。 */
export async function upsertDraft(tx: Tx, d: DraftHeader): Promise<StatementRow | null> {
  const rows = await tx`
    INSERT INTO statements (provider_id, customer_id, customer_brand_name, customer_tax_id, customer_invoice_title,
                            period_start, period_end, status, generated_at, created_at)
    VALUES (${d.providerId}, ${d.customer.id}, ${d.customer.brandName}, ${d.customer.taxId}, ${d.customer.invoiceTitle},
            ${d.periodStart}, ${d.periodEnd}, 'draft', ${d.now}, ${d.now})
    ON CONFLICT (provider_id, customer_id, period_end) DO UPDATE SET
      customer_brand_name = EXCLUDED.customer_brand_name, customer_tax_id = EXCLUDED.customer_tax_id,
      customer_invoice_title = EXCLUDED.customer_invoice_title, period_start = EXCLUDED.period_start, generated_at = EXCLUDED.generated_at
    WHERE statements.status = 'draft'
    RETURNING ${tx.unsafe(STATEMENT_COLUMNS)}`;
  return rows[0] ? toStatement(rows[0]) : null;
}

export async function findStatement(tx: Tx, id: string): Promise<StatementRow | null> {
  const [row] = await tx`SELECT ${tx.unsafe(STATEMENT_COLUMNS)} FROM statements WHERE id = ${id}`;
  return row ? toStatement(row) : null;
}

export async function lockStatement(tx: Tx, id: string): Promise<StatementRow | null> {
  const [row] = await tx`SELECT ${tx.unsafe(STATEMENT_COLUMNS)} FROM statements WHERE id = ${id} FOR UPDATE`;
  return row ? toStatement(row) : null;
}

export interface StatementSummary extends StatementRow {
  lineCount: number;
  totalReceivable: number;
}

export async function listStatements(tx: Tx, filter: { customerId: string | null; status: StatementStatus | null }): Promise<StatementSummary[]> {
  const rows = await tx`
    SELECT ${tx.unsafe(STATEMENT_COLUMNS)},
           (SELECT COUNT(*)::int FROM billing_details d WHERE d.statement_id = statements.id)
             + (SELECT COUNT(*)::int FROM billing_adjustments a WHERE a.statement_id = statements.id) AS line_count,
           (SELECT COALESCE(SUM(d.receivable), 0)::int FROM billing_details d WHERE d.statement_id = statements.id)
             + (SELECT COALESCE(SUM(a.amount), 0)::int FROM billing_adjustments a WHERE a.statement_id = statements.id) AS total_receivable
    FROM statements
    WHERE (${filter.customerId}::uuid IS NULL OR customer_id = ${filter.customerId}) AND (${filter.status}::text IS NULL OR status = ${filter.status})
    ORDER BY seq DESC`;
  return rows.map((row: Record<string, any>) => ({ ...toStatement(row), lineCount: row.line_count, totalReceivable: row.total_receivable }));
}

export async function markConfirmed(tx: Tx, id: string, c: { at: Date; by: string; pdfFileId: string }): Promise<void> {
  await tx`UPDATE statements SET status = 'confirmed', confirmed_at = ${c.at}, confirmed_by = ${c.by}, pdf_file_id = ${c.pdfFileId} WHERE id = ${id}`;
}

export async function markPosted(tx: Tx, id: string, p: { at: Date; by: string }): Promise<void> {
  await tx`UPDATE statements SET status = 'posted', posted_at = ${p.at}, posted_by = ${p.by} WHERE id = ${id}`;
}
