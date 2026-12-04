import { send } from './api';
import type { PriceItemKind } from './price-list-api';

export type QuoteLineKind = PriceItemKind | 'other';
export type AuthorizationStatus = 'approved' | 'declined' | 'unauthorized';
export type AuthorizationMethod = 'phone' | 'line' | 'on_site_signature' | 'written';

export const KIND_LABEL: Record<QuoteLineKind, string> = { part: '料件', labor: '工資', visit_fee: '到場費', other: '其他' };
export const STATUS_LABEL: Record<AuthorizationStatus, string> = { approved: '已授權', declined: '客戶不同意', unauthorized: '未授權' };
export const METHOD_LABEL: Record<AuthorizationMethod, string> = { phone: '電話', line: 'LINE', on_site_signature: '現場簽名', written: '書面' };

export interface Authorization {
  id: string;
  decision: 'approved' | 'declined';
  method: AuthorizationMethod;
  authorizer: { name: string; phone: string | null; role: string | null };
  authorizedAt: string;
  evidenceFileId: string | null;
}

export interface QuoteLine {
  id: string;
  position: number;
  kind: QuoteLineKind;
  name: string;
  unit: string | null;
  quantity: number;
  unitPrice: number;
  priceListItemId: string | null;
  amount: number;
  authorization: AuthorizationStatus;
  authorizations: Authorization[];
}

export interface Quote {
  id: string;
  currentVersion: number;
  version: number;
  lines: QuoteLine[];
  total: number;
  versions: { version: number; createdAt: string }[];
}

export interface LineDraft {
  priceListItemId: string | null;
  kind: QuoteLineKind | null;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
}

export interface Authorizer {
  contactId: string;
  name: string;
  phone: string | null;
  role: string | null;
  source: 'site' | 'customer';
}

/** 別人已經存了新版本。 */
export class VersionConflictError extends Error {
  constructor(readonly currentVersion: number) {
    super('version_conflict');
  }
}

async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  if (body?.error === 'version_conflict') throw new VersionConflictError(body.currentVersion);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

/** 還沒有報價回 null。 */
export async function fetchQuote(workOrderId: string, version?: number): Promise<Quote | null> {
  const res = await send('GET', `/api/work-orders/${workOrderId}/quote${version ? `?version=${version}` : ''}`);
  if (res.status === 404) return null;
  return (await (await ok(res)).json()).quote;
}

/** 價目表項目的類型跟著價目表，不送；其他欄位照送（名稱、單位、單價覆寫預設）。 */
export async function saveQuote(workOrderId: string, baseVersion: number | null, lines: LineDraft[]): Promise<Quote> {
  const body = {
    baseVersion,
    lines: lines.map((l) => ({
      priceListItemId: l.priceListItemId,
      kind: l.priceListItemId ? null : l.kind,
      name: l.name,
      unit: l.unit || null,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
    })),
  };
  return (await (await ok(await send('PUT', `/api/work-orders/${workOrderId}/quote`, body))).json()).quote;
}

export async function fetchAuthorizers(workOrderId: string): Promise<Authorizer[]> {
  return (await (await ok(await send('GET', `/api/work-orders/${workOrderId}/authorizers`))).json()).authorizers;
}

export async function recordAuthorization(workOrderId: string, body: Record<string, unknown>): Promise<void> {
  await ok(await send('POST', `/api/work-orders/${workOrderId}/quote/authorizations`, body));
}

export const printUrl = (workOrderId: string, version: number) => `/api/work-orders/${workOrderId}/quote/print?version=${version}`;
