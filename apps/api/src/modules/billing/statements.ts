import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import type { ObjectStorage } from '../../storage/object-storage';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { findCustomerIn, findSiteIn } from '../customers/service';
import { findFile, readFileBytes, storeGeneratedFile } from '../files/service';
import { lockWorkOrder, markBillingLocked } from '../work-orders/service';
import {
  ADJUSTMENT_KIND,
  adjustmentsOfStatement,
  eligibleAdjustments,
  markAdjustments,
  setAdjustmentMembers,
  type AdjustmentRow,
} from './adjustments-repository';
import { isUnauthorized } from './details';
import { periodEndingIn } from './period';
import { renderStatementPdf } from './pdf';
import { unjudgedWorkOrderIds } from './rework-repository';
import {
  detailsOfStatement,
  findStatement,
  listStatements,
  listUnbilledDetails,
  lockStatement,
  markConfirmed,
  markDetails,
  markPosted,
  setDraftMembers,
  upsertDraft,
  type DetailRow,
  type StatementRow,
  type StatementStatus,
  type StatementSummary,
} from './repository';

export type { StatementStatus, StatementSummary } from './repository';

export type BillingErrorCode =
  | 'customer_not_found'
  | 'statement_not_found'
  | 'statement_not_draft'
  | 'statement_not_confirmed'
  | 'statement_outdated'
  | 'statement_empty'
  | 'detail_not_found'
  | 'detail_not_billed';

export class BillingError extends Error {
  constructor(readonly code: BillingErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type StorageDeps = Deps & { storage: ObjectStorage };
type Actor = { providerId: string; accountId: string };

/** 月結單上的一列：連到工單與服務單版本；合約涵蓋的列照列標準金額、註明應收 0；調整明細連回原列。 */
export interface StatementLine {
  id: string;
  workOrderId: string;
  workOrderNumber: number;
  sheetVersionId: string;
  sheetVersionNo: number;
  kind: DetailRow['sourceKind'] | typeof ADJUSTMENT_KIND;
  /** 調整明細連回的原計費明細；一般的列為 null。 */
  adjustsDetailId: string | null;
  description: string;
  equipmentLabel: string | null;
  serviceDate: string | null;
  quantity: number;
  unit: string | null;
  unitPrice: number;
  standardAmount: number;
  covered: boolean;
  contractId: string | null;
  receivable: number;
  reworkWaived: boolean;
  warrantyExpiresOn: string | null;
  /** 合約涵蓋或回修判定不收費時的註記；其餘為 null。 */
  note: string | null;
}

export interface StatementSite {
  siteId: string;
  siteName: string;
  siteAddress: string;
  lines: StatementLine[];
  subtotal: number;
}

export interface StatementView {
  id: string;
  number: number;
  customer: { id: string; brandName: string; taxId: string | null; invoiceTitle: string | null };
  period: { start: string; end: string };
  status: StatementStatus;
  generatedAt: Date;
  confirmedAt: Date | null;
  postedAt: Date | null;
  pdfFileId: string | null;
  /** 內容的雜湊；確認時帶著看到的這一份，內容之後又變了就回 statement_outdated。 */
  contentHash: string;
  sites: StatementSite[];
  totalReceivable: number;
}

export const COVERED_NOTE = '合約涵蓋、應收 0';
export const REWORK_WAIVED_NOTE = '不收費（回修保固）';

const noteOf = (d: DetailRow): string | null => (d.covered ? COVERED_NOTE : d.reworkWaived ? REWORK_WAIVED_NOTE : null);

const lineOf = (d: DetailRow): StatementLine => ({
  id: d.id,
  workOrderId: d.workOrderId,
  workOrderNumber: d.workOrderNumber,
  sheetVersionId: d.sheetVersionId,
  sheetVersionNo: d.sheetVersionNo,
  kind: d.sourceKind,
  adjustsDetailId: null,
  description: d.description,
  equipmentLabel: d.equipmentLabel,
  serviceDate: d.serviceDate,
  quantity: d.quantity,
  unit: d.unit,
  unitPrice: d.unitPrice,
  standardAmount: d.standardAmount,
  covered: d.covered,
  contractId: d.contractId,
  receivable: d.receivable,
  reworkWaived: d.reworkWaived,
  warrantyExpiresOn: d.warrantyExpiresOn,
  note: noteOf(d),
});

/** 調整明細這一列：金額（正或負）就是標準金額與應收，原因當說明，工單、服務單版本與據點取自原列。 */
const adjustmentLineOf = (a: AdjustmentRow): StatementLine => ({
  id: a.id,
  workOrderId: a.original.workOrderId,
  workOrderNumber: a.original.workOrderNumber,
  sheetVersionId: a.original.sheetVersionId,
  sheetVersionNo: a.original.sheetVersionNo,
  kind: ADJUSTMENT_KIND,
  adjustsDetailId: a.originalDetailId,
  description: a.reason,
  equipmentLabel: a.original.equipmentLabel,
  serviceDate: a.original.serviceDate,
  quantity: 1,
  unit: null,
  unitPrice: a.amount,
  standardAmount: a.amount,
  covered: false,
  contractId: null,
  receivable: a.amount,
  reworkWaived: false,
  warrantyExpiresOn: null,
  note: `調整原列：${a.original.description}`,
});

/** 明細與調整明細依據點分組（明細已依據點名稱、工單編號排序；同據點內先明細、後調整，只有調整的據點排在最後）。 */
function viewOf(statement: StatementRow, details: DetailRow[], adjustments: AdjustmentRow[]): StatementView {
  const sites: StatementSite[] = [];
  const add = (place: { siteId: string; siteName: string; siteAddress: string }, line: StatementLine) => {
    let site = sites.find((s) => s.siteId === place.siteId);
    if (!site) {
      site = { siteId: place.siteId, siteName: place.siteName, siteAddress: place.siteAddress, lines: [], subtotal: 0 };
      sites.push(site);
    }
    site.lines.push(line);
    site.subtotal += line.receivable;
  };
  for (const detail of details) add(detail, lineOf(detail));
  for (const adjustment of adjustments) add(adjustment.original, adjustmentLineOf(adjustment));
  return {
    id: statement.id,
    number: statement.number,
    customer: {
      id: statement.customerId,
      brandName: statement.customerBrandName,
      taxId: statement.customerTaxId,
      invoiceTitle: statement.customerInvoiceTitle,
    },
    period: { start: statement.periodStart, end: statement.periodEnd },
    status: statement.status,
    generatedAt: statement.generatedAt,
    confirmedAt: statement.confirmedAt,
    postedAt: statement.postedAt,
    pdfFileId: statement.pdfFileId,
    contentHash: new Bun.CryptoHasher('sha256').update(JSON.stringify(sites)).digest('hex'),
    sites,
    totalReceivable: sites.reduce((sum, site) => sum + site.subtotal, 0),
  };
}

const lineCount = (view: StatementView) => view.sites.reduce((sum, site) => sum + site.lines.length, 0);

/** 明細歸給哪個客戶：工單建立時的客戶快照；客戶待確認的工單看據點目前的客戶（之後補上客戶就進得了月結）。 */
async function effectiveCustomers(tx: Tx, details: DetailRow[]): Promise<Map<string, string | null>> {
  const bySite = new Map<string, string | null>();
  for (const siteId of new Set(details.filter((d) => d.customerId === null).map((d) => d.siteId))) {
    bySite.set(siteId, (await findSiteIn(tx, siteId))?.customerId ?? null);
  }
  return new Map(details.map((d) => [d.id, d.customerId ?? bySite.get(d.siteId) ?? null]));
}

const groupByWorkOrder = (details: DetailRow[]): Map<string, DetailRow[]> => {
  const groups = new Map<string, DetailRow[]>();
  for (const detail of details) groups.set(detail.workOrderId, [...(groups.get(detail.workOrderId) ?? []), detail]);
  return groups;
};

/**
 * 重算草稿的成員：該客戶、完工日落在期間內、尚未列月結的明細；有未授權收費項目、或未判定的疑似回修的工單整張排除。
 * 草稿的內容完全由這個計算決定，所以重跑（與確認前的重算）結果一致。
 */
async function syncDraftMembers(tx: Tx, statement: StatementRow, unbilled?: DetailRow[]): Promise<void> {
  const candidates = unbilled ?? (await listUnbilledDetails(tx, statement.customerId));
  const owners = await effectiveCustomers(tx, candidates);
  const inPeriod = candidates.filter(
    (d) => owners.get(d.id) === statement.customerId && d.billedOn >= statement.periodStart && d.billedOn <= statement.periodEnd,
  );
  const unjudged = await unjudgedWorkOrderIds(tx);
  const included = [...groupByWorkOrder(inPeriod).values()].filter((group) => !unjudged.has(group[0]!.workOrderId) && !group.some(isUnauthorized)).flat();
  await setDraftMembers(tx, statement.id, included.map((d) => d.id));
  await setAdjustmentMembers(tx, statement.id, (await eligibleAdjustments(tx, statement)).map((a) => a.id));
}

const statementViewIn = async (tx: Tx, statement: StatementRow) =>
  viewOf(statement, await detailsOfStatement(tx, statement.id), await adjustmentsOfStatement(tx, statement.id));

export interface DraftInput {
  customerId: string;
  /** YYYY-MM：結帳日落在這個月的那一期。 */
  month: string;
}

/** 產生月結單草稿；同客戶同期別已有草稿就重跑（內容更新、不重複），已確認的月結單回 statement_not_draft。 */
export function runStatementDraft(deps: Deps, actor: Actor, input: DraftInput): Promise<StatementView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const customer = await findCustomerIn(tx, input.customerId);
    if (!customer) throw new BillingError('customer_not_found');
    const period = periodEndingIn(input.month, customer.billingDay);
    const draft = await upsertDraft(tx, {
      providerId: actor.providerId,
      customer,
      periodStart: period.start,
      periodEnd: period.end,
      now: deps.clock.now(),
    });
    if (!draft) throw new BillingError('statement_not_draft');
    await syncDraftMembers(tx, draft);
    return statementViewIn(tx, draft);
  });
}

export function getStatement(deps: Deps, providerId: string, id: string): Promise<StatementView> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const statement = await findStatement(tx, id);
    if (!statement) throw new BillingError('statement_not_found');
    return statementViewIn(tx, statement);
  });
}

export function listProviderStatements(
  deps: Deps,
  providerId: string,
  filter: { customerId: string | null; status: StatementStatus | null },
): Promise<StatementSummary[]> {
  return withProvider(deps.sql, providerId, (tx) => listStatements(tx, filter));
}

/**
 * 鎖住所有可能進這個客戶月結單的工單（依 id 排序），回傳鎖住之後重讀的未列月結明細。
 * 鎖的過程中才完工的工單會出現在重讀結果裡，所以重複到沒有新的工單為止；之後草稿成員只從這份已鎖住的明細算。
 */
async function lockCandidateWorkOrders(tx: Tx, customerId: string): Promise<DetailRow[]> {
  const locked = new Set<string>();
  for (;;) {
    const candidates = await listUnbilledDetails(tx, customerId);
    const fresh = [...new Set(candidates.map((d) => d.workOrderId))].filter((id) => !locked.has(id)).sort();
    if (fresh.length === 0) return candidates;
    for (const workOrderId of fresh) {
      await lockWorkOrder(tx, workOrderId);
      locked.add(workOrderId);
    }
  }
}

/**
 * 確認月結單：在鎖住月結單後重算一次草稿，內容必須與呼叫端看到的 contentHash 相同（否則 statement_outdated），
 * 然後鎖定各列為「已列月結」並凍結 A4 PDF。沒有任何一列不能確認。
 */
export function confirmStatement(deps: StorageDeps, actor: Actor, id: string, contentHash: string): Promise<StatementView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const statement = await lockStatement(tx, id);
    if (!statement) throw new BillingError('statement_not_found');
    if (statement.status !== 'draft') throw new BillingError('statement_not_draft');
    // 先鎖住可能進這張月結單的工單：完工後的修正（重新簽收、記未簽收理由）、回修判定與確認共用工單列鎖，確認算雜湊與鎖定各列之間內容不會被改。
    await syncDraftMembers(tx, statement, await lockCandidateWorkOrders(tx, statement.customerId));
    const draft = await statementViewIn(tx, statement);
    if (draft.contentHash !== contentHash) throw new BillingError('statement_outdated');
    if (lineCount(draft) === 0) throw new BillingError('statement_empty');

    const confirmedAt = deps.clock.now();
    const pdf = await renderStatementPdf({ ...draft, status: 'confirmed', confirmedAt });
    const file = await storeGeneratedFile(tx, deps, actor.providerId, { id: crypto.randomUUID(), contentType: 'application/pdf', bytes: pdf });
    await markConfirmed(tx, id, { at: confirmedAt, by: actor.accountId, pdfFileId: file.id });
    await markDetails(tx, id, 'unbilled', 'billed');
    await markBillingLocked(tx, [...new Set((await detailsOfStatement(tx, id)).map((d) => d.workOrderId))]);
    await markAdjustments(tx, id, 'unbilled', 'billed');
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'statement.confirmed',
      targetType: 'statement',
      targetId: id,
      before: { status: 'draft' },
      after: {
        status: 'confirmed',
        number: statement.number,
        customerId: statement.customerId,
        period: draft.period,
        lineCount: lineCount(draft),
        totalReceivable: draft.totalReceivable,
        pdfFileId: file.id,
      },
    });
    return statementViewIn(tx, (await findStatement(tx, id))!);
  });
}

/** 收款後把整張月結單標為已入帳：各列一起從「已列月結」變「已入帳」。 */
export function postStatement(deps: Deps, actor: Actor, id: string): Promise<StatementView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const statement = await lockStatement(tx, id);
    if (!statement) throw new BillingError('statement_not_found');
    if (statement.status !== 'confirmed') throw new BillingError('statement_not_confirmed');
    await markPosted(tx, id, { at: deps.clock.now(), by: actor.accountId });
    await markDetails(tx, id, 'billed', 'posted');
    await markAdjustments(tx, id, 'billed', 'posted');
    const view = await statementViewIn(tx, (await findStatement(tx, id))!);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'statement.posted',
      targetType: 'statement',
      targetId: id,
      before: { status: 'confirmed' },
      after: { status: 'posted', number: statement.number, totalReceivable: view.totalReceivable },
    });
    return view;
  });
}

/** 已確認的月結單回確認當時凍結的 PDF；草稿由目前的內容即時印出。 */
export function readStatementPdf(deps: StorageDeps, providerId: string, id: string): Promise<{ bytes: Uint8Array; number: number }> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const statement = await findStatement(tx, id);
    if (!statement) throw new BillingError('statement_not_found');
    if (statement.pdfFileId !== null && (await findFile(tx, statement.pdfFileId))) {
      return { bytes: await readFileBytes(deps, tx, providerId, statement.pdfFileId), number: statement.number };
    }
    return { bytes: await renderStatementPdf(await statementViewIn(tx, statement)), number: statement.number };
  });
}

export interface PendingItem {
  workOrderId: string;
  workOrderNumber: number;
  siteName: string;
  /** 歸戶的客戶；null 即客戶待確認。 */
  customer: { id: string; brandName: string } | null;
  reasons: ('customer_pending' | 'unauthorized' | 'rework_pending')[];
  /** 造成「未授權」的收費項目。 */
  unauthorizedItems: { id: string; description: string; authorization: DetailRow['authorization']; standardAmount: number }[];
}

/** 待處理清單：尚未列月結、又因客戶待確認、有未授權收費項目或未判定的疑似回修而進不了月結的工單（整張列出）。 */
export function listPendingWorkOrders(deps: Deps, providerId: string): Promise<PendingItem[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const details = await listUnbilledDetails(tx);
    const owners = await effectiveCustomers(tx, details);
    const unjudged = await unjudgedWorkOrderIds(tx);
    const items: PendingItem[] = [];
    for (const group of groupByWorkOrder(details).values()) {
      const first = group[0]!;
      const customerId = owners.get(first.id) ?? null;
      const unauthorized = group.filter(isUnauthorized);
      const reworkPending = unjudged.has(first.workOrderId);
      if (customerId !== null && unauthorized.length === 0 && !reworkPending) continue;
      const customer = customerId === null ? null : await findCustomerIn(tx, customerId);
      items.push({
        workOrderId: first.workOrderId,
        workOrderNumber: first.workOrderNumber,
        siteName: first.siteName,
        customer: customer && { id: customer.id, brandName: customer.brandName },
        reasons: [
          ...(customerId === null ? (['customer_pending'] as const) : []),
          ...(unauthorized.length > 0 ? (['unauthorized'] as const) : []),
          ...(reworkPending ? (['rework_pending'] as const) : []),
        ],
        unauthorizedItems: unauthorized.map((d) => ({ id: d.id, description: d.description, authorization: d.authorization, standardAmount: d.standardAmount })),
      });
    }
    return items.sort((a, b) => a.workOrderNumber - b.workOrderNumber);
  });
}
