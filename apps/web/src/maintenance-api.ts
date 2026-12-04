import { send } from './api';

export type ItemType = 'check' | 'number' | 'text' | 'photo';

export interface TemplateItem {
  name: string;
  type: ItemType;
  required: boolean;
  unit?: string;
  min?: number;
  max?: number;
}

export interface TemplateVersion {
  version: number;
  name: string;
  items: TemplateItem[];
}

export interface Template extends TemplateVersion {
  id: string;
}

export interface Schedule {
  id: string;
  contractId: string;
  templateId: string;
  intervalMonths: number;
  startOn: string;
  endOn: string;
  equipmentIds: string[];
}

/** 非 2xx 就丟出錯誤碼（API 的 error 欄位），讓畫面顯示。 */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function fetchTemplates(): Promise<Template[]> {
  return (await (await ok(await send('GET', '/api/maintenance/templates'))).json()).templates;
}

export async function saveTemplate(id: string | null, body: { name: string; items: TemplateItem[] }): Promise<void> {
  await ok(await send(id ? 'PATCH' : 'POST', id ? `/api/maintenance/templates/${id}` : '/api/maintenance/templates', body));
}

export async function fetchSchedules(): Promise<Schedule[]> {
  return (await (await ok(await send('GET', '/api/maintenance/schedules'))).json()).schedules;
}

export async function createSchedule(body: Record<string, unknown>): Promise<void> {
  await ok(await send('POST', '/api/maintenance/schedules', body));
}

export async function fetchDueDates(scheduleId: string): Promise<string[]> {
  return (await (await ok(await send('GET', `/api/maintenance/schedules/${scheduleId}/due-dates`))).json()).dueDates;
}
