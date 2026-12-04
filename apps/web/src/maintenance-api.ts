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

export interface GenerationSummary {
  today: string;
  through: string;
  tasksCreated: number;
  workOrders: { id: string; number: number; dueOn: string; created: boolean }[];
  skippedUncovered: number;
}

/** 負責人手動觸發每日產生作業；重跑不會重複產生。 */
export async function generateNow(): Promise<GenerationSummary> {
  return (await (await ok(await send('POST', '/api/maintenance/generation'))).json()).generation;
}

export interface TaskItem extends TemplateItem {
  index: number;
  result: { value: unknown; abnormal: boolean } | null;
}

export interface MaintenanceTask {
  id: string;
  equipmentId: string;
  dueOn: string;
  template: { version: number; name: string };
  items: TaskItem[];
  abnormal: boolean;
  followUpWorkOrderId: string | null;
  warning: 'equipment_left_contract' | null;
}

export async function fetchTasks(workOrderId: string): Promise<MaintenanceTask[]> {
  return (await (await ok(await send('GET', `/api/maintenance-tasks?workOrderId=${workOrderId}`))).json()).tasks;
}

export async function saveResults(taskId: string, results: { index: number; value: unknown }[]): Promise<void> {
  await ok(await send('PUT', `/api/maintenance-tasks/${taskId}/results`, { results }));
}

export async function openEmergency(taskId: string): Promise<void> {
  await ok(await send('POST', `/api/maintenance-tasks/${taskId}/emergency-work-order`, {}));
}

export interface TaskWarning {
  taskId: string;
  workOrderId: string;
  workOrderNumber: number;
  siteName: string;
  equipmentId: string;
  dueOn: string;
}

export async function fetchTaskWarnings(): Promise<TaskWarning[]> {
  return (await (await ok(await send('GET', '/api/maintenance-tasks/warnings'))).json()).warnings;
}
