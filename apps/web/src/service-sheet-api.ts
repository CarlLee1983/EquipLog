import { send } from './api';

export const HOLD_REASON_LABEL: Record<string, string> = {
  waiting_parts: '待料',
  awaiting_quote_approval: '待報價核可',
  awaiting_callback: '待回訪',
};

export interface ServiceSheet {
  id: string;
  versionNo: number;
  contentHash: string;
  createdAt: string;
  signed: { signedAt: string; signer: { name: string; phone: string | null; role: string | null } } | null;
}

export interface HeldWorkOrder {
  id: string;
  number: number;
  site: { name: string };
  reportedText: string;
  hold: { reason: string; responsibleName: string; followUpOn: string; note: string | null };
}

export interface OpenWorkOrder {
  id: string;
  number: number;
  kind: string;
  status: string;
  site: { name: string };
  reportedText: string;
}

/** 非 2xx 就丟出錯誤碼（API 的 error 欄位），讓畫面顯示。 */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export const pdfUrl = (sheetId: string) => `/api/service-sheets/${sheetId}/pdf`;

export async function fetchSheets(workOrderId: string): Promise<ServiceSheet[]> {
  return (await (await ok(await send('GET', `/api/work-orders/${workOrderId}/service-sheets`))).json()).serviceSheets;
}

/** 凍結目前內容（沒有版本就建第一版，未簽收的版本就刷新）。 */
export async function freezeSheet(workOrderId: string): Promise<ServiceSheet> {
  return (await (await ok(await send('POST', `/api/work-orders/${workOrderId}/service-sheets`, {}))).json()).serviceSheet;
}

export async function signSheet(sheet: ServiceSheet, signer: { name: string; phone: string | null; role: string | null }): Promise<void> {
  await ok(await send('POST', `/api/service-sheets/${sheet.id}/sign`, { contentHash: sheet.contentHash, signer }));
}

export async function holdWorkOrder(
  workOrderId: string,
  body: { reason: string; responsibleId: string; followUpOn: string; note: string | null },
): Promise<void> {
  await ok(await send('POST', `/api/work-orders/${workOrderId}/hold`, body));
}

export async function resumeWorkOrder(workOrderId: string): Promise<void> {
  await ok(await send('POST', `/api/work-orders/${workOrderId}/resume`, {}));
}

export async function fetchHolds(reason: string | null): Promise<HeldWorkOrder[]> {
  const query = reason ? `?reason=${reason}` : '';
  return (await (await ok(await send('GET', `/api/work-orders/holds${query}`))).json()).workOrders;
}

export async function fetchOpenWorkOrders(): Promise<OpenWorkOrder[]> {
  return (await (await ok(await send('GET', '/api/work-orders?open=true'))).json()).workOrders;
}

export async function completeWorkOrder(workOrderId: string, unsignedReason: string | null): Promise<void> {
  await ok(await send('POST', `/api/work-orders/${workOrderId}/complete`, { unsignedReason }));
}

export async function cancelWorkOrder(workOrderId: string, reason: string): Promise<void> {
  await ok(await send('POST', `/api/work-orders/${workOrderId}/cancel`, { reason }));
}
