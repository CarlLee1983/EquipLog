import { send } from './api';

export type StatementStatus = 'draft' | 'confirmed' | 'posted';

export const STATEMENT_STATUS_LABEL: Record<StatementStatus, string> = { draft: '草稿', confirmed: '已確認', posted: '已入帳' };
export const BILLING_KIND_LABEL = { part: '用料', labor: '工時', visit_fee: '到場費', other: '其他', adjustment: '調整' } as const;

export interface StatementLine {
  id: string;
  workOrderId: string;
  workOrderNumber: number;
  sheetVersionId: string;
  sheetVersionNo: number;
  kind: keyof typeof BILLING_KIND_LABEL;
  /** 調整明細連回的原計費明細；一般的列為 null。 */
  adjustsDetailId: string | null;
  description: string;
  equipmentLabel: string | null;
  serviceDate: string | null;
  standardAmount: number;
  receivable: number;
  reworkWaived: boolean;
  note: string | null;
}

export interface Statement {
  id: string;
  number: number;
  customer: { id: string; brandName: string };
  period: { start: string; end: string };
  status: StatementStatus;
  contentHash: string;
  pdfFileId: string | null;
  sites: { siteId: string; siteName: string; siteAddress: string; subtotal: number; lines: StatementLine[] }[];
  totalReceivable: number;
}

export interface StatementSummary {
  id: string;
  number: number;
  customerBrandName: string;
  periodStart: string;
  periodEnd: string;
  status: StatementStatus;
  lineCount: number;
  totalReceivable: number;
}

export interface PendingItem {
  workOrderId: string;
  workOrderNumber: number;
  siteName: string;
  customer: { id: string; brandName: string } | null;
  reasons: ('customer_pending' | 'unauthorized' | 'rework_pending')[];
  unauthorizedItems: { id: string; description: string; authorization: string; standardAmount: number }[];
}

export const PENDING_REASON_LABEL = { customer_pending: '客戶待確認', unauthorized: '有未授權收費項目', rework_pending: '疑似回修待判定' } as const;

async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function fetchStatements(): Promise<StatementSummary[]> {
  return (await (await ok(await send('GET', '/api/billing/statements'))).json()).statements;
}

export async function fetchStatement(id: string): Promise<Statement> {
  return (await (await ok(await send('GET', `/api/billing/statements/${id}`))).json()).statement;
}

export async function fetchPending(): Promise<PendingItem[]> {
  return (await (await ok(await send('GET', '/api/billing/pending'))).json()).workOrders;
}

export async function runDraft(customerId: string, month: string): Promise<Statement> {
  return (await (await ok(await send('POST', '/api/billing/statements/draft', { customerId, month }))).json()).statement;
}

export async function confirmStatement(id: string, contentHash: string): Promise<Statement> {
  return (await (await ok(await send('POST', `/api/billing/statements/${id}/confirm`, { contentHash }))).json()).statement;
}

export async function postStatement(id: string): Promise<Statement> {
  return (await (await ok(await send('POST', `/api/billing/statements/${id}/post`, {}))).json()).statement;
}

/** 月結單確認後才發現的錯誤：對已列月結的明細建立調整明細（正或負），列入下一期月結單。 */
export async function createAdjustment(detailId: string, amount: number, reason: string): Promise<void> {
  await ok(await send('POST', `/api/billing/details/${detailId}/adjustments`, { amount, reason }));
}

export const statementPdfUrl = (id: string) => `/api/billing/statements/${id}/pdf`;
