import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import {
  createCategory,
  createCustomer,
  createEquipment,
  createSite,
  createWorkOrder,
  created,
  setupProvider,
} from '../../../test/support/intake-fixtures';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();
const HOUR = 3_600_000;

// 好食堂有清水店、沙鹿店；另一家客戶「鮮食堂」有梧棲店。大冰箱在清水店。
async function seed() {
  const a = await setupProvider(h);
  const category = await createCategory(a.ownerClient, '冷藏櫃');
  const customer = await createCustomer(a.counter, '好食堂');
  const otherCustomer = (await created(await a.counter.post('/api/customers', { brandName: '鮮食堂', taxId: '87654321' }))).customer;
  const site = await createSite(a.counter, { name: '好食堂 清水店', address: '台中市清水區中山路 100 號', customerId: customer.id });
  const sameCustomerSite = await createSite(a.counter, { name: '好食堂 沙鹿店', address: '台中市沙鹿區光華路 50 號', customerId: customer.id });
  const otherCustomerSite = await createSite(a.counter, { name: '鮮食堂 梧棲店', address: '台中市梧棲區中棲路 8 號', customerId: otherCustomer.id });
  const pendingSite = await createSite(a.counter, { name: '待確認店', address: '台中市大甲區文武路 1 號' });
  const bigFridge = await createEquipment(a.counter, site.id, category, {
    brand: '冰王',
    model: 'X-1',
    serialNumber: 'SN-001',
    aliases: ['大冰箱'],
    location: '後場',
  });
  const lead = await h.signIn(a.technicianAccount);
  return { ...a, category, customer, otherCustomer, site, sameCustomerSite, otherCustomerSite, pendingSite, bigFridge, lead };
}

type World = Awaited<ReturnType<typeof seed>>;

const move = (client: TestClient, equipmentId: string, siteId: string) => client.post(`/api/equipment/${equipmentId}/move`, { siteId });
const merge = (client: TestClient, keepId: string, duplicateId: string) =>
  client.post(`/api/equipment/${keepId}/merge`, { duplicateId });

const operationLog = async (w: World, pattern: RegExp): Promise<any[]> =>
  (await json(await w.ownerClient.get('/api/operation-log'))).entries.filter((e: any) => pattern.test(e.action));

const coverageOf = async (client: TestClient, equipmentId: string, date: string): Promise<any> =>
  (await json(await client.get(`/api/contracts/coverage?equipmentId=${equipmentId}&date=${date}`))).coverage;

const TERMS = { startOn: '2026-01-01', endOn: '2026-12-31', coversLabor: true, coversParts: false, coversVisitFee: true };

const createContract = async (w: World, equipmentIds: string[], overrides: Record<string, unknown> = {}): Promise<any> =>
  (await created(await w.ownerClient.post('/api/contracts', { customerId: w.customer.id, equipmentIds, ...TERMS, ...overrides }))).contract;

/** 技師到場並對設備留一筆檢查，回到場。 */
async function visitWith(w: World, workOrderId: string, equipmentId: string, observation: string): Promise<any> {
  const visit = (await created(await w.lead.post(`/api/work-orders/${workOrderId}/visits`, { startedAt: '2026-01-05T10:00:00+08:00' }))).visit;
  await created(await w.lead.post(`/api/visits/${visit.id}/inspections`, { equipmentId, observation }));
  return visit;
}

describe('設備搬店', () => {
  test('搬到另一個據點：設備改掛新據點、店內位置清空、別名保留，位置歷程多一段期間', async () => {
    const w = await seed();
    h.clock.advance(HOUR);

    const res = await move(w.counter, w.bigFridge.id, w.sameCustomerSite.id);

    expect(res.status).toBe(200);
    expect((await json(res)).equipment).toMatchObject({
      id: w.bigFridge.id,
      siteId: w.sameCustomerSite.id,
      location: null,
      aliases: ['大冰箱'],
      brand: '冰王',
      serialNumber: 'SN-001',
    });
    expect((await json(await w.counter.get(`/api/equipment?siteId=${w.site.id}`))).equipment).toEqual([]);
    expect((await json(await w.counter.get(`/api/equipment?siteId=${w.sameCustomerSite.id}`))).equipment.map((e: any) => e.id)).toEqual([w.bigFridge.id]);

    const { locations } = await json(await w.counter.get(`/api/equipment/${w.bigFridge.id}/locations`));
    expect(locations).toEqual([
      { siteId: w.site.id, siteName: '好食堂 清水店', siteAddress: '台中市清水區中山路 100 號', startedAt: '2026-01-05T01:00:00.000Z', endedAt: '2026-01-05T02:00:00.000Z' },
      { siteId: w.sameCustomerSite.id, siteName: '好食堂 沙鹿店', siteAddress: '台中市沙鹿區光華路 50 號', startedAt: '2026-01-05T02:00:00.000Z', endedAt: null },
    ]);
  });

  test('搬店寫進操作紀錄（前後的據點與店內位置）；搬回原據點又多一段期間', async () => {
    const w = await seed();
    await move(w.counter, w.bigFridge.id, w.sameCustomerSite.id);
    h.clock.advance(HOUR);
    await move(w.counter, w.bigFridge.id, w.site.id);

    const log = await operationLog(w, /^equipment\.moved$/);

    expect(log.map((e: any) => [e.before, e.after])).toEqual([
      [{ siteId: w.sameCustomerSite.id, location: null }, { siteId: w.site.id, location: null }],
      [{ siteId: w.site.id, location: '後場' }, { siteId: w.sameCustomerSite.id, location: null }],
    ]);
    expect(log[0]).toMatchObject({ targetType: 'equipment', targetId: w.bigFridge.id });
    const { locations } = await json(await w.counter.get(`/api/equipment/${w.bigFridge.id}/locations`));
    expect(locations.map((l: any) => [l.siteId, l.endedAt === null])).toEqual([
      [w.site.id, false],
      [w.sameCustomerSite.id, false],
      [w.site.id, true],
    ]);
  });

  test('搬店後舊工單仍顯示當時的據點名稱與地址，設備履歷包含搬店前後的所有工單與到場紀錄', async () => {
    const w = await seed();
    const before = await createWorkOrder(w.counter, { siteId: w.site.id, equipmentIds: [w.bigFridge.id], leadTechnicianId: w.technicianAccount.id });
    await visitWith(w, before.id, w.bigFridge.id, '壓縮機不啟動');
    await move(w.counter, w.bigFridge.id, w.sameCustomerSite.id);
    const after = await createWorkOrder(w.counter, { siteId: w.sameCustomerSite.id, equipmentIds: [w.bigFridge.id], leadTechnicianId: w.technicianAccount.id });
    await visitWith(w, after.id, w.bigFridge.id, '搬店後結霜');

    const old = (await json(await w.counter.get(`/api/work-orders/${before.id}`))).workOrder;
    expect(old.site).toMatchObject({ name: '好食堂 清水店', address: '台中市清水區中山路 100 號' });
    expect(old.siteId).toBe(w.site.id);

    const orders = (await json(await w.counter.get(`/api/work-orders?equipmentId=${w.bigFridge.id}`))).workOrders;
    expect(orders.map((o: any) => o.number).sort()).toEqual([before.number, after.number].sort());

    const history = (await json(await w.counter.get(`/api/equipment/${w.bigFridge.id}/history`))).history;
    expect(history.map((entry: any) => entry.inspections.map((i: any) => i.observation)).flat().sort()).toEqual(['壓縮機不啟動', '搬店後結霜']);
  });

  test('搬店後接單搜尋：舊據點底下不再有這台設備，別名在新據點找得到', async () => {
    const w = await seed();
    await move(w.counter, w.bigFridge.id, w.sameCustomerSite.id);

    const byAlias = (await json(await w.counter.get(`/api/search?q=${encodeURIComponent('大冰箱')}`))).sites;
    expect(byAlias.map((s: any) => [s.name, s.equipment.map((e: any) => e.id)])).toEqual([['好食堂 沙鹿店', [w.bigFridge.id]]]);

    const oldSite = (await json(await w.counter.get(`/api/search?q=${encodeURIComponent('清水店')}`))).sites;
    expect(oldSite.map((s: any) => [s.name, s.equipment])).toEqual([['好食堂 清水店', []]]);
  });

  test('搬到其他客戶的據點：搬移當天（台北日期）起不再涵蓋，前一天仍涵蓋；搬到同客戶或待確認據點的規則同合約約定', async () => {
    const w = await seed();
    const contract = await createContract(w, [w.bigFridge.id]);

    await move(w.counter, w.bigFridge.id, w.sameCustomerSite.id);
    expect((await coverageOf(w.ownerClient, w.bigFridge.id, '2026-12-31')).contractId).toBe(contract.id);

    await move(w.counter, w.bigFridge.id, w.otherCustomerSite.id);
    expect((await coverageOf(w.ownerClient, w.bigFridge.id, '2026-01-04')).contractId).toBe(contract.id);
    expect(await coverageOf(w.ownerClient, w.bigFridge.id, '2026-01-05')).toBeNull();
    expect((await operationLog(w, /^contract\.coverage_ended$/)).map((e: any) => e.targetId)).toEqual([contract.id]);
  });

  test('搬到客戶待確認的據點同樣結束涵蓋', async () => {
    const w = await seed();
    const contract = await createContract(w, [w.bigFridge.id]);

    await move(w.counter, w.bigFridge.id, w.pendingSite.id);

    expect((await coverageOf(w.ownerClient, w.bigFridge.id, '2026-01-04')).contractId).toBe(contract.id);
    expect(await coverageOf(w.ownerClient, w.bigFridge.id, '2026-01-05')).toBeNull();
  });

  test('錯誤：同一據點 409、據點或設備不存在 404、別家維保商的據點與設備 404、格式錯誤 400；失敗不留紀錄', async () => {
    const w = await seed();
    const b = await h.createProvider('B 冷凍');
    const bCounter = await h.signIn(await h.createAccount(b.provider, { roles: ['counter'] }));
    const bSite = await createSite(bCounter, { name: 'B 店', address: 'B 路 1 號' });
    const missing = '00000000-0000-4000-8000-000000000000';

    const same = await move(w.counter, w.bigFridge.id, w.site.id);
    expect([same.status, await json(same)]).toEqual([409, { error: 'same_site' }]);
    const noSite = await move(w.counter, w.bigFridge.id, missing);
    expect([noSite.status, await json(noSite)]).toEqual([404, { error: 'site_not_found' }]);
    const otherProviderSite = await move(w.counter, w.bigFridge.id, bSite.id);
    expect([otherProviderSite.status, await json(otherProviderSite)]).toEqual([404, { error: 'site_not_found' }]);
    const noEquipment = await move(w.counter, missing, w.sameCustomerSite.id);
    expect([noEquipment.status, await json(noEquipment)]).toEqual([404, { error: 'equipment_not_found' }]);
    const foreign = await move(bCounter, w.bigFridge.id, bSite.id);
    expect([foreign.status, await json(foreign)]).toEqual([404, { error: 'equipment_not_found' }]);
    expect((await w.counter.post(`/api/equipment/${w.bigFridge.id}/move`, { siteId: 'abc' })).status).toBe(400);
    expect((await w.counter.post(`/api/equipment/${w.bigFridge.id}/move`, {})).status).toBe(400);

    expect(await operationLog(w, /^equipment\.moved$/)).toEqual([]);
    expect((await json(await w.counter.get(`/api/equipment/${w.bigFridge.id}`))).equipment).toMatchObject({ siteId: w.site.id, location: '後場' });
  });

  test('只有櫃檯（含負責人）能搬店：技師、對帳人員 403，沒登入 401', async () => {
    const w = await seed();
    const reconciler = await h.signIn(await h.createAccount(w.provider, { roles: ['reconciler'] }));

    expect((await move(w.lead, w.bigFridge.id, w.sameCustomerSite.id)).status).toBe(403);
    expect((await move(reconciler, w.bigFridge.id, w.sameCustomerSite.id)).status).toBe(403);
    expect((await h.anonymous().post(`/api/equipment/${w.bigFridge.id}/move`, { siteId: w.sameCustomerSite.id })).status).toBe(401);
    expect((await move(w.ownerClient, w.bigFridge.id, w.sameCustomerSite.id)).status).toBe(200);
  });

  test('新建立的設備一開始就有一段位置歷程（從建立時間起）', async () => {
    const w = await seed();

    const { locations } = await json(await w.counter.get(`/api/equipment/${w.bigFridge.id}/locations`));

    expect(locations).toEqual([
      { siteId: w.site.id, siteName: '好食堂 清水店', siteAddress: '台中市清水區中山路 100 號', startedAt: '2026-01-05T01:00:00.000Z', endedAt: null },
    ]);
    expect((await w.counter.get('/api/equipment/00000000-0000-4000-8000-000000000000/locations')).status).toBe(404);
  });
});

describe('設備合併', () => {
  // 保留 keep（大冰箱，清水店）；duplicate 是同一台的重複建檔（舊冰箱，沙鹿店）。
  async function seedPair() {
    const w = await seed();
    const duplicate = await createEquipment(w.counter, w.sameCustomerSite.id, w.category, { brand: '冰王', model: 'X-1', aliases: ['舊冰箱'] });
    return { ...w, keep: w.bigFridge, duplicate };
  }

  test('被合併設備的工單歷程出現在保留設備上（兩台同在一張工單的只算一次），被合併設備消失、搜尋不到', async () => {
    const w = await seedPair();
    const onlyKeep = await createWorkOrder(w.counter, { siteId: w.site.id, equipmentIds: [w.keep.id] });
    const onlyDuplicate = await createWorkOrder(w.counter, { siteId: w.sameCustomerSite.id, equipmentIds: [w.duplicate.id], leadTechnicianId: w.technicianAccount.id });
    const bothAtSameSite = await createWorkOrder(w.counter, { siteId: w.sameCustomerSite.id, equipmentIds: [w.duplicate.id] });
    await visitWith(w, onlyDuplicate.id, w.duplicate.id, '舊冰箱結霜');

    const res = await merge(w.counter, w.keep.id, w.duplicate.id);

    expect(res.status).toBe(200);
    expect((await json(res)).equipment).toMatchObject({ id: w.keep.id, siteId: w.site.id });
    const orders = (await json(await w.counter.get(`/api/work-orders?equipmentId=${w.keep.id}`))).workOrders;
    expect(orders.map((o: any) => o.number).sort()).toEqual([onlyKeep.number, onlyDuplicate.number, bothAtSameSite.number].sort());
    expect((await json(await w.counter.get(`/api/work-orders/${onlyDuplicate.id}`))).workOrder.equipmentIds).toEqual([w.keep.id]);
    const history = (await json(await w.counter.get(`/api/equipment/${w.keep.id}/history`))).history;
    expect(history.flatMap((entry: any) => entry.inspections.map((i: any) => [i.observation, i.equipmentId]))).toEqual([['舊冰箱結霜', w.keep.id]]);

    expect((await w.counter.get(`/api/equipment/${w.duplicate.id}`)).status).toBe(404);
    expect((await json(await w.counter.get('/api/equipment'))).equipment.map((e: any) => e.id)).toEqual([w.keep.id]);
    const search = (await json(await w.counter.get(`/api/search?q=${encodeURIComponent('舊冰箱')}`))).sites;
    expect(search.flatMap((s: any) => s.equipment.map((e: any) => e.id))).not.toContain(w.duplicate.id);
    expect((await json(await w.counter.get(`/api/work-orders?equipmentId=${w.duplicate.id}`))).workOrders).toEqual([]);
  });

  test('同一張工單兩台設備都掛著時合併不產生重複關聯', async () => {
    const w = await seedPair();
    const order = await createWorkOrder(w.counter, { siteId: w.site.id, equipmentIds: [w.keep.id] });
    await h.admin`INSERT INTO work_order_equipment (provider_id, work_order_id, equipment_id) VALUES (${w.provider.id}, ${order.id}, ${w.duplicate.id})`;

    expect((await merge(w.counter, w.keep.id, w.duplicate.id)).status).toBe(200);

    expect((await json(await w.counter.get(`/api/work-orders/${order.id}`))).workOrder.equipmentIds).toEqual([w.keep.id]);
  });

  test('用料與工時一併移過來；同一次到場同一位技師兩台都記過工時時相加', async () => {
    const w = await seedPair();
    const order = await createWorkOrder(w.counter, { siteId: w.site.id, equipmentIds: [w.keep.id], leadTechnicianId: w.technicianAccount.id });
    const visit = (await created(await w.lead.post(`/api/work-orders/${order.id}/visits`, { startedAt: '2026-01-05T10:00:00+08:00' }))).visit;
    const labor = (equipmentId: string, hours: number) =>
      w.lead.request('PUT', `/api/visits/${visit.id}/labor`, { equipmentId, accountId: w.technicianAccount.id, hours });
    await h.admin`UPDATE equipment SET site_id = ${w.site.id} WHERE id = ${w.duplicate.id}`;
    await created(await w.lead.post(`/api/visits/${visit.id}/parts`, { equipmentId: w.duplicate.id, name: '啟動電容', quantity: 2, unit: '個' }));
    expect((await labor(w.keep.id, 1.5)).status).toBe(200);
    expect((await labor(w.duplicate.id, 2)).status).toBe(200);

    expect((await merge(w.counter, w.keep.id, w.duplicate.id)).status).toBe(200);

    const rows = await h.admin`SELECT equipment_id, hours::float8 AS hours FROM visit_labor ORDER BY equipment_id`;
    expect(rows.map((r: any) => [r.equipment_id, r.hours])).toEqual([[w.keep.id, 3.5]]);
    const parts = (await json(await w.counter.get(`/api/equipment/${w.keep.id}/parts`))).parts;
    expect(parts.map((p: any) => [p.name, p.quantity, p.equipmentId])).toEqual([['啟動電容', 2, w.keep.id]]);
  });

  test('合約成員與保養排程移到保留的設備；同一份合約兩台都在時只留保留的那台', async () => {
    const w = await seedPair();
    const onlyDuplicate = await createContract(w, [w.duplicate.id]);
    const both = await createContract(w, [w.keep.id], { startOn: '2025-01-01', endOn: '2025-12-31' });
    await h.admin`INSERT INTO contract_equipment (provider_id, contract_id, equipment_id, coverage)
      VALUES (${w.provider.id}, ${both.id}, ${w.duplicate.id}, daterange('2025-01-01', '2026-01-01', '[)'))`;
    const template = (await created(await w.ownerClient.post('/api/maintenance/templates', { name: '季保養', items: [{ name: '清潔', type: 'check', required: true }] }))).template;
    const schedule = (
      await created(
        await w.ownerClient.post('/api/maintenance/schedules', {
          contractId: onlyDuplicate.id,
          templateId: template.id,
          equipmentIds: [w.duplicate.id],
          intervalMonths: 3,
          startOn: '2026-01-01',
          endOn: '2026-12-31',
        }),
      )
    ).schedule;

    expect((await merge(w.counter, w.keep.id, w.duplicate.id)).status).toBe(200);

    expect((await coverageOf(w.ownerClient, w.keep.id, '2026-06-01')).contractId).toBe(onlyDuplicate.id);
    expect((await json(await w.ownerClient.get(`/api/contracts/${both.id}`))).contract.equipment.map((m: any) => m.equipmentId)).toEqual([w.keep.id]);
    expect((await json(await w.ownerClient.get(`/api/maintenance/schedules/${schedule.id}`))).schedule.equipmentIds).toEqual([w.keep.id]);
  });

  test('保留設備因此與別份合約的涵蓋期間重疊：409 merge_coverage_conflict，兩台設備與關聯都原封不動', async () => {
    const w = await seedPair();
    await createContract(w, [w.keep.id]);
    await createContract(w, [w.duplicate.id]);
    const order = await createWorkOrder(w.counter, { siteId: w.sameCustomerSite.id, equipmentIds: [w.duplicate.id] });

    const res = await merge(w.counter, w.keep.id, w.duplicate.id);

    expect([res.status, await json(res)]).toEqual([409, { error: 'merge_coverage_conflict' }]);
    expect((await w.counter.get(`/api/equipment/${w.duplicate.id}`)).status).toBe(200);
    expect((await json(await w.counter.get(`/api/work-orders/${order.id}`))).workOrder.equipmentIds).toEqual([w.duplicate.id]);
    expect(await operationLog(w, /^equipment\.merged$/)).toEqual([]);
  });

  test('相加後的工時超過單列上限：409 merge_labor_overflow，不合併', async () => {
    const w = await seedPair();
    const order = await createWorkOrder(w.counter, { siteId: w.site.id, leadTechnicianId: w.technicianAccount.id });
    const visit = (await created(await w.lead.post(`/api/work-orders/${order.id}/visits`, { startedAt: '2026-01-05T10:00:00+08:00' }))).visit;
    await h.admin`UPDATE equipment SET site_id = ${w.site.id} WHERE id = ${w.duplicate.id}`;
    for (const [equipmentId, hours] of [[w.keep.id, 20], [w.duplicate.id, 10]] as const) {
      expect((await w.lead.request('PUT', `/api/visits/${visit.id}/labor`, { equipmentId, accountId: w.technicianAccount.id, hours })).status).toBe(200);
    }

    const res = await merge(w.counter, w.keep.id, w.duplicate.id);

    expect([res.status, await json(res)]).toEqual([409, { error: 'merge_labor_overflow' }]);
    const rows = await h.admin`SELECT equipment_id, hours::float8 AS hours FROM visit_labor ORDER BY hours`;
    expect(rows.map((r: any) => [r.equipment_id, r.hours])).toEqual([[w.duplicate.id, 10], [w.keep.id, 20]]);
  });

  test('合併寫進操作紀錄：誰合併、保留與被合併設備的內容、移了多少筆關聯', async () => {
    const w = await seedPair();
    await createWorkOrder(w.counter, { siteId: w.sameCustomerSite.id, equipmentIds: [w.duplicate.id] });

    await merge(w.counter, w.keep.id, w.duplicate.id);

    const [entry, ...rest] = await operationLog(w, /^equipment\.merged$/);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      actorAccountId: w.counterAccount.id,
      targetType: 'equipment',
      targetId: w.keep.id,
      before: {
        merged: { id: w.duplicate.id, siteId: w.sameCustomerSite.id, aliases: ['舊冰箱'], brand: '冰王', model: 'X-1' },
        keep: { siteId: w.site.id, aliases: ['大冰箱'], location: '後場', serialNumber: 'SN-001' },
      },
      after: { mergedInto: w.keep.id, moved: { workOrders: 1, inspections: 0, parts: 0, labor: 0, contracts: 0, schedules: 0 } },
    });
  });

  test('錯誤：自己合併自己 409、設備不存在或別家維保商的 404、格式錯誤 400；技師、對帳人員 403，沒登入 401', async () => {
    const w = await seedPair();
    const b = await h.createProvider('B 冷凍');
    const bCounter = await h.signIn(await h.createAccount(b.provider, { roles: ['counter'] }));
    const reconciler = await h.signIn(await h.createAccount(w.provider, { roles: ['reconciler'] }));
    const missing = '00000000-0000-4000-8000-000000000000';

    const self = await merge(w.counter, w.keep.id, w.keep.id);
    expect([self.status, await json(self)]).toEqual([409, { error: 'same_equipment' }]);
    const noDuplicate = await merge(w.counter, w.keep.id, missing);
    expect([noDuplicate.status, await json(noDuplicate)]).toEqual([404, { error: 'equipment_not_found' }]);
    const noKeep = await merge(w.counter, missing, w.duplicate.id);
    expect([noKeep.status, await json(noKeep)]).toEqual([404, { error: 'equipment_not_found' }]);
    expect((await merge(bCounter, w.keep.id, w.duplicate.id)).status).toBe(404);
    expect((await w.counter.post(`/api/equipment/${w.keep.id}/merge`, { duplicateId: 'abc' })).status).toBe(400);
    expect((await w.counter.post(`/api/equipment/${w.keep.id}/merge`, {})).status).toBe(400);
    expect((await merge(w.lead, w.keep.id, w.duplicate.id)).status).toBe(403);
    expect((await merge(reconciler, w.keep.id, w.duplicate.id)).status).toBe(403);
    expect((await h.anonymous().post(`/api/equipment/${w.keep.id}/merge`, { duplicateId: w.duplicate.id })).status).toBe(401);

    expect((await json(await w.counter.get('/api/equipment'))).equipment).toHaveLength(2);
  });

  test('兩邊同時互相合併：一個成功、另一個 404，不死結，最後剩一台', async () => {
    const w = await seedPair();
    await createWorkOrder(w.counter, { siteId: w.sameCustomerSite.id, equipmentIds: [w.duplicate.id] });

    const statuses = (await Promise.all([merge(w.counter, w.keep.id, w.duplicate.id), merge(w.counter, w.duplicate.id, w.keep.id)])).map((r) => r.status);

    expect(statuses.sort()).toEqual([200, 404]);
    expect(await h.admin`SELECT id FROM equipment`).toHaveLength(1);
    const [link] = await h.admin`SELECT equipment_id FROM work_order_equipment`;
    const [remaining] = await h.admin`SELECT id FROM equipment`;
    expect(link.equipment_id).toBe(remaining.id);
  });
});

describe('引用設備的資料表', () => {
  // 合併要把這些表的設備參照改指向保留的設備；新表引用設備時，這個清單與 mergeEquipment 都要補上。
  test('有外鍵指向 equipment 的資料表，都是搬店與合併已處理的', async () => {
    const rows = await h.admin`
      SELECT DISTINCT cl.relname FROM pg_constraint c JOIN pg_class cl ON cl.oid = c.conrelid
      WHERE c.contype = 'f' AND c.confrelid = 'equipment'::regclass ORDER BY cl.relname`;

    expect(rows.map((r: { relname: string }) => r.relname)).toEqual([
      'contract_equipment',
      'equipment_locations',
      'maintenance_schedule_equipment',
      'maintenance_tasks',
      'visit_inspections',
      'visit_labor',
      'visit_parts',
      'work_order_equipment',
    ]);
  });
});
