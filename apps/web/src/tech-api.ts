import { send } from './api';
import { cachedFetch } from './offline/cached-fetch';
import type { WorkOrderKind } from './intake-api';
import type { Equipment } from './equipment-api';

export interface Person {
  name: string;
  phone: string | null;
  role: string | null;
}

export interface TechWorkOrder {
  id: string;
  number: number;
  kind: WorkOrderKind;
  status: string;
  siteId: string;
  site: { name: string; address: string; phone: string | null };
  reportedText: string;
  reporter: Person | null;
  siteContact: Person | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  leadTechnicianId: string | null;
  assistantTechnicianIds: string[];
}

export interface VisitTechnician {
  accountId: string;
  name: string;
  role: 'lead' | 'assistant';
}

export interface Inspection {
  id: string;
  equipmentId: string;
  observation: string;
  photoFileIds: string[];
}

export interface Part {
  id: string;
  equipmentId: string;
  name: string;
  quantity: number;
  unit: string | null;
}

export interface Labor {
  equipmentId: string;
  accountId: string;
  hours: number;
}

export interface Visit {
  id: string;
  startedAt: string;
  endedAt: string | null;
  technicians: VisitTechnician[];
  inspections: Inspection[];
  parts: Part[];
  labor: Labor[];
}

export interface TechWorkOrderDetail {
  workOrder: TechWorkOrder;
  equipment: Equipment[];
  visits: Visit[];
}

export interface HistoryEntry {
  visit: { id: string; startedAt: string; endedAt: string | null; technicians: VisitTechnician[] };
  workOrder: { id: string; number: number; reportedText: string };
  inspections: Inspection[];
  parts: Part[];
  labor: Labor[];
}

/** 非 2xx 就丟出錯誤碼（API 的 error 欄位），讓畫面顯示。 */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

// 今日指派與工單詳情連得上就更新本機快取，離線時讀上次的（草稿要靠它選設備）。
export const fetchAssignments = (): Promise<TechWorkOrder[]> =>
  cachedFetch('assignments', async () => (await (await ok(await send('GET', '/api/technician/work-orders'))).json()).workOrders);

export const fetchDetail = (workOrderId: string): Promise<TechWorkOrderDetail> =>
  cachedFetch(`detail:${workOrderId}`, async () => (await ok(await send('GET', `/api/technician/work-orders/${workOrderId}`))).json());

export async function fetchHistory(equipmentId: string): Promise<HistoryEntry[]> {
  return (await (await ok(await send('GET', `/api/equipment/${equipmentId}/history`))).json()).history;
}
