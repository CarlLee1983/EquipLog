import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';

async function jsonOf(res: Response): Promise<any> {
  return res.json();
}

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

async function clientWithRoles(provider: { id: string; name: string }, roles: string[]): Promise<TestClient> {
  return h.signIn(await h.createAccount(provider, { roles }));
}

const HQ = { brandName: '好食堂', taxId: '12345678', invoiceTitle: '好食堂股份有限公司' };

async function createCustomer(client: TestClient, body: Record<string, unknown> = HQ): Promise<any> {
  const res = await client.post('/api/customers', body);
  if (res.status !== 201) throw new Error(`測試建立客戶失敗：${res.status} ${await res.text()}`);
  return (await jsonOf(res)).customer;
}

async function createSite(client: TestClient, body: Record<string, unknown>): Promise<any> {
  const res = await client.post('/api/sites', body);
  if (res.status !== 201) throw new Error(`測試建立據點失敗：${res.status} ${await res.text()}`);
  return (await jsonOf(res)).site;
}

const SITE = { name: '清水店', address: '台中市清水區中山路 1 號', phone: '04-2620-0000' };

describe('建立與編輯客戶', () => {
  test('櫃檯建立客戶（統編、發票抬頭、品牌名稱、聯絡人清單），結帳日預設月底，之後查得到完整內容', async () => {
    const a = await h.createProvider('A 冷凍');
    const counter = await clientWithRoles(a.provider, ['counter']);

    const res = await counter.post('/api/customers', {
      ...HQ,
      contacts: [
        { name: '王採購', phone: '02-2345-6789', role: '採購' },
        { name: '李會計' },
      ],
    });

    expect(res.status).toBe(201);
    const { customer } = await jsonOf(res);
    expect(customer).toMatchObject({ brandName: '好食堂', taxId: '12345678', invoiceTitle: '好食堂股份有限公司', billingDay: 31 });
    expect(customer.contacts.map((c: any) => [c.name, c.phone, c.role])).toEqual([
      ['王採購', '02-2345-6789', '採購'],
      ['李會計', null, null],
    ]);

    const fetched = await jsonOf(await counter.get(`/api/customers/${customer.id}`));
    expect(fetched.customer).toEqual(customer);
    const list = await jsonOf(await counter.get('/api/customers'));
    expect(list.customers).toEqual([customer]);
  });

  test('統編與發票抬頭至少要有一個；統編必須是 8 碼數字；品牌名稱必填', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);

    const onlyTitle = await counter.post('/api/customers', { brandName: '小店', invoiceTitle: '小店商行' });
    const onlyTaxId = await counter.post('/api/customers', { brandName: '小店二', taxId: '87654321' });
    const neither = await counter.post('/api/customers', { brandName: '小店三' });
    const badTaxId = await counter.post('/api/customers', { brandName: '小店四', taxId: '1234' });
    const noBrand = await counter.post('/api/customers', { taxId: '12345678' });

    expect([onlyTitle.status, onlyTaxId.status]).toEqual([201, 201]);
    expect(neither.status).toBe(400);
    expect((await jsonOf(neither)).error).toBe('invoice_identity_required');
    expect(badTaxId.status).toBe(400);
    expect((await jsonOf(badTaxId)).error).toBe('invalid_request');
    expect(noBrand.status).toBe(400);
    expect((await jsonOf(await counter.get('/api/customers'))).customers).toHaveLength(2);
  });

  test('編輯客戶：只改送來的欄位；清空統編時仍須留有發票抬頭，否則擋下且內容不變', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);

    const renamed = await counter.request('PATCH', `/api/customers/${customer.id}`, { brandName: '好食堂（總公司）' });
    expect(renamed.status).toBe(200);
    expect((await jsonOf(renamed)).customer).toMatchObject({ brandName: '好食堂（總公司）', taxId: '12345678', invoiceTitle: '好食堂股份有限公司' });

    const clearTaxId = await counter.request('PATCH', `/api/customers/${customer.id}`, { taxId: null });
    expect(clearTaxId.status).toBe(200);
    expect((await jsonOf(clearTaxId)).customer.taxId).toBeNull();

    const clearBoth = await counter.request('PATCH', `/api/customers/${customer.id}`, { invoiceTitle: null });
    expect(clearBoth.status).toBe(400);
    expect((await jsonOf(clearBoth)).error).toBe('invoice_identity_required');
    const after = (await jsonOf(await counter.get(`/api/customers/${customer.id}`))).customer;
    expect(after).toMatchObject({ brandName: '好食堂（總公司）', taxId: null, invoiceTitle: '好食堂股份有限公司' });
  });

  test('客戶聯絡人可新增、編輯、刪除', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);

    const added = await counter.post(`/api/customers/${customer.id}/contacts`, { name: '王採購', phone: '0911-000-111', role: '採購' });
    expect(added.status).toBe(201);
    const contact = (await jsonOf(added)).contact;

    const edited = await counter.request('PATCH', `/api/customers/${customer.id}/contacts/${contact.id}`, { phone: '0922-000-222', role: null });
    expect(edited.status).toBe(200);
    expect((await jsonOf(edited)).contact).toMatchObject({ id: contact.id, name: '王採購', phone: '0922-000-222', role: null });

    const removed = await counter.request('DELETE', `/api/customers/${customer.id}/contacts/${contact.id}`);
    expect(removed.status).toBe(204);
    expect((await jsonOf(await counter.get(`/api/customers/${customer.id}`))).customer.contacts).toEqual([]);
    expect((await counter.request('DELETE', `/api/customers/${customer.id}/contacts/${contact.id}`)).status).toBe(404);
  });

  test('聯絡人不能用別的客戶或據點的網址存取', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const first = await createCustomer(counter);
    const second = await createCustomer(counter, { brandName: '另一家', taxId: '11111111' });
    const site = await createSite(counter, SITE);
    const contact = (await jsonOf(await counter.post(`/api/customers/${first.id}/contacts`, { name: '王採購' }))).contact;

    const viaOtherCustomer = await counter.request('PATCH', `/api/customers/${second.id}/contacts/${contact.id}`, { name: '改名' });
    const viaSite = await counter.request('PATCH', `/api/sites/${site.id}/contacts/${contact.id}`, { name: '改名' });

    expect([viaOtherCustomer.status, viaSite.status]).toEqual([404, 404]);
    expect((await jsonOf(viaOtherCustomer)).error).toBe('contact_not_found');
    expect((await jsonOf(await counter.get(`/api/customers/${first.id}`))).customer.contacts[0].name).toBe('王採購');
  });
});

describe('加盟主建成獨立客戶', () => {
  test('直營的客戶是總公司、加盟門市的客戶是加盟主：各自的據點只出現在各自名下', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const hq = await createCustomer(counter);
    const franchisee = await createCustomer(counter, { brandName: '好食堂 清水加盟店', taxId: '22222222', invoiceTitle: '王大明' });
    const direct = await createSite(counter, { ...SITE, name: '信義店', customerId: hq.id });
    const franchised = await createSite(counter, { ...SITE, customerId: franchisee.id });

    const ofHq = await jsonOf(await counter.get(`/api/sites?customerId=${hq.id}`));
    const ofFranchisee = await jsonOf(await counter.get(`/api/sites?customerId=${franchisee.id}`));

    expect(ofHq.sites.map((s: any) => s.id)).toEqual([direct.id]);
    expect(ofFranchisee.sites.map((s: any) => s.id)).toEqual([franchised.id]);
    expect(franchisee.taxId).not.toBe(hq.taxId);
  });
});

describe('建立與編輯據點', () => {
  test('櫃檯建立據點（名稱、地址、電話、聯絡人清單）掛在客戶名下', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);

    const res = await counter.post('/api/sites', {
      ...SITE,
      customerId: customer.id,
      contacts: [{ name: '店長小陳', phone: '0933-111-222', role: '店長' }],
    });

    expect(res.status).toBe(201);
    const { site } = await jsonOf(res);
    expect(site).toMatchObject({ name: '清水店', address: '台中市清水區中山路 1 號', phone: '04-2620-0000', customerId: customer.id });
    expect(site.contacts.map((c: any) => [c.name, c.phone, c.role])).toEqual([['店長小陳', '0933-111-222', '店長']]);
    expect((await jsonOf(await counter.get(`/api/sites/${site.id}`))).site).toEqual(site);
    expect((await jsonOf(await counter.get('/api/sites'))).sites).toEqual([site]);
  });

  test('編輯據點與其聯絡人；名稱與地址不能清空', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const site = await createSite(counter, SITE);

    const edited = await counter.request('PATCH', `/api/sites/${site.id}`, { phone: null, address: '台中市清水區中山路 2 號' });
    expect(edited.status).toBe(200);
    expect((await jsonOf(edited)).site).toMatchObject({ name: '清水店', phone: null, address: '台中市清水區中山路 2 號' });
    const emptyName = await counter.request('PATCH', `/api/sites/${site.id}`, { name: '  ' });
    expect(emptyName.status).toBe(400);

    const contact = (await jsonOf(await counter.post(`/api/sites/${site.id}/contacts`, { name: '店長小陳', role: '店長' }))).contact;
    const renamed = await counter.request('PATCH', `/api/sites/${site.id}/contacts/${contact.id}`, { name: '店長大陳' });
    expect((await jsonOf(renamed)).contact).toMatchObject({ name: '店長大陳', role: '店長' });
    expect((await counter.request('DELETE', `/api/sites/${site.id}/contacts/${contact.id}`)).status).toBe(204);
    expect((await jsonOf(await counter.get(`/api/sites/${site.id}`))).site.contacts).toEqual([]);
  });

  test('據點可設為「客戶待確認」，之後補上客戶', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);

    const omitted = await createSite(counter, SITE);
    const explicit = await createSite(counter, { ...SITE, name: '新據點', customerId: null });
    expect([omitted.customerId, explicit.customerId]).toEqual([null, null]);
    const pending = await jsonOf(await counter.get('/api/sites?customerId=pending'));
    expect(pending.sites.map((s: any) => s.id).sort()).toEqual([omitted.id, explicit.id].sort());

    const filled = await counter.request('PATCH', `/api/sites/${omitted.id}`, { customerId: customer.id });

    expect(filled.status).toBe(200);
    expect((await jsonOf(filled)).site.customerId).toBe(customer.id);
    const stillPending = await jsonOf(await counter.get('/api/sites?customerId=pending'));
    expect(stillPending.sites.map((s: any) => s.id)).toEqual([explicit.id]);
  });

  test('據點可改到另一個客戶，也可退回待確認', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const oldOwner = await createCustomer(counter);
    const newOwner = await createCustomer(counter, { brandName: '好食堂 清水加盟店', taxId: '22222222' });
    const site = await createSite(counter, { ...SITE, customerId: oldOwner.id });

    const moved = await counter.request('PATCH', `/api/sites/${site.id}`, { customerId: newOwner.id });
    expect((await jsonOf(moved)).site.customerId).toBe(newOwner.id);
    expect((await jsonOf(await counter.get(`/api/sites?customerId=${oldOwner.id}`))).sites).toEqual([]);
    expect((await jsonOf(await counter.get(`/api/sites?customerId=${newOwner.id}`))).sites).toHaveLength(1);

    const unset = await counter.request('PATCH', `/api/sites/${site.id}`, { customerId: null });
    expect((await jsonOf(unset)).site.customerId).toBeNull();
  });

  test('改掛或建立時指定不存在的客戶：404，據點維持原狀', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);
    const site = await createSite(counter, { ...SITE, customerId: customer.id });
    const missing = '00000000-0000-4000-8000-000000000000';

    const move = await counter.request('PATCH', `/api/sites/${site.id}`, { customerId: missing });
    const create = await counter.post('/api/sites', { ...SITE, customerId: missing });

    expect([move.status, create.status]).toEqual([404, 404]);
    expect((await jsonOf(move)).error).toBe('customer_not_found');
    expect((await jsonOf(await counter.get(`/api/sites/${site.id}`))).site.customerId).toBe(customer.id);
    expect((await jsonOf(await counter.get('/api/sites'))).sites).toHaveLength(1);
  });
});

describe('結帳日', () => {
  test('對帳人員設定結帳日；之後查得到', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const reconciler = await clientWithRoles(a.provider, ['reconciler']);
    const customer = await createCustomer(counter);
    expect(customer.billingDay).toBe(31);

    const res = await reconciler.request('PUT', `/api/customers/${customer.id}/billing-day`, { billingDay: 25 });

    expect(res.status).toBe(200);
    expect((await jsonOf(res)).customer).toMatchObject({ id: customer.id, brandName: '好食堂', billingDay: 25 });
    expect((await jsonOf(await counter.get(`/api/customers/${customer.id}`))).customer.billingDay).toBe(25);
  });

  test('負責人可設定；兼任櫃檯與對帳人員的帳號可在建立與編輯時帶結帳日', async () => {
    const a = await h.createProvider();
    const owner = await h.signIn(a.owner);
    const both = await clientWithRoles(a.provider, ['counter', 'reconciler']);

    const byOwner = await createCustomer(owner, { ...HQ, billingDay: 10 });
    const byBoth = await createCustomer(both, { brandName: '另一家', taxId: '11111111', billingDay: 5 });
    const edited = await both.request('PATCH', `/api/customers/${byBoth.id}`, { billingDay: 20 });

    expect(byOwner.billingDay).toBe(10);
    expect(byBoth.billingDay).toBe(5);
    expect((await jsonOf(edited)).customer.billingDay).toBe(20);
    const viaPut = await owner.request('PUT', `/api/customers/${byOwner.id}/billing-day`, { billingDay: 28 });
    expect((await jsonOf(viaPut)).customer.billingDay).toBe(28);
  });

  test('只有櫃檯角色的帳號不能設定結帳日：建立、編輯、專用路由都 403，客戶維持預設月底', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);

    const create = await counter.post('/api/customers', { brandName: '另一家', taxId: '11111111', billingDay: 5 });
    const patch = await counter.request('PATCH', `/api/customers/${customer.id}`, { billingDay: 5 });
    const put = await counter.request('PUT', `/api/customers/${customer.id}/billing-day`, { billingDay: 5 });

    expect([create.status, patch.status, put.status]).toEqual([403, 403, 403]);
    const list = (await jsonOf(await counter.get('/api/customers'))).customers;
    expect(list.map((c: any) => [c.brandName, c.billingDay])).toEqual([['好食堂', 31]]);
  });

  test('結帳日必須是 1 到 31 的整數', async () => {
    const a = await h.createProvider();
    const reconciler = await clientWithRoles(a.provider, ['reconciler']);
    const owner = await h.signIn(a.owner);
    const customer = await createCustomer(owner);

    const results = [];
    for (const billingDay of [0, 32, 15.5, '25', null]) {
      results.push((await reconciler.request('PUT', `/api/customers/${customer.id}/billing-day`, { billingDay })).status);
    }

    expect(results).toEqual([400, 400, 400, 400, 400]);
    expect((await jsonOf(await owner.get(`/api/customers/${customer.id}`))).customer.billingDay).toBe(31);
  });
});

describe('權限與隔離', () => {
  test.each([
    ['技師', ['technician']],
    ['對帳人員', ['reconciler']],
  ])('%s 不能建立或編輯客戶與據點（403）', async (_label, roles) => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);
    const site = await createSite(counter, SITE);
    const other = await clientWithRoles(a.provider, roles);

    const responses = [
      await other.post('/api/customers', HQ),
      await other.request('PATCH', `/api/customers/${customer.id}`, { brandName: '改' }),
      await other.post(`/api/customers/${customer.id}/contacts`, { name: 'x' }),
      await other.post('/api/sites', SITE),
      await other.request('PATCH', `/api/sites/${site.id}`, { name: '改' }),
      await other.post(`/api/sites/${site.id}/contacts`, { name: 'x' }),
    ];

    expect(responses.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
    expect((await jsonOf(await counter.get(`/api/customers/${customer.id}`))).customer.brandName).toBe('好食堂');
  });

  test('對帳人員可讀客戶與據點，技師不行', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const customer = await createCustomer(counter);
    const reconciler = await clientWithRoles(a.provider, ['reconciler']);
    const technician = await clientWithRoles(a.provider, ['technician']);

    expect((await reconciler.get('/api/customers')).status).toBe(200);
    expect((await reconciler.get(`/api/customers/${customer.id}`)).status).toBe(200);
    expect((await reconciler.get('/api/sites')).status).toBe(200);
    expect((await technician.get('/api/customers')).status).toBe(403);
    expect((await technician.get('/api/sites')).status).toBe(403);
  });

  test('沒登入一律 401', async () => {
    const anonymous = h.anonymous();
    const id = '00000000-0000-4000-8000-000000000000';

    const statuses = [
      (await anonymous.get('/api/customers')).status,
      (await anonymous.post('/api/customers', HQ)).status,
      (await anonymous.get(`/api/sites/${id}`)).status,
      (await anonymous.request('PUT', `/api/customers/${id}/billing-day`, { billingDay: 5 })).status,
    ];

    expect(statuses).toEqual([401, 401, 401, 401]);
  });

  test('A 維保商的人看不到、改不到 B 的客戶、據點與聯絡人，也不能把據點掛到 B 的客戶', async () => {
    const a = await h.createProvider('A 冷凍');
    const b = await h.createProvider('B 冷凍');
    const aCounter = await clientWithRoles(a.provider, ['counter']);
    const bCounter = await clientWithRoles(b.provider, ['counter']);
    const bCustomer = await createCustomer(bCounter);
    const bSite = await createSite(bCounter, { ...SITE, customerId: bCustomer.id });
    const bContact = (await jsonOf(await bCounter.post(`/api/sites/${bSite.id}/contacts`, { name: 'B 店長' }))).contact;
    const aSite = await createSite(aCounter, SITE);

    expect((await jsonOf(await aCounter.get('/api/customers'))).customers).toEqual([]);
    expect((await jsonOf(await aCounter.get('/api/sites'))).sites.map((s: any) => s.id)).toEqual([aSite.id]);
    const probes = [
      await aCounter.get(`/api/customers/${bCustomer.id}`),
      await aCounter.request('PATCH', `/api/customers/${bCustomer.id}`, { brandName: '被改' }),
      await aCounter.get(`/api/sites/${bSite.id}`),
      await aCounter.request('PATCH', `/api/sites/${bSite.id}`, { name: '被改' }),
      await aCounter.request('PATCH', `/api/sites/${bSite.id}/contacts/${bContact.id}`, { name: '被改' }),
      await aCounter.request('DELETE', `/api/sites/${bSite.id}/contacts/${bContact.id}`),
      await aCounter.request('PATCH', `/api/sites/${aSite.id}`, { customerId: bCustomer.id }),
      await aCounter.post('/api/sites', { ...SITE, customerId: bCustomer.id }),
    ];
    expect(probes.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404, 404, 404]);

    const bAfter = (await jsonOf(await bCounter.get(`/api/sites/${bSite.id}`))).site;
    expect(bAfter).toMatchObject({ name: '清水店', customerId: bCustomer.id });
    expect(bAfter.contacts.map((c: any) => c.name)).toEqual(['B 店長']);
    expect((await jsonOf(await aCounter.get(`/api/sites/${aSite.id}`))).site.customerId).toBeNull();
  });
});

describe('操作紀錄', () => {
  test('客戶、據點、聯絡人的異動各留一筆紀錄，帶前後值；沒有實際變更的編輯不留紀錄', async () => {
    const a = await h.createProvider();
    const counter = await clientWithRoles(a.provider, ['counter']);
    const reconciler = await clientWithRoles(a.provider, ['reconciler']);
    const customer = await createCustomer(counter);
    const site = await createSite(counter, SITE);
    await counter.request('PATCH', `/api/sites/${site.id}`, { customerId: customer.id });
    await counter.request('PATCH', `/api/sites/${site.id}`, { customerId: customer.id });
    await reconciler.request('PUT', `/api/customers/${customer.id}/billing-day`, { billingDay: 25 });
    const contact = (await jsonOf(await counter.post(`/api/sites/${site.id}/contacts`, { name: '店長' }))).contact;
    await counter.request('DELETE', `/api/sites/${site.id}/contacts/${contact.id}`);

    const rows = await h.admin`SELECT action, target_type, target_id, before, after FROM operation_log ORDER BY seq`;

    expect(rows.map((r: any) => r.action)).toEqual([
      'customer.created',
      'site.created',
      'site.updated',
      'customer.updated',
      'contact.created',
      'contact.deleted',
    ]);
    const siteUpdated = rows[2];
    expect(siteUpdated.target_id).toBe(site.id);
    expect(siteUpdated.before.customerId).toBeNull();
    expect(siteUpdated.after.customerId).toBe(customer.id);
    expect(rows[3].before.billingDay).toBe(31);
    expect(rows[3].after.billingDay).toBe(25);
  });
});
