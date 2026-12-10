import type { Harness, TestClient, TestProvider } from './harness';

export async function created(res: Response): Promise<any> {
  if (res.status !== 201) throw new Error(`測試建立資料失敗：${res.status} ${await res.text()}`);
  return res.json();
}

/** 一家維保商與它的櫃檯、負責人、技師端（接單相關測試共用）。 */
export async function setupProvider(h: Harness, name = 'A 冷凍') {
  const { provider, owner } = await h.createProvider(name);
  const counterAccount = await h.createAccount(provider, { roles: ['counter'] });
  const counter = await h.signIn(counterAccount);
  const ownerClient = await h.signIn(owner);
  const technicianAccount = await h.createAccount(provider, { name: '陳師傅', roles: ['technician'] });
  return { provider, owner, ownerClient, counter, counterAccount, technicianAccount };
}

export async function createCategory(owner: TestClient, name: string): Promise<string> {
  return (await created(await owner.post('/api/equipment-categories', { name }))).category.id;
}

export async function createCustomer(counter: TestClient, brandName = '好食堂'): Promise<any> {
  return (await created(await counter.post('/api/customers', { brandName, taxId: '12345678' }))).customer;
}

export async function createSite(counter: TestClient, body: Record<string, unknown>): Promise<any> {
  return (await created(await counter.post('/api/sites', body))).site;
}

export async function createEquipment(
  counter: TestClient,
  siteId: string,
  categoryId: string,
  fields: Record<string, unknown> = {},
): Promise<any> {
  return (await created(await counter.post('/api/equipment', { siteId, categoryId, ...fields }))).equipment;
}

export async function createWorkOrder(counter: TestClient, body: Record<string, unknown>): Promise<any> {
  return (await created(await counter.post('/api/work-orders', { kind: 'emergency', reportedText: '冰箱不冷', ...body }))).workOrder;
}

/** 直接把工單改成完工（完工流程是後續的票）；測試只需要「某時完工」的工單。 */
export async function completeWorkOrder(h: Harness, workOrderId: string, at: Date): Promise<void> {
  await h.admin`UPDATE work_orders SET status = 'completed', completed_at = ${at} WHERE id = ${workOrderId}`;
}

export type { TestProvider };
