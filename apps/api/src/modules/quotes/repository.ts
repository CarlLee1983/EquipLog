import type { Tx } from '../../db/client';
import type { AuthorizationDecision, AuthorizationMethod, QuoteLineKind } from './kinds';

export interface QuoteRow {
  id: string;
  workOrderId: string;
  currentVersion: number;
  createdAt: Date;
}

export interface VersionRow {
  version: number;
  createdBy: string;
  createdAt: Date;
}

export interface LineRow {
  id: string;
  position: number;
  kind: QuoteLineKind;
  name: string;
  unit: string | null;
  quantity: number;
  /** 新台幣整數元。 */
  unitPrice: number;
  /** 來源價目表項目（建立當下的參考；價目表之後可能已刪除）。 */
  priceListItemId: string | null;
}

export type NewLine = Omit<LineRow, 'id'>;

export interface AuthorizationRow {
  id: string;
  quoteLineId: string;
  decision: AuthorizationDecision;
  method: AuthorizationMethod;
  authorizer: { name: string; phone: string | null; role: string | null };
  authorizedAt: Date;
  evidenceFileId: string | null;
  recordedBy: string;
  createdAt: Date;
}

const toQuote = (row: Record<string, any>): QuoteRow => ({
  id: row.id,
  workOrderId: row.work_order_id,
  currentVersion: row.current_version,
  createdAt: row.created_at,
});

const toLine = (row: Record<string, any>): LineRow => ({
  id: row.id,
  position: row.position,
  kind: row.kind,
  name: row.name,
  unit: row.unit,
  quantity: Number(row.quantity),
  unitPrice: row.unit_price,
  priceListItemId: row.price_list_item_id,
});

const toAuthorization = (row: Record<string, any>): AuthorizationRow => ({
  id: row.id,
  quoteLineId: row.quote_line_id,
  decision: row.decision,
  method: row.method,
  authorizer: { name: row.authorizer_name, phone: row.authorizer_phone, role: row.authorizer_role },
  authorizedAt: row.authorized_at,
  evidenceFileId: row.evidence_file_id,
  recordedBy: row.recorded_by,
  createdAt: row.created_at,
});

export async function findQuoteByWorkOrder(tx: Tx, workOrderId: string): Promise<QuoteRow | null> {
  const [row] = await tx`SELECT * FROM quotes WHERE work_order_id = ${workOrderId}`;
  return row ? toQuote(row) : null;
}

export async function insertQuote(tx: Tx, quote: { providerId: string; workOrderId: string; createdAt: Date }): Promise<QuoteRow> {
  const [row] = await tx`
    INSERT INTO quotes (provider_id, work_order_id, current_version, created_at)
    VALUES (${quote.providerId}, ${quote.workOrderId}, 1, ${quote.createdAt})
    RETURNING *`;
  return toQuote(row);
}

export async function setCurrentVersion(tx: Tx, quoteId: string, version: number): Promise<void> {
  await tx`UPDATE quotes SET current_version = ${version} WHERE id = ${quoteId}`;
}

export async function insertVersion(
  tx: Tx,
  version: VersionRow & { providerId: string; quoteId: string },
): Promise<void> {
  await tx`
    INSERT INTO quote_versions (provider_id, quote_id, version, created_by, created_at)
    VALUES (${version.providerId}, ${version.quoteId}, ${version.version}, ${version.createdBy}, ${version.createdAt})`;
}

export async function insertLines(
  tx: Tx,
  scope: { providerId: string; quoteId: string; version: number },
  lines: NewLine[],
): Promise<void> {
  for (const line of lines) {
    await tx`
      INSERT INTO quote_lines (provider_id, quote_id, version, position, kind, name, unit, quantity, unit_price, price_list_item_id)
      VALUES (${scope.providerId}, ${scope.quoteId}, ${scope.version}, ${line.position}, ${line.kind}, ${line.name}, ${line.unit},
              ${line.quantity}, ${line.unitPrice}, ${line.priceListItemId})`;
  }
}

/** 舊的在前。 */
export async function listVersions(tx: Tx, quoteId: string): Promise<VersionRow[]> {
  const rows = await tx`SELECT version, created_by, created_at FROM quote_versions WHERE quote_id = ${quoteId} ORDER BY version`;
  return rows.map((row: Record<string, any>) => ({ version: row.version, createdBy: row.created_by, createdAt: row.created_at }));
}

export async function linesOf(tx: Tx, quoteId: string, version: number): Promise<LineRow[]> {
  const rows = await tx`SELECT * FROM quote_lines WHERE quote_id = ${quoteId} AND version = ${version} ORDER BY position`;
  return rows.map(toLine);
}

/** 該工單報價裡的項目（任何版本）；不屬於這張工單或不存在回 null。 */
export async function findLineOfWorkOrder(
  tx: Tx,
  workOrderId: string,
  lineId: string,
): Promise<(LineRow & { quoteId: string; version: number }) | null> {
  const [row] = await tx`
    SELECT l.* FROM quote_lines l JOIN quotes q ON q.id = l.quote_id
    WHERE q.work_order_id = ${workOrderId} AND l.id = ${lineId}`;
  return row ? { ...toLine(row), quoteId: row.quote_id, version: row.version } : null;
}

export async function insertAuthorization(
  tx: Tx,
  authorization: Omit<AuthorizationRow, 'id'> & { providerId: string },
): Promise<AuthorizationRow> {
  const [row] = await tx`
    INSERT INTO quote_authorizations (provider_id, quote_line_id, decision, method, authorizer_name, authorizer_phone, authorizer_role,
                                      authorized_at, evidence_file_id, recorded_by, created_at)
    VALUES (${authorization.providerId}, ${authorization.quoteLineId}, ${authorization.decision}, ${authorization.method},
            ${authorization.authorizer.name}, ${authorization.authorizer.phone}, ${authorization.authorizer.role},
            ${authorization.authorizedAt}, ${authorization.evidenceFileId}, ${authorization.recordedBy}, ${authorization.createdAt})
    RETURNING *`;
  return toAuthorization(row);
}

/** 各項目的授權記錄，依記錄順序（舊的在前）。 */
export async function authorizationsOf(tx: Tx, lineIds: string[]): Promise<Map<string, AuthorizationRow[]>> {
  const byLine = new Map<string, AuthorizationRow[]>();
  if (lineIds.length === 0) return byLine;
  const rows = await tx`
    SELECT * FROM quote_authorizations
    WHERE quote_line_id = ANY(${tx.array(lineIds, 'TEXT')}::uuid[]) ORDER BY seq`;
  for (const row of rows) {
    const authorization = toAuthorization(row);
    byLine.set(authorization.quoteLineId, [...(byLine.get(authorization.quoteLineId) ?? []), authorization]);
  }
  return byLine;
}
