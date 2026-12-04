import { beforeEach, describe, expect, test } from 'bun:test';
import { withProvider } from '../../db/tenant';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { endCoverageOnMove } from './service';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();

async function clientWithRoles(provider: { id: string; name: string }, roles: string[]): Promise<TestClient> {
  return h.signIn(await h.createAccount(provider, { roles }));
}

async function created(res: Response, what: string): Promise<any> {
  if (res.status !== 201) throw new Error(`測試建立${what}失敗：${res.status} ${await res.text()}`);
  return json(res);
}

async function createCustomer(client: TestClient, brandName = '好食堂', taxId = '12345678') {
  return (await created(await client.post('/api/customers', { brandName, taxId }), '客戶')).customer;
}

async function createSite(client: TestClient, customerId: string | null, name = '清水店') {
  return (await created(await client.post('/api/sites', { name, address: `${name}地址`, customerId }), '據點')).site;
}

async function createEquipment(client: TestClient, siteId: string, categoryId: string, model = 'X-1') {
  return (await created(await client.post('/api/equipment', { siteId, categoryId, brand: '冰王', model }), '設備')).equipment;
}

/** A 維保商：負責人、櫃檯、客戶 C1（據點 S1 內三台設備）。 */
async function setup() {
  const a = await h.createProvider('A 冷凍');
  const owner = await h.signIn(a.owner);
  const counter = await clientWithRoles(a.provider, ['counter']);
  const category = (await created(await owner.post('/api/equipment-categories', { name: '冷凍櫃' }), '種類')).category;
  const customer = await createCustomer(counter);
  const site = await createSite(counter, customer.id);
  const equipment = [
    await createEquipment(counter, site.id, category.id, 'X-1'),
    await createEquipment(counter, site.id, category.id, 'X-2'),
    await createEquipment(counter, site.id, category.id, 'X-3'),
  ];
  return { a, owner, counter, category, customer, site, equipment };
}

type World = Awaited<ReturnType<typeof setup>>;

const TERMS = { startOn: '2026-01-01', endOn: '2026-12-31', coversLabor: true, coversParts: false, coversVisitFee: true };

async function createContract(client: TestClient, world: World, overrides: Record<string, unknown> = {}): Promise<any> {
  const body = { customerId: world.customer.id, equipmentIds: [world.equipment[0]!.id], ...TERMS, ...overrides };
  return (await created(await client.post('/api/contracts', body), '合約')).contract;
}

const coverageOf = async (client: TestClient, equipmentId: string, date: string): Promise<any> =>
  (await json(await client.get(`/api/contracts/coverage?equipmentId=${equipmentId}&date=${date}`))).coverage;

describe('建立合約', () => {
  test('負責人建立合約（客戶、起訖日、設備清單、三個涵蓋開關），之後查得到完整內容', async () => {
    const w = await setup();

    const res = await w.owner.post('/api/contracts', {
      customerId: w.customer.id,
      equipmentIds: [w.equipment[0]!.id, w.equipment[1]!.id],
      ...TERMS,
    });

    expect(res.status).toBe(201);
    const { contract } = await json(res);
    expect(contract).toMatchObject({
      customerId: w.customer.id,
      startOn: '2026-01-01',
      endOn: '2026-12-31',
      coversLabor: true,
      coversParts: false,
      coversVisitFee: true,
      renewedFromId: null,
    });
    expect(contract.equipment).toEqual(
      [w.equipment[0]!.id, w.equipment[1]!.id].sort().map((equipmentId) => ({ equipmentId, movedOn: null })),
    );
    expect((await json(await w.owner.get(`/api/contracts/${contract.id}`))).contract).toEqual(contract);
    expect((await json(await w.owner.get('/api/contracts'))).contracts).toEqual([contract]);
    expect((await json(await w.owner.get(`/api/contracts?customerId=${w.customer.id}`))).contracts).toEqual([contract]);
  });

  test.each([
    ['結束日早於開始日', { startOn: '2026-06-01', endOn: '2026-05-31' }],
    ['日期不是真實存在的日曆日', { endOn: '2026-02-30' }],
    ['少一個涵蓋開關', { coversParts: undefined }],
    ['設備清單是空的', { equipmentIds: [] }],
    ['設備 id 不是 uuid', { equipmentIds: ['abc'] }],
  ])('%s：400，沒有合約被建立', async (_label, overrides) => {
    const w = await setup();

    const res = await w.owner.post('/api/contracts', {
      customerId: w.customer.id,
      equipmentIds: [w.equipment[0]!.id],
      ...TERMS,
      ...overrides,
    });

    expect(res.status).toBe(400);
    expect((await json(await w.owner.get('/api/contracts'))).contracts).toEqual([]);
  });

  test('客戶不存在 404；設備不存在 404；設備不在該客戶的據點 409（含客戶待確認的據點）；都不會建立合約', async () => {
    const w = await setup();
    const other = await createCustomer(w.counter, '另一家', '87654321');
    const otherSite = await createSite(w.counter, other.id, '他店');
    const foreign = await createEquipment(w.counter, otherSite.id, w.category.id);
    const pendingSite = await createSite(w.counter, null, '待確認店');
    const pending = await createEquipment(w.counter, pendingSite.id, w.category.id);
    const missing = '00000000-0000-4000-8000-000000000000';

    const noCustomer = await w.owner.post('/api/contracts', { customerId: missing, equipmentIds: [w.equipment[0]!.id], ...TERMS });
    const noEquipment = await w.owner.post('/api/contracts', { customerId: w.customer.id, equipmentIds: [missing], ...TERMS });
    const ofOther = await w.owner.post('/api/contracts', { customerId: w.customer.id, equipmentIds: [foreign.id], ...TERMS });
    const ofPending = await w.owner.post('/api/contracts', { customerId: w.customer.id, equipmentIds: [pending.id], ...TERMS });

    expect([noCustomer.status, noEquipment.status, ofOther.status, ofPending.status]).toEqual([404, 404, 409, 409]);
    expect((await json(noCustomer)).error).toBe('customer_not_found');
    expect(await json(noEquipment)).toEqual({ error: 'equipment_not_found', equipmentIds: [missing] });
    expect(await json(ofOther)).toEqual({ error: 'equipment_not_of_customer', equipmentIds: [foreign.id] });
    expect(await json(ofPending)).toEqual({ error: 'equipment_not_of_customer', equipmentIds: [pending.id] });
    expect((await json(await w.owner.get('/api/contracts'))).contracts).toEqual([]);
  });
});

describe('同一台設備的有效期間不得重疊', () => {
  test('期間有重疊（含只重疊一天、被包含、包含）的合約無法存檔，回報重疊的設備，原合約不變', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const first = await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id] });

    const overlaps = [
      { startOn: '2025-06-01', endOn: '2026-01-01' },
      { startOn: '2026-12-31', endOn: '2027-06-30' },
      { startOn: '2026-03-01', endOn: '2026-03-31' },
      { startOn: '2025-01-01', endOn: '2027-12-31' },
    ];
    const results = [];
    for (const period of overlaps) {
      const res = await w.owner.post('/api/contracts', { customerId: w.customer.id, equipmentIds: [e2.id], ...TERMS, ...period });
      results.push([res.status, await json(res)]);
    }

    expect(results).toEqual(overlaps.map(() => [409, { error: 'equipment_overlap', equipmentIds: [e2.id] }]));
    const list = (await json(await w.owner.get('/api/contracts'))).contracts;
    expect(list).toEqual([first]);
  });

  test('相鄰（前一份結束日的隔天開始）與不同設備的同期合約可以存檔', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    await createContract(w.owner, w, { equipmentIds: [e1.id] });

    const next = await createContract(w.owner, w, { equipmentIds: [e1.id], startOn: '2027-01-01', endOn: '2027-12-31' });
    const sameTimeOtherEquipment = await createContract(w.owner, w, { equipmentIds: [e2.id] });

    expect(next.startOn).toBe('2027-01-01');
    expect(sameTimeOtherEquipment.equipment).toEqual([{ equipmentId: e2.id, movedOn: null }]);
  });

  test('修改合約：延長期間撞到另一份、加入已被涵蓋的設備，都 409 且合約維持原狀', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const first = await createContract(w.owner, w, { equipmentIds: [e1.id], endOn: '2026-06-30' });
    const second = await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id], startOn: '2026-07-01', endOn: '2026-12-31' });

    const extend = await w.owner.request('PATCH', `/api/contracts/${first.id}`, { endOn: '2026-07-01' });
    const steal = await w.owner.request('PATCH', `/api/contracts/${first.id}`, { equipmentIds: [e1.id, e2.id], endOn: '2026-12-31' });

    expect([extend.status, steal.status]).toEqual([409, 409]);
    expect(await json(extend)).toEqual({ error: 'equipment_overlap', equipmentIds: [e1.id] });
    expect((await json(steal)).equipmentIds).toEqual([e1.id, e2.id].sort());
    expect((await json(await w.owner.get(`/api/contracts/${first.id}`))).contract).toEqual(first);
    expect((await json(await w.owner.get(`/api/contracts/${second.id}`))).contract).toEqual(second);
  });

  test('同時存檔兩份重疊的合約：只有一份成功，另一份 409，資料庫只留一份', async () => {
    const w = await setup();
    const body = { customerId: w.customer.id, equipmentIds: [w.equipment[0]!.id], ...TERMS };

    const responses = await Promise.all([w.owner.post('/api/contracts', body), w.owner.post('/api/contracts', body)]);

    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = responses.find((r) => r.status === 409)!;
    expect((await json(loser)).error).toBe('equipment_overlap');
    expect(await h.admin`SELECT count(*)::int AS n FROM contracts`).toEqual([{ n: 1 }]);
    expect(await h.admin`SELECT count(*)::int AS n FROM contract_equipment`).toEqual([{ n: 1 }]);
  });
});

describe('修改合約', () => {
  test('負責人改期間、涵蓋開關與設備清單；變更進操作紀錄並帶前後值，沒有實際變更的修改不留紀錄', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const contract = await createContract(w.owner, w, { equipmentIds: [e1.id] });

    const res = await w.owner.request('PATCH', `/api/contracts/${contract.id}`, {
      endOn: '2027-03-31',
      coversParts: true,
      equipmentIds: [e1.id, e2.id],
    });
    const same = await w.owner.request('PATCH', `/api/contracts/${contract.id}`, { coversParts: true });

    expect(res.status).toBe(200);
    expect((await json(res)).contract).toMatchObject({ endOn: '2027-03-31', coversLabor: true, coversParts: true, coversVisitFee: true });
    expect((await json(same)).contract.equipment).toHaveLength(2);
    const rows = await h.admin`SELECT action, target_type, target_id, before, after FROM operation_log ORDER BY seq`;
    const contractRows = rows.filter((r: any) => r.target_type === 'contract');
    expect(contractRows.map((r: any) => r.action)).toEqual(['contract.created', 'contract.updated']);
    expect(contractRows[1].target_id).toBe(contract.id);
    expect(contractRows[1].before).toEqual({ ...TERMS, equipmentIds: [e1.id] });
    expect(contractRows[1].after).toEqual({
      ...TERMS,
      endOn: '2027-03-31',
      coversParts: true,
      equipmentIds: [e1.id, e2.id].sort(),
    });
    expect(contractRows[0].after).toEqual({ customerId: w.customer.id, renewedFromId: null, ...TERMS, equipmentIds: [e1.id] });
  });

  test('結束日早於開始日 400；合約不存在 404；客戶不能改', async () => {
    const w = await setup();
    const contract = await createContract(w.owner, w);
    const other = await createCustomer(w.counter, '另一家', '87654321');

    const backwards = await w.owner.request('PATCH', `/api/contracts/${contract.id}`, { endOn: '2025-12-31' });
    const missing = await w.owner.request('PATCH', '/api/contracts/00000000-0000-4000-8000-000000000000', { coversParts: true });
    const customer = await w.owner.request('PATCH', `/api/contracts/${contract.id}`, { customerId: other.id });

    expect(backwards.status).toBe(400);
    expect((await json(backwards)).error).toBe('invalid_period');
    expect(missing.status).toBe(404);
    expect(customer.status).toBe(200);
    expect((await json(customer)).contract.customerId).toBe(w.customer.id);
    expect((await json(await w.owner.get(`/api/contracts/${contract.id}`))).contract).toEqual(contract);
  });

  test('移出清單的設備不再被涵蓋，涵蓋日期內其他設備不受影響', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const contract = await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id] });

    await w.owner.request('PATCH', `/api/contracts/${contract.id}`, { equipmentIds: [e2.id] });

    expect(await coverageOf(w.owner, e1.id, '2026-06-01')).toBeNull();
    expect((await coverageOf(w.owner, e2.id, '2026-06-01')).contractId).toBe(contract.id);
  });
});

describe('續約', () => {
  test('續約產生新合約（複製設備清單與涵蓋條款），舊合約不變', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const old = await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id] });

    const res = await w.owner.post(`/api/contracts/${old.id}/renew`, { startOn: '2027-01-01', endOn: '2027-12-31' });

    expect(res.status).toBe(201);
    const { contract } = await json(res);
    expect(contract.id).not.toBe(old.id);
    expect(contract).toMatchObject({
      customerId: w.customer.id,
      startOn: '2027-01-01',
      endOn: '2027-12-31',
      coversLabor: true,
      coversParts: false,
      coversVisitFee: true,
      renewedFromId: old.id,
    });
    expect(contract.equipment).toEqual(old.equipment);
    expect((await json(await w.owner.get(`/api/contracts/${old.id}`))).contract).toEqual(old);
    expect((await json(await w.owner.get('/api/contracts'))).contracts).toHaveLength(2);
    const log = await h.admin`SELECT action, target_id FROM operation_log WHERE target_type = 'contract' ORDER BY seq`;
    expect(log.map((r: any) => r.action)).toEqual(['contract.created', 'contract.renewed']);
    expect(log[1].target_id).toBe(contract.id);
  });

  test('續約可覆寫涵蓋條款；期間與舊合約重疊就 409，沒有新合約', async () => {
    const w = await setup();
    const old = await createContract(w.owner, w);

    const overlap = await w.owner.post(`/api/contracts/${old.id}/renew`, { startOn: '2026-12-31', endOn: '2027-12-30' });
    const changed = await w.owner.post(`/api/contracts/${old.id}/renew`, {
      startOn: '2027-01-01',
      endOn: '2027-12-31',
      coversParts: true,
      coversLabor: false,
    });

    expect(overlap.status).toBe(409);
    expect((await json(overlap)).error).toBe('equipment_overlap');
    expect(changed.status).toBe(201);
    expect((await json(changed)).contract).toMatchObject({ coversLabor: false, coversParts: true, coversVisitFee: true });
    expect((await json(await w.owner.get('/api/contracts'))).contracts).toHaveLength(2);
  });

  test('只帶入還在該客戶據點的設備；全都不在了就 409', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const other = await createCustomer(w.counter, '另一家', '87654321');
    const otherSite = await createSite(w.counter, other.id, '他店');
    const old = await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id] });
    await h.admin`UPDATE equipment SET site_id = ${otherSite.id} WHERE id = ${e1.id}`;

    const partial = await w.owner.post(`/api/contracts/${old.id}/renew`, { startOn: '2027-01-01', endOn: '2027-12-31' });
    await h.admin`UPDATE equipment SET site_id = ${otherSite.id} WHERE id = ${e2.id}`;
    const none = await w.owner.post(`/api/contracts/${old.id}/renew`, { startOn: '2028-01-01', endOn: '2028-12-31' });

    expect((await json(partial)).contract.equipment).toEqual([{ equipmentId: e2.id, movedOn: null }]);
    expect(none.status).toBe(409);
    expect((await json(none)).error).toBe('renewal_without_equipment');
  });
});

describe('查詢某設備在某日適用的合約', () => {
  test('起訖日當天都有涵蓋，前一天與後一天沒有；回傳合約與三個涵蓋開關', async () => {
    const w = await setup();
    const e1 = w.equipment[0]!;
    const contract = await createContract(w.owner, w, { equipmentIds: [e1.id], startOn: '2026-03-01', endOn: '2026-08-31' });

    const dates = ['2026-02-28', '2026-03-01', '2026-08-31', '2026-09-01'];
    const results = [];
    for (const date of dates) results.push(await coverageOf(w.counter, e1.id, date));

    expect(results[0]).toBeNull();
    expect(results[1]).toEqual({
      contractId: contract.id,
      customerId: w.customer.id,
      startOn: '2026-03-01',
      endOn: '2026-08-31',
      covers: { labor: true, parts: false, visitFee: true },
    });
    expect(results[2].contractId).toBe(contract.id);
    expect(results[3]).toBeNull();
  });

  test('續約前後的兩個日期各自對到當時的合約與條款；沒有合約的設備回 null', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const old = await createContract(w.owner, w, { equipmentIds: [e1.id] });
    const renewed = (await json(await w.owner.post(`/api/contracts/${old.id}/renew`, { startOn: '2027-01-01', endOn: '2027-12-31', coversParts: true })))
      .contract;

    const before = await coverageOf(w.counter, e1.id, '2026-12-31');
    const after = await coverageOf(w.owner, e1.id, '2027-01-01');

    expect(before).toMatchObject({ contractId: old.id, covers: { labor: true, parts: false, visitFee: true } });
    expect(after).toMatchObject({ contractId: renewed.id, covers: { labor: true, parts: true, visitFee: true } });
    expect(await coverageOf(w.owner, e2.id, '2026-06-01')).toBeNull();
  });

  test('參數缺漏或格式錯誤 400', async () => {
    const w = await setup();
    const id = w.equipment[0]!.id;

    const statuses = [
      (await w.owner.get('/api/contracts/coverage')).status,
      (await w.owner.get(`/api/contracts/coverage?equipmentId=${id}`)).status,
      (await w.owner.get(`/api/contracts/coverage?equipmentId=${id}&date=2026-13-01`)).status,
      (await w.owner.get('/api/contracts/coverage?equipmentId=abc&date=2026-01-01')).status,
    ];

    expect(statuses).toEqual([400, 400, 400, 400]);
  });
});

describe('設備換到其他客戶', () => {
  const movedTo = async (w: World, equipmentId: string, siteId: string) =>
    h.admin`UPDATE equipment SET site_id = ${siteId} WHERE id = ${equipmentId}`;

  const endOnMove = (w: World, equipmentId: string, newCustomerId: string | null, movedOn: string) =>
    withProvider(h.sql, w.a.provider.id, (tx) =>
      endCoverageOnMove(tx, h.clock, { providerId: w.a.provider.id, accountId: w.a.owner.id }, { equipmentId, newCustomerId, movedOn }),
    );

  test('搬到別的客戶的據點：搬移日之前仍涵蓋，該日起不再涵蓋；同一份合約的其他設備不受影響', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    const contract = await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id] });
    const other = await createCustomer(w.counter, '另一家', '87654321');
    const otherSite = await createSite(w.counter, other.id, '他店');
    await movedTo(w, e1.id, otherSite.id);

    const ended = await endOnMove(w, e1.id, other.id, '2026-06-15');

    expect(ended).toEqual([contract.id]);
    expect((await coverageOf(w.owner, e1.id, '2026-06-14')).contractId).toBe(contract.id);
    expect(await coverageOf(w.owner, e1.id, '2026-06-15')).toBeNull();
    expect(await coverageOf(w.owner, e1.id, '2026-12-31')).toBeNull();
    expect((await coverageOf(w.owner, e2.id, '2026-12-31')).contractId).toBe(contract.id);
    expect((await json(await w.owner.get(`/api/contracts/${contract.id}`))).contract.equipment).toEqual(
      [e1, e2].map((e) => ({ equipmentId: e.id, movedOn: e.id === e1.id ? '2026-06-15' : null })).sort((a, b) => a.equipmentId.localeCompare(b.equipmentId)),
    );
    const log = await h.admin`SELECT action, target_id, before, after FROM operation_log WHERE action = 'contract.coverage_ended'`;
    expect(log).toHaveLength(1);
    expect(log[0].target_id).toBe(contract.id);
    expect(log[0].before).toEqual({ equipmentId: e1.id, movedOn: null });
    expect(log[0].after).toEqual({ equipmentId: e1.id, movedOn: '2026-06-15' });
  });

  test('搬到客戶待確認的據點也結束涵蓋；搬到同一客戶的另一個據點不影響涵蓋', async () => {
    const w = await setup();
    const [e1, e2] = w.equipment as [any, any, any];
    await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id] });
    const sameCustomerSite = await createSite(w.counter, w.customer.id, '分店');
    const pendingSite = await createSite(w.counter, null, '待確認店');
    await movedTo(w, e1.id, sameCustomerSite.id);
    await movedTo(w, e2.id, pendingSite.id);

    expect(await endOnMove(w, e1.id, w.customer.id, '2026-06-15')).toEqual([]);
    expect(await endOnMove(w, e2.id, null, '2026-06-15')).toHaveLength(1);

    expect((await coverageOf(w.owner, e1.id, '2026-09-01')).customerId).toBe(w.customer.id);
    expect(await coverageOf(w.owner, e2.id, '2026-09-01')).toBeNull();
  });

  test('搬移日之後，新客戶可以為這台設備簽新合約而不與舊合約重疊；舊合約之後改期間也不會恢復涵蓋', async () => {
    const w = await setup();
    const e1 = w.equipment[0]!;
    const old = await createContract(w.owner, w, { equipmentIds: [e1.id] });
    const other = await createCustomer(w.counter, '另一家', '87654321');
    const otherSite = await createSite(w.counter, other.id, '他店');
    await movedTo(w, e1.id, otherSite.id);
    await endOnMove(w, e1.id, other.id, '2026-06-15');

    const newContract = await created(
      await w.owner.post('/api/contracts', { customerId: other.id, equipmentIds: [e1.id], ...TERMS, startOn: '2026-06-15' }),
      '合約',
    );
    await w.owner.request('PATCH', `/api/contracts/${old.id}`, { endOn: '2027-12-31' });

    expect((await coverageOf(w.owner, e1.id, '2026-06-14')).contractId).toBe(old.id);
    expect((await coverageOf(w.owner, e1.id, '2026-06-15')).contractId).toBe(newContract.contract.id);
    expect((await coverageOf(w.owner, e1.id, '2027-06-01'))).toBeNull();
  });

  test('搬移日晚於合約結束日的舊合約不受影響；搬移日早於已記錄的搬移日時以較早者為準', async () => {
    const w = await setup();
    const e1 = w.equipment[0]!;
    const expired = await createContract(w.owner, w, { equipmentIds: [e1.id], startOn: '2025-01-01', endOn: '2025-12-31' });
    const current = await createContract(w.owner, w, { equipmentIds: [e1.id] });
    const other = await createCustomer(w.counter, '另一家', '87654321');
    await endOnMove(w, e1.id, other.id, '2026-09-01');
    await endOnMove(w, e1.id, other.id, '2026-07-01');

    expect((await json(await w.owner.get(`/api/contracts/${expired.id}`))).contract.equipment).toEqual([{ equipmentId: e1.id, movedOn: null }]);
    expect((await coverageOf(w.owner, e1.id, '2025-06-01')).contractId).toBe(expired.id);
    expect((await coverageOf(w.owner, e1.id, '2026-06-30')).contractId).toBe(current.id);
    expect(await coverageOf(w.owner, e1.id, '2026-07-01')).toBeNull();
  });
});

describe('據點改掛到另一個客戶', () => {
  test('據點上設備的涵蓋當天結束（前一天仍涵蓋）；改掛到客戶待確認同樣結束；只改名稱或改掛同一客戶不影響', async () => {
    const w = await setup();
    const [e1, e2, e3] = w.equipment as [any, any, any];
    const contract = await createContract(w.owner, w, { equipmentIds: [e1.id, e2.id] });
    const other = await createCustomer(w.counter, '另一家', '87654321');
    const second = await createSite(w.counter, w.customer.id, '分店');
    const movedSecond = await createEquipment(w.counter, second.id, w.category.id, 'Y-1');
    const secondContract = await createContract(w.owner, w, { equipmentIds: [movedSecond.id] });

    expect((await w.counter.request('PATCH', `/api/sites/${w.site.id}`, { name: '清水總店' })).status).toBe(200);
    expect((await w.counter.request('PATCH', `/api/sites/${w.site.id}`, { customerId: w.customer.id })).status).toBe(200);
    expect((await coverageOf(w.owner, e1.id, '2026-01-05')).contractId).toBe(contract.id);

    const res = await w.counter.request('PATCH', `/api/sites/${w.site.id}`, { customerId: other.id });

    expect(res.status).toBe(200);
    expect((await coverageOf(w.owner, e1.id, '2026-01-04')).contractId).toBe(contract.id);
    for (const id of [e1.id, e2.id, e3.id]) expect(await coverageOf(w.owner, id, '2026-01-05')).toBeNull();
    expect((await json(await w.owner.get(`/api/contracts/${contract.id}`))).contract.equipment.map((m: any) => m.movedOn)).toEqual(['2026-01-05', '2026-01-05']);
    const log = await h.admin`SELECT target_id FROM operation_log WHERE action = 'contract.coverage_ended' ORDER BY seq`;
    expect(log.map((row: any) => row.target_id)).toEqual([contract.id, contract.id]);

    expect((await w.counter.request('PATCH', `/api/sites/${second.id}`, { customerId: null })).status).toBe(200);
    expect(await coverageOf(w.owner, movedSecond.id, '2026-01-05')).toBeNull();
    expect((await coverageOf(w.owner, movedSecond.id, '2026-01-04')).contractId).toBe(secondContract.id);
  });
});

describe('權限與隔離', () => {
  test.each([
    ['櫃檯', ['counter']],
    ['技師', ['technician']],
    ['對帳人員', ['reconciler']],
  ])('%s 不能建立、修改或續約（403），合約維持原狀', async (_label, roles) => {
    const w = await setup();
    const contract = await createContract(w.owner, w);
    const other = await clientWithRoles(w.a.provider, roles);

    const responses = [
      await other.post('/api/contracts', { customerId: w.customer.id, equipmentIds: [w.equipment[1]!.id], ...TERMS }),
      await other.request('PATCH', `/api/contracts/${contract.id}`, { coversParts: true }),
      await other.post(`/api/contracts/${contract.id}/renew`, { startOn: '2027-01-01', endOn: '2027-12-31' }),
    ];

    expect(responses.map((r) => r.status)).toEqual([403, 403, 403]);
    expect((await json(await w.owner.get('/api/contracts'))).contracts).toEqual([contract]);
  });

  test('櫃檯與對帳人員可讀合約與涵蓋查詢，技師不行；沒登入一律 401', async () => {
    const w = await setup();
    const contract = await createContract(w.owner, w);
    const url = `/api/contracts/coverage?equipmentId=${w.equipment[0]!.id}&date=2026-06-01`;
    const reconciler = await clientWithRoles(w.a.provider, ['reconciler']);
    const technician = await clientWithRoles(w.a.provider, ['technician']);
    const anonymous = h.anonymous();

    const statuses = [
      (await w.counter.get('/api/contracts')).status,
      (await reconciler.get(`/api/contracts/${contract.id}`)).status,
      (await reconciler.get(url)).status,
      (await technician.get('/api/contracts')).status,
      (await technician.get(url)).status,
      (await anonymous.get('/api/contracts')).status,
      (await anonymous.post('/api/contracts', {})).status,
    ];

    expect(statuses).toEqual([200, 200, 200, 403, 403, 401, 401]);
  });

  test('B 維保商看不到、改不到 A 的合約，也不能用 A 的客戶或設備建立合約，涵蓋查詢回 null', async () => {
    const w = await setup();
    const contract = await createContract(w.owner, w);
    const b = await h.createProvider('B 冷凍');
    const bOwner = await h.signIn(b.owner);

    const probes = [
      await bOwner.get(`/api/contracts/${contract.id}`),
      await bOwner.request('PATCH', `/api/contracts/${contract.id}`, { coversParts: true }),
      await bOwner.post(`/api/contracts/${contract.id}/renew`, { startOn: '2027-01-01', endOn: '2027-12-31' }),
      await bOwner.post('/api/contracts', { customerId: w.customer.id, equipmentIds: [w.equipment[1]!.id], ...TERMS }),
    ];

    expect(probes.map((r) => r.status)).toEqual([404, 404, 404, 404]);
    expect((await json(await bOwner.get('/api/contracts'))).contracts).toEqual([]);
    expect(await coverageOf(bOwner, w.equipment[0]!.id, '2026-06-01')).toBeNull();
    expect((await json(await w.owner.get(`/api/contracts/${contract.id}`))).contract).toEqual(contract);
  });
});
