import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import {
  completeWorkOrder,
  createCategory,
  createCustomer,
  createEquipment,
  createSite,
  createWorkOrder,
  setupProvider,
} from '../../../test/support/intake-fixtures';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();
const newId = () => crypto.randomUUID();
const startedAt = '2026-01-05T10:00:00+08:00';
const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);

// 規格「離線草稿與重送」：技師手機端為每筆新增帶客戶端產生的請求識別碼，網路中斷後重送同一識別碼不會多一筆。
async function seed() {
  const a = await setupProvider(h);
  const category = await createCategory(a.ownerClient, '冷藏櫃');
  const customer = await createCustomer(a.counter, '好食堂');
  const site = await createSite(a.counter, { name: '好食堂 清水店', address: '台中市清水區中山路 100 號', customerId: customer.id });
  const fridge = await createEquipment(a.counter, site.id, category, { aliases: ['大冰箱'] });
  const assistantAccount = await h.createAccount(a.provider, { name: '林師傅', roles: ['technician'] });
  const lead = await h.signIn(a.technicianAccount);
  const assistant = await h.signIn(assistantAccount);
  const workOrder = await createWorkOrder(a.counter, {
    siteId: site.id,
    leadTechnicianId: a.technicianAccount.id,
    assistantTechnicianIds: [assistantAccount.id],
  });
  const otherWorkOrder = await createWorkOrder(a.counter, { siteId: site.id, leadTechnicianId: a.technicianAccount.id });
  return { ...a, fridge, workOrder, otherWorkOrder, lead, assistant };
}

const visitsOf = (workOrderId: string) => h.admin`SELECT id FROM visits WHERE work_order_id = ${workOrderId}`;

describe('到場以請求識別碼冪等', () => {
  test('同一識別碼送兩次只產生一筆到場，第二次回 200 與原結果', async () => {
    const s = await seed();
    const clientRequestId = newId();

    const first = await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId });
    const again = await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId });

    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(await json(first));
    expect(await visitsOf(s.workOrder.id)).toHaveLength(1);
    expect(await h.admin`SELECT account_id FROM visit_technicians`).toHaveLength(1);
  });

  test('不帶識別碼每次都是新的到場（舊流程不變）', async () => {
    const s = await seed();
    await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt });
    await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt });
    expect(await visitsOf(s.workOrder.id)).toHaveLength(2);
  });

  test('識別碼不是 UUID 回 400', async () => {
    const s = await seed();
    const res = await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId: 'not-a-uuid' });
    expect(res.status).toBe(400);
  });

  test('回應遺失後工單才被結案，重送仍回原結果（不是 409 工單已結案）', async () => {
    const s = await seed();
    const clientRequestId = newId();
    const first = await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId });
    await completeWorkOrder(h, s.workOrder.id, h.clock.now());

    const again = await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId });

    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(await json(first));
    expect(await visitsOf(s.workOrder.id)).toHaveLength(1);
  });

  test('識別碼的範圍是記錄者：另一位技師用同一個識別碼是自己的另一筆到場', async () => {
    const s = await seed();
    const clientRequestId = newId();
    const mine = await json(await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId }));
    const theirs = await s.assistant.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId });

    expect(theirs.status).toBe(201);
    expect((await json(theirs)).visit.id).not.toBe(mine.visit.id);
    expect(await visitsOf(s.workOrder.id)).toHaveLength(2);
  });

  test('同一識別碼拿去對另一張工單是用錯，回 409 request_reused，不洩漏原紀錄', async () => {
    const s = await seed();
    const clientRequestId = newId();
    await s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId });

    const res = await s.lead.post(`/api/work-orders/${s.otherWorkOrder.id}/visits`, { startedAt, clientRequestId });

    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'request_reused' });
    expect(await visitsOf(s.otherWorkOrder.id)).toHaveLength(0);
  });

  test('同一識別碼並行送出兩次：只有一筆，兩個回應指向同一筆到場', async () => {
    const s = await seed();
    const clientRequestId = newId();

    const [a, b] = await Promise.all([
      s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId }),
      s.lead.post(`/api/work-orders/${s.workOrder.id}/visits`, { startedAt, clientRequestId }),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect((await json(a)).visit.id).toBe((await json(b)).visit.id);
    expect(await visitsOf(s.workOrder.id)).toHaveLength(1);
  });
});

async function startVisit(tech: TestClient, workOrderId: string): Promise<any> {
  return (await json(await tech.post(`/api/work-orders/${workOrderId}/visits`, { startedAt }))).visit;
}

describe('檢查與照片以請求識別碼、照片 ID 冪等', () => {
  test('檢查重送只產生一筆，照片以同一個 ID 重傳只存一份，回原結果', async () => {
    const s = await seed();
    const visit = await startVisit(s.lead, s.workOrder.id);
    const photoId = newId();
    const clientRequestId = newId();
    const body = { equipmentId: s.fridge.id, observation: '冷凝器積塵', photoFileIds: [photoId], clientRequestId };

    expect((await s.lead.upload('PUT', `/api/files/${photoId}`, PHOTO, 'image/jpeg')).status).toBe(201);
    const first = await s.lead.post(`/api/visits/${visit.id}/inspections`, body);
    // 回應遺失：照片與檢查都再送一次。
    expect((await s.lead.upload('PUT', `/api/files/${photoId}`, PHOTO, 'image/jpeg')).status).toBe(200);
    const again = await s.lead.post(`/api/visits/${visit.id}/inspections`, body);

    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    const original = await json(first);
    expect(await json(again)).toEqual(original);
    expect(original.inspection.photoFileIds).toEqual([photoId]);
    expect(await h.admin`SELECT id FROM visit_inspections`).toHaveLength(1);
    expect(await h.admin`SELECT file_id FROM visit_inspection_photos`).toHaveLength(1);
    expect(await h.admin`SELECT id FROM files`).toHaveLength(1);
  });

  test('檢查的識別碼拿去對另一個到場回 409 request_reused', async () => {
    const s = await seed();
    const visit = await startVisit(s.lead, s.workOrder.id);
    const otherVisit = await startVisit(s.lead, s.otherWorkOrder.id);
    const clientRequestId = newId();
    await s.lead.post(`/api/visits/${visit.id}/inspections`, { equipmentId: s.fridge.id, observation: '正常', clientRequestId });

    const res = await s.lead.post(`/api/visits/${otherVisit.id}/inspections`, { equipmentId: s.fridge.id, observation: '正常', clientRequestId });

    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'request_reused' });
    expect(await h.admin`SELECT id FROM visit_inspections`).toHaveLength(1);
  });

  test('檢查同一識別碼並行送出兩次：只有一筆', async () => {
    const s = await seed();
    const visit = await startVisit(s.lead, s.workOrder.id);
    const photoId = newId();
    await s.lead.upload('PUT', `/api/files/${photoId}`, PHOTO, 'image/jpeg');
    const body = { equipmentId: s.fridge.id, observation: '冷凝器積塵', photoFileIds: [photoId], clientRequestId: newId() };

    const [a, b] = await Promise.all([
      s.lead.post(`/api/visits/${visit.id}/inspections`, body),
      s.lead.post(`/api/visits/${visit.id}/inspections`, body),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect((await json(a)).inspection.id).toBe((await json(b)).inspection.id);
    expect(await h.admin`SELECT id FROM visit_inspections`).toHaveLength(1);
    expect(await h.admin`SELECT file_id FROM visit_inspection_photos`).toHaveLength(1);
  });
});

describe('用料與工時重送', () => {
  test('用料重送只產生一筆、回原結果；工時重記同一列仍是一筆', async () => {
    const s = await seed();
    const visit = await startVisit(s.lead, s.workOrder.id);
    const body = { equipmentId: s.fridge.id, name: '風扇馬達', quantity: 1, unit: '顆', clientRequestId: newId() };

    const first = await s.lead.post(`/api/visits/${visit.id}/parts`, body);
    const again = await s.lead.post(`/api/visits/${visit.id}/parts`, body);
    const labor = { equipmentId: s.fridge.id, accountId: s.technicianAccount.id, hours: 1.5 };
    expect((await s.lead.request('PUT', `/api/visits/${visit.id}/labor`, labor)).status).toBe(200);
    expect((await s.lead.request('PUT', `/api/visits/${visit.id}/labor`, labor)).status).toBe(200);

    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(await json(first));
    expect(await h.admin`SELECT id FROM visit_parts`).toHaveLength(1);
    expect(await h.admin`SELECT hours FROM visit_labor`).toEqual([{ hours: '1.5' }]);
  });
});
