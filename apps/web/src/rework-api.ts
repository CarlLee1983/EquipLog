import { send } from './api';

export type ReworkVerdict = 'free' | 'partial' | 'regular';

export const VERDICT_LABEL: Record<ReworkVerdict, string> = { free: '保固內免費', partial: '部分收費', regular: '一般維修' };

export interface WorkOrderOption {
  id: string;
  number: number;
  status: string;
  site: { name: string };
}

export interface PendingRework {
  workOrderId: string;
  workOrderNumber: number;
  status: string;
  siteName: string;
  originalWorkOrderId: string;
  originalWorkOrderNumber: number;
  markedAt: string;
}

export interface ReworkDetail {
  id: string;
  sourceKind: 'part' | 'labor' | 'visit_fee' | 'other';
  description: string;
  serviceDate: string | null;
  standardAmount: number;
  receivable: number;
  reworkWaived: boolean;
  warrantyExpiresOn: string | null;
}

export interface ReworkScreen {
  case: { workOrderId: string; originalWorkOrderId: string; verdict: ReworkVerdict | null; reason: string | null };
  workOrder: { id: string; number: number; status: string; siteName: string };
  details: ReworkDetail[];
  original: {
    id: string;
    number: number;
    visits: { id: string; startedAt: string; parts: { name: string; quantity: number; unit: string | null }[] }[];
    details: ReworkDetail[];
  };
}

async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function fetchWorkOrderOptions(): Promise<WorkOrderOption[]> {
  return (await (await ok(await send('GET', '/api/work-orders'))).json()).workOrders;
}

export async function markRework(workOrderId: string, originalWorkOrderId: string): Promise<void> {
  await ok(await send('PUT', `/api/rework/work-orders/${workOrderId}`, { originalWorkOrderId }));
}

export async function fetchPendingRework(): Promise<PendingRework[]> {
  return (await (await ok(await send('GET', '/api/rework/pending'))).json()).cases;
}

export async function fetchReworkScreen(workOrderId: string): Promise<ReworkScreen> {
  return (await (await ok(await send('GET', `/api/rework/work-orders/${workOrderId}`))).json()).rework;
}

export async function judgeRework(
  workOrderId: string,
  body: { verdict: ReworkVerdict; reason: string; waivedDetailIds?: string[] },
): Promise<ReworkScreen> {
  return (await (await ok(await send('POST', `/api/rework/work-orders/${workOrderId}/judgement`, body))).json()).rework;
}

export async function fetchReworkWindowDays(): Promise<number> {
  return (await (await ok(await send('GET', '/api/providers/settings'))).json()).settings.reworkWindowDays;
}

export async function saveReworkWindowDays(reworkWindowDays: number): Promise<void> {
  await ok(await send('PUT', '/api/providers/settings', { reworkWindowDays }));
}
