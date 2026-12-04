import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness } from '../../../test/support/harness';
import { ASSIGNMENT_ROLES, WORK_ORDER_KINDS, WORK_ORDER_STATUSES } from './status';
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
  return { ...a, category, customer, site, otherSite, bigFridge, backFridge, otherSiteFridge, assistantAccount };
}

describe('migration 與常數', () => {
  test.each([
    ['work_orders', 'kind', WORK_ORDER_KINDS],
    ['work_orders', 'status', WORK_ORDER_STATUSES],
    ['work_order_assignments', 'role', ASSIGNMENT_ROLES],
  ])('%s.%s 的 CHECK 與 status.ts 的常數是同一組值', async (table, column, constants) => {
    const [row] = await h.admin`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = ${table}::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE ${`%(${column} = ANY%`}`;
    const allowed = [...(row.def as string).matchAll(/'(\w+)'::text/g)].map((m) => m[1]);
    expect(allowed.sort()).toEqual([...constants].sort());
  });
});

describe('建立工單', () => {
  test('保存據點、客戶、報修人、現場聯絡人快照，記錄報修原話、影響範圍、來電時間與約定時段，並指派主責與協助技師', async () => {
    const s = await seed();
    const contactId = s.site.contacts[0].id;

    const res = await s.counter.post('/api/work-orders', {
      kind: 'emergency',
      siteId: s.site.id,
      equipmentIds: [s.bigFridge.id, s.backFridge.id],
      reportedText: '兩台冰箱都不冷了，裡面 12 度',
      reporter: { contactId },
      siteContact: { name: '小李', phone: '0933-333-444', role: '早班' },
      impact: '午餐備料受影響',
      scheduledStart: '2026-01-05T14:00:00+08:00',
      scheduledEnd: '2026-01-05T16:00:00+08:00',
      leadTechnicianId: s.technicianAccount.id,
      assistantTechnicianIds: [s.assistantAccount.id],
    });

    expect(res.status).toBe(201);
    const { workOrder } = await jsonOf(res);
    expect(workOrder).toMatchObject({
      number: 1,
      kind: 'emergency',
      status: 'dispatched',
      siteId: s.site.id,
      site: { name: '好食堂 清水店', address: '台中市清水區中山路 100 號', phone: '04-2622-1111' },
      customer: { id: s.customer.id, brandName: '好食堂', taxId: '12345678', invoiceTitle: null },
      reportedText: '兩台冰箱都不冷了，裡面 12 度',
      reporter: { name: '王小姐', phone: '0912-111-222', role: '店長' },
      siteContact: { name: '小李', phone: '0933-333-444', role: '早班' },
      impact: '午餐備料受影響',
      calledAt: '2026-01-05T01:00:00.000Z',
      scheduledStart: '2026-01-05T06:00:00.000Z',
      scheduledEnd: '2026-01-05T08:00:00.000Z',
      completedAt: null,
      leadTechnicianId: s.technicianAccount.id,
      assistantTechnicianIds: [s.assistantAccount.id],
      calls: [],
    });
    expect([...workOrder.equipmentIds].sort()).toEqual([s.bigFridge.id, s.backFridge.id].sort());
    expect((await jsonOf(await s.counter.get(`/api/work-orders/${workOrder.id}`))).workOrder).toEqual(workOrder);
  });

  test('可建立設備為零台的工單（認不出設備先接單）；沒指派技師就是待派工', async () => {
    const s = await seed();

    const res = await s.counter.post('/api/work-orders', { kind: 'other', siteId: s.site.id, reportedText: '店長說有台機器怪怪的，不確定是哪台' });

    expect(res.status).toBe(201);
    const { workOrder } = await jsonOf(res);
    expect(workOrder).toMatchObject({ kind: 'other', status: 'pending_dispatch', equipmentIds: [], reporter: null, siteContact: null, leadTechnicianId: null });
  });

  test('客戶待確認的據點照常建立工單，工單的客戶快照為 null', async () => {
    const s = await seed();
    const pending = await createSite(s.counter, { name: '新據點', address: '台中市某路 1 號' });

    const workOrder = await createWorkOrder(s.counter, { siteId: pending.id });

    expect(workOrder.customer).toBeNull();
    expect(workOrder.site.name).toBe('新據點');
  });

  test('工單快照在據點改客戶、改地址、改名，客戶改名與聯絡人異動之後都不變', async () => {
    const s = await seed();
    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id, reporter: { contactId: s.site.contacts[0].id } });
    const newCustomer = await createCustomer(s.counter, '新東家');

    await s.counter.request('PATCH', `/api/sites/${s.site.id}`, { name: '清水新店', address: '台中市清水區新路 9 號', customerId: newCustomer.id });
    await s.counter.request('PATCH', `/api/customers/${s.customer.id}`, { brandName: '好食堂（改名）' });
    await s.counter.request('PATCH', `/api/sites/${s.site.id}/contacts/${s.site.contacts[0].id}`, { name: '王店長', phone: '0900-000-000' });

    const { workOrder: after } = await jsonOf(await s.counter.get(`/api/work-orders/${workOrder.id}`));
    expect(after.site).toEqual({ name: '好食堂 清水店', address: '台中市清水區中山路 100 號', phone: '04-2622-1111' });
    expect(after.customer).toEqual({ id: s.customer.id, brandName: '好食堂', taxId: '12345678', invoiceTitle: null });
    expect(after.reporter).toEqual({ name: '王小姐', phone: '0912-111-222', role: '店長' });
    // 對照：據點本身確實已經變了。
    const { site } = await jsonOf(await s.counter.get(`/api/sites/${s.site.id}`));
    expect(site).toMatchObject({ name: '清水新店', customerId: newCustomer.id });
  });

  test('報修人也可以從客戶的聯絡人挑選', async () => {
    const s = await seed();
    const { contact } = await jsonOf(
      await s.counter.post(`/api/customers/${s.customer.id}/contacts`, { name: '總公司採購', phone: '02-2345-6789', role: '採購' }),
    );
    const contactId = contact.id;

    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id, reporter: { contactId } });

    expect(workOrder.reporter).toEqual({ name: '總公司採購', phone: '02-2345-6789', role: '採購' });
  });

  test('來電時間省略時取注入的時鐘', async () => {
    const s = await seed();
    h.clock.set(new Date('2026-02-03T10:30:00+08:00'));
    const counter = await h.signIn(s.counterAccount);

    const workOrder = await createWorkOrder(counter, { siteId: s.site.id });

    expect(workOrder.calledAt).toBe('2026-02-03T02:30:00.000Z');
    expect(workOrder.createdAt).toBe('2026-02-03T02:30:00.000Z');
  });

  test('工單編號依建立順序遞增', async () => {
    const s = await seed();

    const first = await createWorkOrder(s.counter, { siteId: s.site.id });
    const second = await createWorkOrder(s.counter, { siteId: s.site.id });

    expect([first.number, second.number]).toEqual([1, 2]);
  });
});

describe('建立工單：檢查輸入', () => {
  test('設備必須屬於工單的據點：別的據點的設備回 400 equipment_not_at_site，且不產生工單', async () => {
    const s = await seed();

    const res = await s.counter.post('/api/work-orders', {
      kind: 'emergency',
      siteId: s.site.id,
      equipmentIds: [s.bigFridge.id, s.otherSiteFridge.id],
      reportedText: '冰箱不冷',
    });

    expect(res.status).toBe(400);
    expect(await jsonOf(res)).toEqual({ error: 'equipment_not_at_site' });
    expect((await jsonOf(await s.counter.get('/api/work-orders'))).workOrders).toEqual([]);
  });

  test('據點不存在回 404；別家維保商的據點也是 404', async () => {
    const s = await seed();
    const b = await setupProvider(h, 'B 冷凍');
    const bSite = await createSite(b.counter, { name: 'B 的據點', address: '某處' });

    const missing = await s.counter.post('/api/work-orders', { kind: 'emergency', siteId: crypto.randomUUID(), reportedText: 'x' });
    const foreign = await s.counter.post('/api/work-orders', { kind: 'emergency', siteId: bSite.id, reportedText: 'x' });

    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(await jsonOf(foreign)).toEqual({ error: 'site_not_found' });
  });

  test('報修人的聯絡人不在這個據點或其客戶之下回 404 contact_not_found', async () => {
    const s = await seed();
    const otherContact = await jsonOf(
      await s.counter.post(`/api/sites/${s.otherSite.id}/contacts`, { name: '別店的人' }),
    );

    const res = await s.counter.post('/api/work-orders', {
      kind: 'emergency',
      siteId: s.site.id,
      reportedText: 'x',
      reporter: { contactId: otherContact.contact.id },
    });

    expect(res.status).toBe(404);
    expect(await jsonOf(res)).toEqual({ error: 'contact_not_found' });
  });

  test.each([
    ['類型不在急修、定保、其他之內', { kind: 'urgent' }],
    ['報修原話是空白', { reportedText: '   ' }],
    ['約定時段只給開始', { scheduledStart: '2026-01-05T14:00:00+08:00' }],
    ['約定時段結束早於開始', { scheduledStart: '2026-01-05T16:00:00+08:00', scheduledEnd: '2026-01-05T14:00:00+08:00' }],
    ['報修人沒有姓名', { reporter: { phone: '0912' } }],
    ['設備 id 不是 uuid', { equipmentIds: ['abc'] }],
  ])('%s回 400', async (_label, override) => {
    const s = await seed();

    const res = await s.counter.post('/api/work-orders', { kind: 'emergency', siteId: s.site.id, reportedText: '冰箱不冷', ...override });

    expect(res.status).toBe(400);
    expect(await jsonOf(res)).toEqual({ error: 'invalid_request' });
  });

  test('主責技師必須是本維保商啟用中的技師：櫃檯帳號、別家的技師、已停用的技師都回 400 invalid_technician', async () => {
    const s = await seed();
    const b = await setupProvider(h, 'B 冷凍');
    const disabled = await h.createAccount(s.provider, { roles: ['technician'] });
    await h.admin`UPDATE accounts SET disabled_at = ${h.clock.now()} WHERE id = ${disabled.id}`;

    for (const leadTechnicianId of [s.counterAccount.id, b.technicianAccount.id, disabled.id]) {
      const res = await s.counter.post('/api/work-orders', { kind: 'emergency', siteId: s.site.id, reportedText: 'x', leadTechnicianId });
      expect([leadTechnicianId, res.status, await jsonOf(res)]).toEqual([leadTechnicianId, 400, { error: 'invalid_technician' }]);
    }
    expect((await jsonOf(await s.counter.get('/api/work-orders'))).workOrders).toEqual([]);
  });

  test('只有協助、沒有主責回 400 lead_required', async () => {
    const s = await seed();

    const res = await s.counter.post('/api/work-orders', {
      kind: 'emergency',
      siteId: s.site.id,
      reportedText: 'x',
      assistantTechnicianIds: [s.assistantAccount.id],
    });

    expect(res.status).toBe(400);
    expect(await jsonOf(res)).toEqual({ error: 'lead_required' });
  });
});

describe('權限與租戶隔離', () => {
  test('櫃檯與負責人可以建單與讀取；技師、對帳人員 403；未登入 401', async () => {
    const s = await seed();
    const technician = await h.signIn(s.technicianAccount);
    const reconciler = await h.signIn(await h.createAccount(s.provider, { roles: ['reconciler'] }));
    const body = { kind: 'emergency', siteId: s.site.id, reportedText: 'x' };

    expect((await s.ownerClient.post('/api/work-orders', body)).status).toBe(201);
    expect((await technician.post('/api/work-orders', body)).status).toBe(403);
    expect((await reconciler.post('/api/work-orders', body)).status).toBe(403);
    expect((await h.anonymous().post('/api/work-orders', body)).status).toBe(401);
    expect((await technician.get('/api/work-orders')).status).toBe(403);
    expect((await h.anonymous().get('/api/work-orders')).status).toBe(401);
  });

  test('B 維保商的櫃檯讀不到、也不能對 A 的工單派工或補來電', async () => {
    const s = await seed();
    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id });
    const b = await setupProvider(h, 'B 冷凍');

    expect((await b.counter.get(`/api/work-orders/${workOrder.id}`)).status).toBe(404);
    expect((await jsonOf(await b.counter.get('/api/work-orders'))).workOrders).toEqual([]);
    expect((await b.counter.request('PUT', `/api/work-orders/${workOrder.id}/assignment`, { leadTechnicianId: null })).status).toBe(404);
    expect((await b.counter.post(`/api/work-orders/${workOrder.id}/calls`, { content: 'x' })).status).toBe(404);
  });

  test('派工候選人清單只含本維保商啟用中的技師', async () => {
    const s = await seed();
    const b = await setupProvider(h, 'B 冷凍');
    const gone = await h.createAccount(s.provider, { name: '離職師傅', roles: ['technician'] });
    await h.admin`UPDATE accounts SET disabled_at = ${h.clock.now()} WHERE id = ${gone.id}`;

    const { technicians } = await jsonOf(await s.counter.get('/api/work-orders/technicians'));

    expect(technicians.map((t: any) => t.name).sort()).toEqual(['林師傅', '陳師傅']);
    expect(technicians.map((t: any) => t.id)).not.toContain(b.technicianAccount.id);
  });
});

describe('同據點補來電（掛到這張工單）', () => {
  test('在未結工單上補一筆來電紀錄，不新開工單；來電者可從聯絡人挑選或手打', async () => {
    const s = await seed();
    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id, equipmentIds: [s.bigFridge.id] });
    h.clock.advance(60 * 60 * 1000);
    const counter = await h.signIn(s.counterAccount);

    const first = await counter.post(`/api/work-orders/${workOrder.id}/calls`, {
      content: '店長又來電，說現在變成 15 度了',
      caller: { contactId: s.site.contacts[0].id },
    });
    const second = await counter.post(`/api/work-orders/${workOrder.id}/calls`, {
      content: '另一位員工補充：壓縮機有怪聲',
      caller: { name: '小李', phone: '0933-333-444' },
    });

    expect([first.status, second.status]).toEqual([201, 201]);
    const { workOrders } = await jsonOf(await counter.get(`/api/work-orders?siteId=${s.site.id}`));
    expect(workOrders).toHaveLength(1);
    expect(workOrders[0].calls.map((c: any) => [c.content, c.caller, c.calledAt])).toEqual([
      ['店長又來電，說現在變成 15 度了', { name: '王小姐', phone: '0912-111-222', role: '店長' }, '2026-01-05T02:00:00.000Z'],
      ['另一位員工補充：壓縮機有怪聲', { name: '小李', phone: '0933-333-444', role: null }, '2026-01-05T02:00:00.000Z'],
    ]);
    expect(workOrders[0].reportedText).toBe('冰箱不冷');
  });

  test('已完工的工單不能再補來電（409 work_order_closed）；不存在的工單 404；內容空白 400', async () => {
    const s = await seed();
    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id });
    await completeWorkOrder(h, workOrder.id, h.clock.now());

    const closed = await s.counter.post(`/api/work-orders/${workOrder.id}/calls`, { content: '又壞了' });
    const missing = await s.counter.post(`/api/work-orders/${crypto.randomUUID()}/calls`, { content: 'x' });
    const empty = await s.counter.post(`/api/work-orders/${workOrder.id}/calls`, { content: ' ' });

    expect([closed.status, missing.status, empty.status]).toEqual([409, 404, 400]);
    expect(await jsonOf(closed)).toEqual({ error: 'work_order_closed' });
    expect((await jsonOf(await s.counter.get(`/api/work-orders/${workOrder.id}`))).workOrder.calls).toEqual([]);
  });
});

describe('派工與工單列表', () => {
  test('先接單再派工：指派主責與協助後狀態由待派工變已派工，也可改約定時段；重新指派覆蓋舊的，拿掉主責回到待派工', async () => {
    const s = await seed();
    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id });
    const assign = (body: Record<string, unknown>) => s.counter.request('PUT', `/api/work-orders/${workOrder.id}/assignment`, body);

    const dispatched = await jsonOf(
      await assign({
        leadTechnicianId: s.technicianAccount.id,
        assistantTechnicianIds: [s.assistantAccount.id],
        scheduled: { start: '2026-01-06T09:00:00+08:00', end: '2026-01-06T11:00:00+08:00' },
      }),
    );
    expect(dispatched.workOrder).toMatchObject({
      status: 'dispatched',
      leadTechnicianId: s.technicianAccount.id,
      assistantTechnicianIds: [s.assistantAccount.id],
      scheduledStart: '2026-01-06T01:00:00.000Z',
      scheduledEnd: '2026-01-06T03:00:00.000Z',
    });

    const swapped = await jsonOf(await assign({ leadTechnicianId: s.assistantAccount.id, assistantTechnicianIds: [] }));
    expect(swapped.workOrder).toMatchObject({
      status: 'dispatched',
      leadTechnicianId: s.assistantAccount.id,
      assistantTechnicianIds: [],
      scheduledStart: '2026-01-06T01:00:00.000Z',
    });

    const cleared = await jsonOf(await assign({ leadTechnicianId: null, assistantTechnicianIds: [], scheduled: null }));
    expect(cleared.workOrder).toMatchObject({ status: 'pending_dispatch', leadTechnicianId: null, scheduledStart: null, scheduledEnd: null });
  });

  test('派工的輸入錯誤：技師不合格 400、協助沒主責 400、已完工的工單 409、時段結束早於開始 400', async () => {
    const s = await seed();
    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id });
    const assign = (body: Record<string, unknown>) => s.counter.request('PUT', `/api/work-orders/${workOrder.id}/assignment`, body);

    const notTechnician = await assign({ leadTechnicianId: s.counterAccount.id });
    const noLead = await assign({ leadTechnicianId: null, assistantTechnicianIds: [s.assistantAccount.id] });
    const badWindow = await assign({
      leadTechnicianId: s.technicianAccount.id,
      scheduled: { start: '2026-01-06T11:00:00+08:00', end: '2026-01-06T09:00:00+08:00' },
    });
    await completeWorkOrder(h, workOrder.id, h.clock.now());
    const closed = await assign({ leadTechnicianId: s.technicianAccount.id });

    expect([notTechnician.status, noLead.status, badWindow.status, closed.status]).toEqual([400, 400, 400, 409]);
    expect((await jsonOf(notTechnician)).error).toBe('invalid_technician');
    expect((await jsonOf(noLead)).error).toBe('lead_required');
    expect((await jsonOf(closed)).error).toBe('work_order_closed');
  });

  test('列表可依據點、設備（履歷）與未結篩選，新的在前', async () => {
    const s = await seed();
    const older = await createWorkOrder(s.counter, { siteId: s.site.id, equipmentIds: [s.bigFridge.id], calledAt: '2026-01-01T09:00:00+08:00' });
    const newer = await createWorkOrder(s.counter, { siteId: s.site.id, equipmentIds: [s.bigFridge.id, s.backFridge.id], calledAt: '2026-01-03T09:00:00+08:00' });
    const elsewhere = await createWorkOrder(s.counter, { siteId: s.otherSite.id, equipmentIds: [s.otherSiteFridge.id] });
    await completeWorkOrder(h, older.id, h.clock.now());
    const ids = async (query: string) => (await jsonOf(await s.counter.get(`/api/work-orders${query}`))).workOrders.map((w: any) => w.id);

    expect(await ids(`?equipmentId=${s.bigFridge.id}`)).toEqual([newer.id, older.id]);
    expect(await ids(`?equipmentId=${s.backFridge.id}`)).toEqual([newer.id]);
    expect(await ids(`?siteId=${s.otherSite.id}`)).toEqual([elsewhere.id]);
    expect(await ids(`?siteId=${s.site.id}&open=true`)).toEqual([newer.id]);
    expect((await s.counter.get('/api/work-orders?siteId=abc')).status).toBe(400);
  });
});

describe('操作紀錄', () => {
  test('建單與派工變更各留一筆；沒有實際變更的重複派工不留紀錄', async () => {
    const s = await seed();
    const workOrder = await createWorkOrder(s.counter, { siteId: s.site.id, leadTechnicianId: s.technicianAccount.id });
    const assign = (lead: string) => s.counter.request('PUT', `/api/work-orders/${workOrder.id}/assignment`, { leadTechnicianId: lead });

    await assign(s.technicianAccount.id);
    await assign(s.assistantAccount.id);

    const { entries } = await jsonOf(await s.ownerClient.get('/api/operation-log'));
    const mine = entries.filter((e: any) => e.targetId === workOrder.id).map((e: any) => [e.action, e.actorAccountId]);
    expect(mine.sort()).toEqual([
      ['work_order.created', s.counterAccount.id],
      ['work_order.dispatched', s.counterAccount.id],
    ]);
  });
});
