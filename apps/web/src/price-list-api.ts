import { send } from './api';

export type PriceItemKind = 'part' | 'labor' | 'visit_fee';

export const PRICE_KIND_LABEL: Record<PriceItemKind, string> = { part: '料件', labor: '工資', visit_fee: '到場費' };

export interface PriceItem {
  id: string;
  kind: PriceItemKind;
  name: string;
  unit: string | null;
  unitPrice: number;
  warrantyDays: number | null;
}

export type PriceItemDraft = Omit<PriceItem, 'id'>;

async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function fetchPriceList(): Promise<PriceItem[]> {
  return (await (await ok(await send('GET', '/api/price-list'))).json()).items;
}

export async function createPriceItem(draft: PriceItemDraft): Promise<void> {
  await ok(await send('POST', '/api/price-list', draft));
}

/** 類型不能改，所以不送。 */
export async function changePriceItem(id: string, draft: PriceItemDraft): Promise<void> {
  const { kind: _kind, ...fields } = draft;
  await ok(await send('PATCH', `/api/price-list/${id}`, fields));
}

export async function deletePriceItem(id: string): Promise<void> {
  await ok(await send('DELETE', `/api/price-list/${id}`));
}
