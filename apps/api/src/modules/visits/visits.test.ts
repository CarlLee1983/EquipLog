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

async function jsonOf(res: Response): Promise<any> {
  return res.json();
}

// 規格「外勤到場」：好食堂清水店有兩台設備，沙鹿店另有一台；陳師傅（主責）、林師傅（協助）、周師傅（沒被指派）。
async function seed() {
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
  const otherSite = await createSite(a.counter, { name: '好食堂 沙鹿店', address: '台中市沙鹿區光華路 50 號', customerId: customer.id });
  const bigFridge = await createEquipment(a.counter, site.id, category, { aliases: ['大冰箱'] });
  const backFridge = await createEquipment(a.counter, site.id, category, { aliases: ['後面冰箱'] });
  const otherSiteFridge = await createEquipment(a.counter, otherSite.id, category, { aliases: ['沙鹿冰箱'] });
  const assistantAccount = await h.createAccount(a.provider, { name: '林師傅', roles: ['technician'] });
  const strangerAccount = await h.createAccount(a.provider, { name: '周師傅', roles: ['technician'] });
  const lead = await h.signIn(a.technicianAccount);
  const assistant = await h.signIn(assistantAccount);
  const stranger = await h.signIn(strangerAccount);
  const dispatched = (extra: Record<string, unknown> = {}) =>
    createWorkOrder(a.counter, {
      siteId: site.id,
      leadTechnicianId: a.technicianAccount.id,
      assistantTechnicianIds: [assistantAccount.id],
      equipmentIds: [bigFridge.id],
      ...extra,
    });
  return { ...a, category, customer, site, otherSite, bigFridge, backFridge, otherSiteFridge, assistantAccount, strangerAccount, lead, assistant, stranger, dispatched };
}

const startedAt = '2026-01-05T10:00:00+08:00';

async function startVisit(tech: TestClient, workOrderId: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await tech.post(`/api/work-orders/${workOrderId}/visits`, { startedAt, ...body });
  if (res.status !== 201) throw new Error(`測試建立到場失敗：${res.status} ${await res.text()}`);
  return (await jsonOf(res)).visit;
}

describe('技師今日指派', () => {
  test('只列指派給自己（主責或協助）的未結工單：無時段、今天與逾期的在內，完工與台北明天的不在內', async () => {
    const s = await seed();
    const noSchedule = await s.dispatched();
    const today = await s.dispatched({ scheduledStart: '2026-01-05T14:00:00+08:00', scheduledEnd: '2026-01-05T16:00:00+08:00' });
    const overdue = await s.dispatched({ scheduledStart: '2026-01-04T10:00:00+08:00', scheduledEnd: '2026-01-04T12:00:00+08:00' });
    // 台北時間 1/6 凌晨 00:30 在 UTC 仍是 1/5，用來擋住用 UTC 日期比較的錯誤。
    const tomorrow = await s.dispatched({ scheduledStart: '2026-01-06T00:30:00+08:00', scheduledEnd: '2026-01-06T02:00:00+08:00' });
    const done = await s.dispatched();
    await completeWorkOrder(h, done.id, h.clock.now());
    const othersOnly = await createWorkOrder(s.counter, { siteId: s.site.id, leadTechnicianId: s.strangerAccount.id });
    const unassigned = await createWorkOrder(s.counter, { siteId: s.site.id });

    const res = await s.lead.get('/api/technician/work-orders');

    expect(res.status).toBe(200);
    const { workOrders } = await jsonOf(res);
    expect(workOrders.map((w: any) => w.number)).toEqual([overdue.number, today.number, noSchedule.number]);
    for (const absent of [tomorrow, done, othersOnly, unassigned]) {
      expect(workOrders.map((w: any) => w.id)).not.toContain(absent.id);
    }

    const assistantList = (await jsonOf(await s.assistant.get('/api/technician/work-orders'))).workOrders;
    expect(assistantList.map((w: any) => w.number)).toEqual([overdue.number, today.number, noSchedule.number]);
    expect((await jsonOf(await s.stranger.get('/api/technician/work-orders'))).workOrders.map((w: any) => w.number)).toEqual([othersOnly.number]);
  });

  test('工單詳情帶據點地址與電話、報修人與現場聯絡人，以及據點上全部設備', async () => {
    const s = await seed();
    const wo = await s.dispatched({
      reporter: { contactId: s.site.contacts[0].id },
      siteContact: { name: '小李', phone: '0933-333-444', role: '早班' },
    });

    const res = await s.lead.get(`/api/technician/work-orders/${wo.id}`);

    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.workOrder).toMatchObject({
      id: wo.id,
      site: { name: '好食堂 清水店', address: '台中市清水區中山路 100 號', phone: '04-2622-1111' },
      reporter: { name: '王小姐', phone: '0912-111-222', role: '店長' },
      siteContact: { name: '小李', phone: '0933-333-444', role: '早班' },
    });
    expect(body.equipment.map((e: any) => e.id).sort()).toEqual([s.bigFridge.id, s.backFridge.id].sort());
    expect(body.visits).toEqual([]);
  });

  test('查不是指派給自己的工單一律回拒絕：詳情、到場列表、新增到場；櫃檯的工單 API 也不開放給技師', async () => {
    const s = await seed();
    const mine = await s.dispatched();
    const others = await createWorkOrder(s.counter, { siteId: s.site.id, leadTechnicianId: s.strangerAccount.id });

    for (const res of [
      await s.lead.get(`/api/technician/work-orders/${others.id}`),
      await s.lead.get(`/api/work-orders/${others.id}/visits`),
      await s.lead.post(`/api/work-orders/${others.id}/visits`, { startedAt }),
    ]) {
      expect(res.status).toBe(403);
      expect(await jsonOf(res)).toEqual({ error: 'not_assigned' });
    }
    for (const res of [await s.lead.get(`/api/work-orders/${mine.id}`), await s.lead.get('/api/work-orders')]) {
      expect(res.status).toBe(403);
      expect(await jsonOf(res)).toEqual({ error: 'forbidden' });
    }
    expect((await s.lead.get('/api/technician/work-orders/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await s.lead.get('/api/technician/work-orders/not-a-uuid')).status).toBe(404);
    expect((await s.counter.get('/api/technician/work-orders')).status).toBe(403);
    expect((await h.anonymous().get('/api/technician/work-orders')).status).toBe(401);
  });

  test('被改派走之後就不再看得到、也不能再記到場', async () => {
    const s = await seed();
    const wo = await s.dispatched();

    await s.counter.request('PUT', `/api/work-orders/${wo.id}/assignment`, { leadTechnicianId: s.strangerAccount.id });

    expect((await jsonOf(await s.lead.get('/api/technician/work-orders'))).workOrders).toEqual([]);
    expect((await s.lead.post(`/api/work-orders/${wo.id}/visits`, { startedAt })).status).toBe(403);
  });
});

describe('到場', () => {
  test('主責技師預設是記錄者；第一次到場把已派工轉為處理中', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    expect(wo.status).toBe('dispatched');

    const res = await s.lead.post(`/api/work-orders/${wo.id}/visits`, {
      startedAt,
      endedAt: '2026-01-05T11:30:00+08:00',
      assistantTechnicianIds: [s.assistantAccount.id],
    });

    expect(res.status).toBe(201);
    const { visit } = await jsonOf(res);
    expect(visit).toMatchObject({
      workOrderId: wo.id,
      startedAt: '2026-01-05T02:00:00.000Z',
      endedAt: '2026-01-05T03:30:00.000Z',
      technicians: [
        { accountId: s.technicianAccount.id, name: '陳師傅', role: 'lead' },
        { accountId: s.assistantAccount.id, name: '林師傅', role: 'assistant' },
      ],
      inspections: [],
      parts: [],
      labor: [],
    });
    expect((await jsonOf(await s.counter.get(`/api/work-orders/${wo.id}`))).workOrder.status).toBe('in_progress');
  });

  test('同一張工單可有多次到場，每次獨立記錄自己的檢查與用料', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    const first = await startVisit(s.lead, wo.id);
    const second = await startVisit(s.assistant, wo.id, { startedAt: '2026-01-07T10:00:00+08:00', leadTechnicianId: s.assistantAccount.id });
    expect(second.id).not.toBe(first.id);

    await s.lead.post(`/api/visits/${first.id}/inspections`, { equipmentId: s.bigFridge.id, observation: '壓縮機不啟動' });
    await s.lead.post(`/api/visits/${first.id}/parts`, { equipmentId: s.bigFridge.id, name: '啟動電容', quantity: 1 });
    await s.assistant.post(`/api/visits/${second.id}/inspections`, { equipmentId: s.bigFridge.id, observation: '換電容後運轉正常' });

    const { visits } = await jsonOf(await s.counter.get(`/api/work-orders/${wo.id}/visits`));
    expect(visits.map((v: any) => v.id)).toEqual([first.id, second.id]);
    expect(visits[0].inspections.map((i: any) => i.observation)).toEqual(['壓縮機不啟動']);
    expect(visits[0].parts.map((p: any) => p.name)).toEqual(['啟動電容']);
    expect(visits[1].inspections.map((i: any) => i.observation)).toEqual(['換電容後運轉正常']);
    expect(visits[1].parts).toEqual([]);
    expect(visits[1].technicians).toEqual([{ accountId: s.assistantAccount.id, name: '林師傅', role: 'lead' }]);
    expect((await jsonOf(await s.lead.get(`/api/visits/${second.id}`))).visit.id).toBe(second.id);
  });

  test('結束時間可事後補上；結束早於開始、主責或協助不是這張工單的技師都被擋下', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    const visit = await startVisit(s.lead, wo.id);
    expect(visit.endedAt).toBeNull();

    const patched = await s.lead.request('PATCH', `/api/visits/${visit.id}`, { endedAt: '2026-01-05T12:00:00+08:00' });
    expect((await jsonOf(patched)).visit.endedAt).toBe('2026-01-05T04:00:00.000Z');

    const tooEarly = await s.lead.request('PATCH', `/api/visits/${visit.id}`, { endedAt: '2026-01-05T09:00:00+08:00' });
    expect(tooEarly.status).toBe(400);
    expect(await jsonOf(tooEarly)).toEqual({ error: 'invalid_period' });
    const reversed = await s.lead.post(`/api/work-orders/${wo.id}/visits`, { startedAt, endedAt: '2026-01-05T09:00:00+08:00' });
    expect(reversed.status).toBe(400);
    const stranger = await s.lead.post(`/api/work-orders/${wo.id}/visits`, { startedAt, assistantTechnicianIds: [s.strangerAccount.id] });
    expect(stranger.status).toBe(400);
    expect(await jsonOf(stranger)).toEqual({ error: 'invalid_crew' });
  });

  test('工單已完工就不能再記到場或補檢查', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    const visit = await startVisit(s.lead, wo.id);
    await completeWorkOrder(h, wo.id, h.clock.now());

    const again = await s.lead.post(`/api/work-orders/${wo.id}/visits`, { startedAt });
    expect(again.status).toBe(409);
    expect(await jsonOf(again)).toEqual({ error: 'work_order_closed' });
    const late = await s.lead.post(`/api/visits/${visit.id}/inspections`, { equipmentId: s.bigFridge.id, observation: '補記' });
    expect(late.status).toBe(409);
  });
});

describe('檢查、用料、工時都關聯到設備', () => {
  test('檢查必須指定設備且設備要在工單據點；可附照片，照片要存在', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    const visit = await startVisit(s.lead, wo.id);
    const photoId = crypto.randomUUID();
    expect((await s.lead.upload('PUT', `/api/files/${photoId}`, new Uint8Array([1, 2, 3]), 'image/png')).status).toBe(201);

    const noEquipment = await s.lead.post(`/api/visits/${visit.id}/inspections`, { observation: '看了一下' });
    expect(noEquipment.status).toBe(400);
    const elsewhere = await s.lead.post(`/api/visits/${visit.id}/inspections`, { equipmentId: s.otherSiteFridge.id, observation: '別家店的' });
    expect(elsewhere.status).toBe(400);
    expect(await jsonOf(elsewhere)).toEqual({ error: 'equipment_not_at_site' });
    const noPhoto = await s.lead.post(`/api/visits/${visit.id}/inspections`, {
      equipmentId: s.backFridge.id,
      observation: '冷凝器積塵',
      photoFileIds: [crypto.randomUUID()],
    });
    expect(noPhoto.status).toBe(404);
    expect(await jsonOf(noPhoto)).toEqual({ error: 'photo_not_found' });

    const ok = await s.lead.post(`/api/visits/${visit.id}/inspections`, {
      equipmentId: s.backFridge.id,
      observation: '冷凝器積塵',
      photoFileIds: [photoId],
    });
    expect(ok.status).toBe(201);
    expect((await jsonOf(ok)).inspection).toMatchObject({ visitId: visit.id, equipmentId: s.backFridge.id, observation: '冷凝器積塵', photoFileIds: [photoId] });
  });

  test('用料指定設備、數量為正；工時以 0.5 小時為單位、記在這次到場的技師身上，重記即覆寫', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    const visit = await startVisit(s.lead, wo.id, { assistantTechnicianIds: [s.assistantAccount.id] });
    const part = (body: Record<string, unknown>) => s.lead.post(`/api/visits/${visit.id}/parts`, body);
    const labor = (body: Record<string, unknown>) => s.lead.request('PUT', `/api/visits/${visit.id}/labor`, body);

    const created = await part({ equipmentId: s.bigFridge.id, name: '冷媒 R404A', quantity: 1.5, unit: 'kg' });
    expect(created.status).toBe(201);
    expect((await jsonOf(created)).part).toMatchObject({ equipmentId: s.bigFridge.id, name: '冷媒 R404A', quantity: 1.5, unit: 'kg' });
    expect((await part({ equipmentId: s.bigFridge.id, name: '螺絲', quantity: 0 })).status).toBe(400);
    expect((await part({ name: '螺絲', quantity: 1 })).status).toBe(400);
    expect((await part({ equipmentId: s.otherSiteFridge.id, name: '螺絲', quantity: 1 })).status).toBe(400);

    expect((await jsonOf(await labor({ equipmentId: s.bigFridge.id, accountId: s.technicianAccount.id, hours: 1.5 }))).labor).toEqual({
      visitId: visit.id,
      equipmentId: s.bigFridge.id,
      accountId: s.technicianAccount.id,
      hours: 1.5,
    });
    await labor({ equipmentId: s.bigFridge.id, accountId: s.assistantAccount.id, hours: 1 });
    await labor({ equipmentId: s.backFridge.id, accountId: s.technicianAccount.id, hours: 0.5 });
    await labor({ equipmentId: s.bigFridge.id, accountId: s.technicianAccount.id, hours: 2 });
    for (const hours of [0.7, 0, -1, 25]) {
      expect((await labor({ equipmentId: s.bigFridge.id, accountId: s.technicianAccount.id, hours })).status).toBe(400);
    }
    const outsider = await labor({ equipmentId: s.bigFridge.id, accountId: s.strangerAccount.id, hours: 1 });
    expect(outsider.status).toBe(400);
    expect(await jsonOf(outsider)).toEqual({ error: 'labor_not_in_crew' });
    expect((await labor({ accountId: s.technicianAccount.id, hours: 1 })).status).toBe(400);

    const { visit: after } = await jsonOf(await s.counter.get(`/api/visits/${visit.id}`));
    const rows = after.labor.map((l: any) => [l.equipmentId, l.accountId, l.hours]);
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual([s.bigFridge.id, s.technicianAccount.id, 2]);
    expect(rows).toContainEqual([s.bigFridge.id, s.assistantAccount.id, 1]);
    expect(rows).toContainEqual([s.backFridge.id, s.technicianAccount.id, 0.5]);
  });

  test('同一台設備的用料可跨工單查詢，新的到場在前，不含其他設備的用料', async () => {
    const s = await seed();
    const first = await s.dispatched();
    const second = await s.dispatched({ reportedText: '又不冷了' });
    const v1 = await startVisit(s.lead, first.id);
    const v2 = await startVisit(s.lead, second.id, { startedAt: '2026-01-09T10:00:00+08:00' });
    await s.lead.post(`/api/visits/${v1.id}/parts`, { equipmentId: s.bigFridge.id, name: '啟動電容', quantity: 1 });
    await s.lead.post(`/api/visits/${v1.id}/parts`, { equipmentId: s.backFridge.id, name: '風扇馬達', quantity: 1 });
    await s.lead.post(`/api/visits/${v2.id}/parts`, { equipmentId: s.bigFridge.id, name: '溫控器', quantity: 2, unit: '個' });

    for (const client of [s.lead, s.counter]) {
      const res = await client.get(`/api/equipment/${s.bigFridge.id}/parts`);
      expect(res.status).toBe(200);
      const { parts } = await jsonOf(res);
      expect(parts.map((p: any) => [p.name, p.quantity, p.unit, p.workOrderNumber, p.usedAt])).toEqual([
        ['溫控器', 2, '個', second.number, '2026-01-09T02:00:00.000Z'],
        ['啟動電容', 1, null, first.number, '2026-01-05T02:00:00.000Z'],
      ]);
    }
  });
});

describe('設備履歷', () => {
  test('技師讀指派據點上設備的完整履歷，包括其他技師的處置；只含該設備的紀錄', async () => {
    const s = await seed();
    const old = await s.dispatched();
    const v = await startVisit(s.lead, old.id, { assistantTechnicianIds: [s.assistantAccount.id] });
    await s.lead.post(`/api/visits/${v.id}/inspections`, { equipmentId: s.bigFridge.id, observation: '壓縮機不啟動' });
    await s.lead.post(`/api/visits/${v.id}/inspections`, { equipmentId: s.backFridge.id, observation: '運轉正常' });
    await s.lead.post(`/api/visits/${v.id}/parts`, { equipmentId: s.bigFridge.id, name: '啟動電容', quantity: 1 });
    await s.lead.request('PUT', `/api/visits/${v.id}/labor`, { equipmentId: s.bigFridge.id, accountId: s.technicianAccount.id, hours: 1.5 });
    // 周師傅之後被派到同一個據點的另一張工單，就能讀這個據點的履歷。
    await s.dispatched({ leadTechnicianId: s.strangerAccount.id, assistantTechnicianIds: [] });

    const res = await s.stranger.get(`/api/equipment/${s.bigFridge.id}/history`);

    expect(res.status).toBe(200);
    const { history } = await jsonOf(res);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      visit: {
        id: v.id,
        technicians: [
          { name: '陳師傅', role: 'lead' },
          { name: '林師傅', role: 'assistant' },
        ],
      },
      workOrder: { id: old.id, number: old.number, status: 'in_progress', reportedText: '冰箱不冷' },
    });
    expect(history[0].inspections.map((i: any) => i.observation)).toEqual(['壓縮機不啟動']);
    expect(history[0].parts.map((p: any) => p.name)).toEqual(['啟動電容']);
    expect(history[0].labor.map((l: any) => l.hours)).toEqual([1.5]);
    expect((await jsonOf(await s.stranger.get(`/api/equipment/${s.backFridge.id}/history`))).history[0].inspections.map((i: any) => i.observation)).toEqual(['運轉正常']);
  });

  test('櫃檯、負責人可讀任何設備的履歷；沒被指派過該據點的技師被拒絕；別家維保商看不到', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    const v = await startVisit(s.lead, wo.id);
    await s.lead.post(`/api/visits/${v.id}/inspections`, { equipmentId: s.bigFridge.id, observation: '壓縮機不啟動' });

    expect((await s.counter.get(`/api/equipment/${s.bigFridge.id}/history`)).status).toBe(200);
    expect((await s.ownerClient.get(`/api/equipment/${s.bigFridge.id}/history`)).status).toBe(200);
    for (const path of ['history', 'parts']) {
      const denied = await s.stranger.get(`/api/equipment/${s.bigFridge.id}/${path}`);
      expect(denied.status).toBe(403);
      expect(await jsonOf(denied)).toEqual({ error: 'not_assigned' });
    }
    // 在沙鹿店有指派不代表能讀清水店。
    await createWorkOrder(s.counter, { siteId: s.otherSite.id, leadTechnicianId: s.strangerAccount.id });
    expect((await s.stranger.get(`/api/equipment/${s.bigFridge.id}/history`)).status).toBe(403);
    expect((await s.stranger.get(`/api/equipment/${s.otherSiteFridge.id}/history`)).status).toBe(200);

    const b = await setupProvider(h, 'B 冷凍');
    const res = await b.counter.get(`/api/equipment/${s.bigFridge.id}/history`);
    expect(res.status).toBe(404);
    expect(await jsonOf(res)).toEqual({ error: 'equipment_not_found' });
    expect((await b.counter.get(`/api/visits/${v.id}`)).status).toBe(404);
  });
});

describe('技師讀設備履歷的範圍是目前指派的未結工單', () => {
  test('工單完工、取消或改派給別人之後，原本被指派的技師讀不到該據點設備的履歷，也不能再新增設備；還有未結指派就讀得到', async () => {
    const s = await seed();
    const wo = await s.dispatched({ leadTechnicianId: s.strangerAccount.id, assistantTechnicianIds: [] });
    const history = () => s.stranger.get(`/api/equipment/${s.bigFridge.id}/history`);
    const addEquipment = () => s.stranger.post('/api/equipment', { siteId: s.site.id, categoryId: s.category });
    expect([(await history()).status, (await addEquipment()).status]).toEqual([200, 201]);

    const cancelled = await s.counter.post(`/api/work-orders/${wo.id}/cancel`, { reason: '客戶改期' });

    expect(cancelled.status).toBe(200);
    expect((await history()).status).toBe(403);
    expect(await jsonOf(await s.stranger.get(`/api/equipment/${s.bigFridge.id}/parts`))).toEqual({ error: 'not_assigned' });
    expect([(await addEquipment()).status, await jsonOf(await addEquipment())]).toEqual([403, { error: 'forbidden' }]);
    expect((await s.counter.get(`/api/equipment/${s.bigFridge.id}/history`)).status).toBe(200);

    const reassigned = await s.dispatched({ leadTechnicianId: s.strangerAccount.id, assistantTechnicianIds: [] });
    expect((await history()).status).toBe(200);
    const away = await s.counter.request('PUT', `/api/work-orders/${reassigned.id}/assignment`, { leadTechnicianId: s.technicianAccount.id, assistantTechnicianIds: [] });
    expect(away.status).toBe(200);
    expect((await history()).status).toBe(403);
  });
});

describe('技師新增設備', () => {
  test('技師可在指派的據點新增設備並附銘牌照片；不能新增到沒指派過的據點', async () => {
    const s = await seed();
    await s.dispatched();
    const nameplate = crypto.randomUUID();
    await s.lead.upload('PUT', `/api/files/${nameplate}`, new Uint8Array([9, 8, 7]), 'image/jpeg');

    const res = await s.lead.post('/api/equipment', {
      siteId: s.site.id,
      categoryId: s.category,
      brand: '東元',
      model: 'TX-100',
      location: '廚房左側',
      photoFileId: nameplate,
    });

    expect(res.status).toBe(201);
    expect((await jsonOf(res)).equipment).toMatchObject({ siteId: s.site.id, brand: '東元', model: 'TX-100', photoFileId: nameplate });
    const denied = await s.lead.post('/api/equipment', { siteId: s.otherSite.id, categoryId: s.category });
    expect(denied.status).toBe(403);
    expect(await jsonOf(denied)).toEqual({ error: 'forbidden' });
    expect((await s.stranger.post('/api/equipment', { siteId: s.site.id, categoryId: s.category })).status).toBe(403);
  });

  test('技師不能編輯設備、據點或客戶', async () => {
    const s = await seed();
    await s.dispatched();

    const attempts = [
      await s.lead.request('PATCH', `/api/equipment/${s.bigFridge.id}`, { location: '倉庫' }),
      await s.lead.request('PATCH', `/api/sites/${s.site.id}`, { name: '改名' }),
      await s.lead.request('PATCH', `/api/customers/${s.customer.id}`, { brandName: '改名' }),
      await s.lead.post('/api/sites', { name: '新據點', address: '某地' }),
    ];

    for (const res of attempts) expect(res.status).toBe(403);
    const equipment = (await jsonOf(await s.counter.get(`/api/equipment/${s.bigFridge.id}`))).equipment;
    expect(equipment.location).toBeNull();
  });

  test('新增的設備可立刻記檢查，也出現在工單詳情的設備清單', async () => {
    const s = await seed();
    const wo = await s.dispatched();
    const created = await jsonOf(await s.lead.post('/api/equipment', { siteId: s.site.id, categoryId: s.category, brand: '日立' }));
    const visit = await startVisit(s.lead, wo.id);

    const res = await s.lead.post(`/api/visits/${visit.id}/inspections`, { equipmentId: created.equipment.id, observation: '新設備，銘牌已拍' });

    expect(res.status).toBe(201);
    const detail = await jsonOf(await s.lead.get(`/api/technician/work-orders/${wo.id}`));
    expect(detail.equipment.map((e: any) => e.id)).toContain(created.equipment.id);
  });
});
