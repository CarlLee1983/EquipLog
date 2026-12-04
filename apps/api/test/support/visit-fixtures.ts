import type { Harness, TestClient } from './harness';
import { createCategory, createCustomer, createEquipment, createSite, createWorkOrder, created, setupProvider } from './intake-fixtures';

/** 服務單與工單狀態測試共用：好食堂清水店兩台設備、一張指派給陳師傅的工單，周師傅沒被指派。 */
export async function seedVisitScenario(h: Harness) {
  const a = await setupProvider(h);
  const category = await createCategory(a.ownerClient, '冷藏櫃');
  const customer = await createCustomer(a.counter, '好食堂');
  const site = await createSite(a.counter, {
    name: '好食堂 清水店',
    address: '台中市清水區中山路 100 號',
    phone: '04-2622-1111',
    customerId: customer.id,
    contacts: [{ name: '王小姐', phone: '0912-111-222', role: '店長' }],
  });
  const bigFridge = await createEquipment(a.counter, site.id, category, { brand: '冰友', model: 'BF-200', aliases: ['大冰箱'], location: '後場' });
  const backFridge = await createEquipment(a.counter, site.id, category, { brand: '凍康', model: 'DK-80', aliases: ['後面冰箱'] });
  const strangerAccount = await h.createAccount(a.provider, { name: '周師傅', roles: ['technician'] });
  const lead = await h.signIn(a.technicianAccount);
  const stranger = await h.signIn(strangerAccount);
  const dispatched = (extra: Record<string, unknown> = {}) =>
    createWorkOrder(a.counter, { siteId: site.id, leadTechnicianId: a.technicianAccount.id, equipmentIds: [bigFridge.id], ...extra });
  return { ...a, category, customer, site, bigFridge, backFridge, strangerAccount, lead, stranger, dispatched };
}

export async function startVisit(
  tech: TestClient,
  workOrderId: string,
  startedAt = '2026-01-05T10:00:00+08:00',
  endedAt: string | null = '2026-01-05T11:00:00+08:00',
): Promise<any> {
  return (await created(await tech.post(`/api/work-orders/${workOrderId}/visits`, { startedAt, endedAt }))).visit;
}

export async function recordInspection(tech: TestClient, visitId: string, equipmentId: string, observation: string): Promise<any> {
  return (await created(await tech.post(`/api/visits/${visitId}/inspections`, { equipmentId, observation }))).inspection;
}

export async function recordPart(tech: TestClient, visitId: string, equipmentId: string, name: string, quantity = 1): Promise<any> {
  return (await created(await tech.post(`/api/visits/${visitId}/parts`, { equipmentId, name, quantity, unit: '個' }))).part;
}

export async function recordLabor(tech: TestClient, visitId: string, equipmentId: string, accountId: string, hours: number): Promise<void> {
  const res = await tech.request('PUT', `/api/visits/${visitId}/labor`, { equipmentId, accountId, hours });
  if (res.status !== 200) throw new Error(`測試記錄工時失敗：${res.status} ${await res.text()}`);
}
