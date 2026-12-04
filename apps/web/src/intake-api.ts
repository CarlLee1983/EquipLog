import { send } from './api';
import type { Contact, Site } from './customers-api';

export type WorkOrderKind = 'emergency' | 'preventive' | 'other';

export const KIND_LABEL: Record<WorkOrderKind, string> = { emergency: '急修', preventive: '定保', other: '其他' };

export const STATUS_LABEL: Record<string, string> = {
  pending_dispatch: '待派工',
  dispatched: '已派工',
  in_progress: '處理中',
  on_hold: '暫停',
  completed: '完工',
  cancelled: '取消',
};

export interface WorkOrderSummary {
  id: string;
  number: number;
  kind: WorkOrderKind;
  status: string;
  reportedText: string;
  calledAt: string;
  completedAt: string | null;
  equipmentIds: string[];
}

export interface EquipmentCard {
  id: string;
  categoryName: string;
  brand: string | null;
  model: string | null;
  serialLast4: string | null;
  aliases: string[];
  location: string | null;
  photoFileId: string | null;
  matched: boolean;
  lastWorkOrder: WorkOrderSummary | null;
  reworkHint: WorkOrderSummary | null;
}

export interface SiteResult {
  id: string;
  name: string;
  address: string;
  phone: string | null;
  customer: { id: string; brandName: string } | null;
  openWorkOrders: WorkOrderSummary[];
  equipment: EquipmentCard[];
}

export interface Technician {
  id: string;
  name: string;
}

/** 從聯絡人挑選（contactId），或直接手打。 */
export type PersonInput = { contactId: string } | { name: string; phone: string | null; role: string | null };

export interface WorkOrderDraft {
  kind: WorkOrderKind;
  reportedText: string;
  reporter: PersonInput | null;
  siteContact: PersonInput | null;
  impact: string;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  leadTechnicianId: string | null;
  assistantTechnicianIds: string[];
}

export interface CallDraft {
  content: string;
  caller: PersonInput | null;
}

/** 非 2xx 就丟出錯誤碼（API 的 error 欄位），讓畫面顯示。 */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function searchIntake(query: string): Promise<SiteResult[]> {
  return (await (await ok(await send('GET', `/api/search?q=${encodeURIComponent(query)}`))).json()).sites;
}

export async function fetchTechnicians(): Promise<Technician[]> {
  return (await (await ok(await send('GET', '/api/work-orders/technicians'))).json()).technicians;
}

/** 據點與其客戶的聯絡人，供挑選報修人與現場聯絡人。 */
export async function fetchSiteContacts(siteId: string): Promise<Contact[]> {
  const { site } = (await (await ok(await send('GET', `/api/sites/${siteId}`))).json()) as { site: Site };
  if (site.customerId === null) return site.contacts;
  const { customer } = await (await ok(await send('GET', `/api/customers/${site.customerId}`))).json();
  return [...site.contacts, ...customer.contacts];
}

/** 搜尋無結果時當場建立的新據點，客戶先「待確認」。 */
export async function createPendingSite(body: { name: string; address: string; phone: string }): Promise<SiteResult> {
  const { site } = await (await ok(await send('POST', '/api/sites', body))).json();
  return { id: site.id, name: site.name, address: site.address, phone: site.phone, customer: null, openWorkOrders: [], equipment: [] };
}

export async function createWorkOrder(siteId: string, equipmentIds: string[], draft: WorkOrderDraft): Promise<{ number: number; status: string }> {
  const body = {
    ...draft,
    siteId,
    equipmentIds,
    impact: draft.impact || null,
    scheduledStart: draft.scheduledStart ? new Date(draft.scheduledStart).toISOString() : null,
    scheduledEnd: draft.scheduledEnd ? new Date(draft.scheduledEnd).toISOString() : null,
  };
  return (await (await ok(await send('POST', '/api/work-orders', body))).json()).workOrder;
}

export async function addCall(workOrderId: string, draft: CallDraft): Promise<void> {
  await ok(await send('POST', `/api/work-orders/${workOrderId}/calls`, draft));
}

/** 設備履歷：包含這台設備的工單，新的在前。 */
export async function fetchEquipmentHistory(equipmentId: string): Promise<WorkOrderSummary[]> {
  return (await (await ok(await send('GET', `/api/work-orders?equipmentId=${equipmentId}`))).json()).workOrders;
}
