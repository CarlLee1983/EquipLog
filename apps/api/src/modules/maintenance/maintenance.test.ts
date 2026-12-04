import { beforeEach, describe, expect, test } from 'bun:test';
import { withProvider } from '../../db/tenant';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { endCoverageOnMove } from '../contracts/service';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();

async function created(res: Response, what: string): Promise<any> {
  if (res.status !== 201) throw new Error(`測試建立${what}失敗：${res.status} ${await res.text()}`);
  return json(res);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ITEMS = [
  { name: '壓縮機運轉聲音正常', type: 'check', required: true },
  { name: '冷凍室溫度', type: 'number', required: true, unit: '°C', min: -30, max: -10 },
  { name: '備註', type: 'text', required: false },
  { name: '機體照片', type: 'photo', required: true },
];

const template = (overrides: Record<string, unknown> = {}) => ({ name: '冷凍櫃季保養', items: ITEMS, ...overrides });

/** A 維保商：負責人與各角色、客戶的據點內三台設備，合約 2026 全年涵蓋其中兩台。 */
async function setup() {
  const a = await h.createProvider('A 冷凍');
  const owner = await h.signIn(a.owner);
  const counter = await h.signIn(await h.createAccount(a.provider, { roles: ['counter'] }));
  const category = (await created(await owner.post('/api/equipment-categories', { name: '冷凍櫃' }), '種類')).category;
  const customer = (await created(await counter.post('/api/customers', { brandName: '好食堂', taxId: '12345678' }), '客戶')).customer;
  const site = (await created(await counter.post('/api/sites', { name: '清水店', address: '清水路 1 號', customerId: customer.id }), '據點')).site;
  const equipment: any[] = [];
  for (const model of ['X-1', 'X-2', 'X-3']) {
    equipment.push((await created(await counter.post('/api/equipment', { siteId: site.id, categoryId: category.id, brand: '冰王', model }), '設備')).equipment);
  }
  const contract = (
    await created(
      await owner.post('/api/contracts', {
        customerId: customer.id,
        equipmentIds: [equipment[0].id, equipment[1].id],
        startOn: '2026-01-01',
        endOn: '2026-12-31',
        coversLabor: true,
        coversParts: false,
        coversVisitFee: true,
      }),
      '合約',
    )
  ).contract;
  return { a, owner, counter, customer, site, equipment, contract };
}

type World = Awaited<ReturnType<typeof setup>>;

const createTemplate = async (client: TestClient, body = template()): Promise<any> =>
  (await created(await client.post('/api/maintenance/templates', body), '範本')).template;

const scheduleBody = (w: World, templateId: string, overrides: Record<string, unknown> = {}) => ({
  contractId: w.contract.id,
  templateId,
  equipmentIds: [w.equipment[0].id],
  intervalMonths: 3,
  startOn: '2026-01-01',
  endOn: '2026-12-31',
  ...overrides,
});

const createSchedule = async (w: World, templateId: string, overrides: Record<string, unknown> = {}): Promise<any> =>
  (await created(await w.owner.post('/api/maintenance/schedules', scheduleBody(w, templateId, overrides)), '排程')).schedule;

const dueDatesOf = async (client: TestClient, scheduleId: string, query = ''): Promise<string[]> =>
  (await json(await client.get(`/api/maintenance/schedules/${scheduleId}/due-dates${query}`))).dueDates;

describe('保養範本', () => {
  test('負責人建立範本（勾選、數值含單位與範圍、文字、照片，各自必填與否），是第 1 版', async () => {
    const w = await setup();

    const res = await w.owner.post('/api/maintenance/templates', template());

    expect(res.status).toBe(201);
    const { template: tpl } = await json(res);
    expect(tpl).toMatchObject({ name: '冷凍櫃季保養', version: 1, items: ITEMS });
    expect(tpl.versions.map((v: any) => v.version)).toEqual([1]);
    expect((await json(await w.owner.get(`/api/maintenance/templates/${tpl.id}`))).template).toEqual(tpl);
    const listed = (await json(await w.owner.get('/api/maintenance/templates'))).templates;
    expect(listed).toEqual([{ id: tpl.id, version: 1, name: '冷凍櫃季保養', items: ITEMS, createdAt: tpl.createdAt }]);
  });

  test('修改項目產生新版本，舊版本內容原封保留；目前版本是最新的', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const newItems = [...ITEMS, { name: '冷凝器清潔', type: 'check', required: true }];

    const res = await w.owner.request('PATCH', `/api/maintenance/templates/${tpl.id}`, { items: newItems });

    expect(res.status).toBe(200);
    const revised = (await json(res)).template;
    expect(revised).toMatchObject({ id: tpl.id, name: '冷凍櫃季保養', version: 2, items: newItems });
    expect(revised.versions.map((v: any) => [v.version, v.items.length])).toEqual([
      [1, 4],
      [2, 5],
    ]);
    expect(revised.versions[0].items).toEqual(ITEMS);
    expect((await json(await w.owner.get('/api/maintenance/templates'))).templates.map((t: any) => [t.id, t.version])).toEqual([[tpl.id, 2]]);
  });

  test('只改名稱也產生新版本；內容沒有實際變更就不產生版本也不留紀錄', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    const renamed = (await json(await w.owner.request('PATCH', `/api/maintenance/templates/${tpl.id}`, { name: '冷凍櫃月保養' }))).template;
    const same = (await json(await w.owner.request('PATCH', `/api/maintenance/templates/${tpl.id}`, { name: '冷凍櫃月保養', items: ITEMS }))).template;

    expect(renamed.version).toBe(2);
    expect(renamed.versions.map((v: any) => v.name)).toEqual(['冷凍櫃季保養', '冷凍櫃月保養']);
    expect(same.version).toBe(2);
    expect(same.versions).toHaveLength(2);
    const log = (await json(await w.owner.get('/api/operation-log'))).entries.filter((e: any) => e.targetId === tpl.id);
    expect(log.map((e: any) => e.action)).toEqual(['maintenance_template.updated', 'maintenance_template.created']);
  });

  test('並行的兩次修改排隊成連續的版本，不會互相覆蓋或撞版本號', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    const [r1, r2] = await Promise.all([
      w.owner.request('PATCH', `/api/maintenance/templates/${tpl.id}`, { name: '甲' }),
      w.owner.request('PATCH', `/api/maintenance/templates/${tpl.id}`, { name: '乙' }),
    ]);

    expect([r1.status, r2.status]).toEqual([200, 200]);
    const final = (await json(await w.owner.get(`/api/maintenance/templates/${tpl.id}`))).template;
    expect(final.versions.map((v: any) => v.version)).toEqual([1, 2, 3]);
    expect(final.versions.slice(1).map((v: any) => v.name).sort()).toEqual(['乙', '甲']);
  });

  test('版本只增不刪：連擁有者連線也不能改或刪舊版本', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    await expect(h.admin`UPDATE maintenance_template_versions SET name = '偷改' WHERE template_id = ${tpl.id}`).rejects.toThrow();
    await expect(h.admin`DELETE FROM maintenance_template_versions WHERE template_id = ${tpl.id}`).rejects.toThrow();
    await expect(
      withProvider(h.sql, w.a.provider.id, (tx) => tx`DELETE FROM maintenance_template_versions WHERE template_id = ${tpl.id}`),
    ).rejects.toThrow();
    expect((await json(await w.owner.get(`/api/maintenance/templates/${tpl.id}`))).template.versions).toHaveLength(1);
  });

  test.each([
    ['沒有項目', { items: [] }],
    ['名稱空白', { name: '  ' }],
    ['項目名稱空白', { items: [{ name: ' ', type: 'check', required: true }] }],
    ['未知類型', { items: [{ name: 'x', type: 'signature', required: true }] }],
    ['缺 required', { items: [{ name: 'x', type: 'check' }] }],
    ['數值缺單位', { items: [{ name: 't', type: 'number', required: true, min: 0, max: 1 }] }],
    ['數值缺合理範圍', { items: [{ name: 't', type: 'number', required: true, unit: '°C' }] }],
    ['數值最小值大於最大值', { items: [{ name: 't', type: 'number', required: true, unit: '°C', min: 5, max: 1 }] }],
    ['勾選項目帶單位', { items: [{ name: 'x', type: 'check', required: true, unit: '°C' }] }],
  ])('建立範本被拒：%s → 400 invalid_request', async (_name, overrides) => {
    const w = await setup();

    const res = await w.owner.post('/api/maintenance/templates', template(overrides));

    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_request' });
    expect((await json(await w.owner.get('/api/maintenance/templates'))).templates).toEqual([]);
  });

  test('修改時違反項目規則同樣被拒，版本不變', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    const res = await w.owner.request('PATCH', `/api/maintenance/templates/${tpl.id}`, { items: [{ name: 't', type: 'number', required: true, unit: '°C' }] });

    expect(res.status).toBe(400);
    expect((await json(await w.owner.get(`/api/maintenance/templates/${tpl.id}`))).template.version).toBe(1);
  });

  test('不存在或格式不對的範本 id → 404 template_not_found', async () => {
    const w = await setup();

    for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      const get = await w.owner.get(`/api/maintenance/templates/${id}`);
      expect([get.status, await json(get)]).toEqual([404, { error: 'template_not_found' }]);
      const patch = await w.owner.request('PATCH', `/api/maintenance/templates/${id}`, { name: 'x' });
      expect(patch.status).toBe(404);
    }
  });
});

describe('排程', () => {
  test('負責人在合約下建立排程：合約內的設備、範本、每 3 個月、起始日；之後查得到', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    const res = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id, { equipmentIds: [w.equipment[1].id, w.equipment[0].id] }));

    expect(res.status).toBe(201);
    const { schedule } = await json(res);
    expect(schedule).toMatchObject({
      contractId: w.contract.id,
      templateId: tpl.id,
      intervalMonths: 3,
      startOn: '2026-01-01',
      endOn: '2026-12-31',
      equipmentIds: [w.equipment[0].id, w.equipment[1].id].sort(),
    });
    expect((await json(await w.owner.get(`/api/maintenance/schedules/${schedule.id}`))).schedule).toEqual(schedule);
    expect((await json(await w.owner.get('/api/maintenance/schedules'))).schedules).toEqual([schedule]);
    expect((await json(await w.owner.get(`/api/maintenance/schedules?contractId=${w.contract.id}`))).schedules).toEqual([schedule]);
    expect((await json(await w.owner.get('/api/maintenance/schedules?contractId=00000000-0000-4000-8000-000000000000'))).schedules).toEqual([]);
  });

  test('期間剛好等於合約期間可以存檔', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    const res = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id, { startOn: '2026-01-01', endOn: '2026-12-31' }));

    expect(res.status).toBe(201);
  });

  test.each([
    ['開始日早於合約', { startOn: '2025-12-31' }],
    ['結束日晚於合約', { endOn: '2027-01-01' }],
    ['整段在合約之後', { startOn: '2027-02-01', endOn: '2027-12-31' }],
  ])('期間超出合約：%s → 409 period_outside_contract，不存檔', async (_name, overrides) => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    const res = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id, overrides));

    expect([res.status, await json(res)]).toEqual([409, { error: 'period_outside_contract' }]);
    expect((await json(await w.owner.get('/api/maintenance/schedules'))).schedules).toEqual([]);
  });

  test('選了不在該合約內的設備 → 409 equipment_not_in_contract 並列出設備，整筆不存檔', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const outside = w.equipment[2].id; // 同客戶、同據點，但不在合約清單
    const missing = '00000000-0000-4000-8000-000000000000';

    const res = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id, { equipmentIds: [w.equipment[0].id, outside, missing] }));

    expect([res.status, await json(res)]).toEqual([409, { error: 'equipment_not_in_contract', equipmentIds: [outside, missing].sort() }]);
    expect((await json(await w.owner.get('/api/maintenance/schedules'))).schedules).toEqual([]);
  });

  test('設備已因換客戶在期間中途結束涵蓋 → 合約沒有涵蓋整段期間，409 equipment_not_in_contract', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const other = (await created(await w.counter.post('/api/customers', { brandName: '別家', taxId: '87654321' }), '客戶')).customer;
    await withProvider(h.sql, w.a.provider.id, (tx) =>
      endCoverageOnMove(tx, h.clock, { providerId: w.a.provider.id, accountId: w.a.owner.id }, { equipmentId: w.equipment[0].id, newCustomerId: other.id, movedOn: '2026-07-01' }),
    );

    const whole = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id));
    const untilBeforeMove = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id, { endOn: '2026-06-30' }));

    expect([whole.status, await json(whole)]).toEqual([409, { error: 'equipment_not_in_contract', equipmentIds: [w.equipment[0].id] }]);
    expect(untilBeforeMove.status).toBe(201);
  });

  test('別家維保商的合約、範本看不到：404', async () => {
    const w = await setup();
    const b = await h.createProvider('B 冷凍');
    const bOwner = await h.signIn(b.owner);
    const bTemplate = await createTemplate(bOwner);
    const aTemplate = await createTemplate(w.owner);

    const foreignTemplate = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, bTemplate.id));
    const foreignContract = await bOwner.post('/api/maintenance/schedules', scheduleBody(w, bTemplate.id));
    const foreignGet = await bOwner.get(`/api/maintenance/templates/${aTemplate.id}`);

    expect([foreignTemplate.status, await json(foreignTemplate)]).toEqual([404, { error: 'template_not_found' }]);
    expect([foreignContract.status, await json(foreignContract)]).toEqual([404, { error: 'contract_not_found' }]);
    expect(foreignGet.status).toBe(404);
    expect((await json(await bOwner.get('/api/maintenance/templates'))).templates.map((t: any) => t.id)).toEqual([bTemplate.id]);
  });

  test.each([
    ['結束日早於開始日', { startOn: '2026-06-01', endOn: '2026-05-31' }, 400, 'invalid_period'],
    ['不存在的日期', { startOn: '2026-02-30' }, 400, 'invalid_request'],
    ['週期 0 個月', { intervalMonths: 0 }, 400, 'invalid_request'],
    ['週期非整數', { intervalMonths: 1.5 }, 400, 'invalid_request'],
    ['沒有設備', { equipmentIds: [] }, 400, 'invalid_request'],
  ])('輸入不合：%s', async (_name, overrides, status, code) => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);

    const res = await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id, overrides));

    expect([res.status, await json(res)]).toEqual([status, { error: code }]);
  });

  test('並行：建排程時合約被鎖住，等合約改短之後才檢查，期間因此超出而被拒', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    let settled = false;
    let pending: Promise<Response> | undefined;

    await h.admin.begin(async (tx) => {
      await tx`SELECT id FROM contracts WHERE id = ${w.contract.id} FOR UPDATE`;
      pending = w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id)).finally(() => (settled = true));
      await sleep(400);
      expect(settled).toBe(false);
      await tx`UPDATE contracts SET end_on = '2026-06-30'::date WHERE id = ${w.contract.id}`;
      await tx`UPDATE contract_equipment SET coverage = daterange('2026-01-01', '2026-07-01') WHERE contract_id = ${w.contract.id}`;
    });

    const res = await pending!;
    expect([res.status, await json(res)]).toEqual([409, { error: 'period_outside_contract' }]);
  });
});

describe('合約事後修改不得留下超出合約的排程', () => {
  const patchContract = (w: World, body: Record<string, unknown>) => w.owner.request('PATCH', `/api/contracts/${w.contract.id}`, body);
  const contractOf = async (w: World) => (await json(await w.owner.get(`/api/contracts/${w.contract.id}`))).contract;

  test('縮短期間到排程結束日之前、或移除排程內的設備：409 schedules_outside_contract 帶排程識別碼，合約維持原狀', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const schedule = await createSchedule(w, tpl.id, { equipmentIds: [w.equipment[0].id] });
    const before = await contractOf(w);

    for (const body of [{ endOn: '2026-06-30' }, { startOn: '2026-02-01' }, { equipmentIds: [w.equipment[1].id] }]) {
      const res = await patchContract(w, body);
      expect([res.status, await json(res)]).toEqual([409, { error: 'schedules_outside_contract', scheduleIds: [schedule.id] }]);
    }

    expect(await contractOf(w)).toEqual(before);
    expect((await h.admin`SELECT 1 FROM operation_log WHERE action = 'contract.updated'`).length).toBe(0);
  });

  test('不影響排程的修改照常成功：延長期間、改涵蓋開關、移除排程沒用到的設備、加設備', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    await createSchedule(w, tpl.id, { equipmentIds: [w.equipment[0].id], startOn: '2026-01-01', endOn: '2026-09-30' });

    expect((await patchContract(w, { endOn: '2027-06-30', coversParts: true })).status).toBe(200);
    expect((await patchContract(w, { equipmentIds: [w.equipment[0].id, w.equipment[2].id] })).status).toBe(200);
    expect((await patchContract(w, { endOn: '2026-09-30' })).status).toBe(200);

    expect(await contractOf(w)).toMatchObject({ endOn: '2026-09-30', coversParts: true });
  });
});

describe('到期日', () => {
  test('固定日曆：起始日 1/31 每 1 個月，每個到期日都從起始日算，月底取月底', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const schedule = await createSchedule(w, tpl.id, { intervalMonths: 1, startOn: '2026-01-31', endOn: '2026-06-30' });

    expect(await dueDatesOf(w.owner, schedule.id, '?from=2026-01-01')).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
      '2026-05-31',
      '2026-06-30',
    ]);
  });

  test('預設只列未來（今天含）的到期日，不含已過的', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const schedule = await createSchedule(w, tpl.id); // 每 3 個月，2026-01-01 起；測試時鐘是 2026-01-05

    expect(await dueDatesOf(w.owner, schedule.id)).toEqual(['2026-04-01', '2026-07-01', '2026-10-01']);

    // 時鐘跳過 14 天 session 效期，每次改時鐘後重新登入。
    h.clock.set(new Date('2026-04-01T00:30:00+08:00'));
    expect(await dueDatesOf(await h.signIn(w.a.owner), schedule.id)).toEqual(['2026-04-01', '2026-07-01', '2026-10-01']);

    h.clock.set(new Date('2026-04-01T23:59:00+08:00'));
    expect(await dueDatesOf(await h.signIn(w.a.owner), schedule.id)).toEqual(['2026-04-01', '2026-07-01', '2026-10-01']);

    h.clock.set(new Date('2026-04-02T00:00:00+08:00'));
    expect(await dueDatesOf(await h.signIn(w.a.owner), schedule.id)).toEqual(['2026-07-01', '2026-10-01']);
  });

  test('排程結束日之後沒有到期日；結束日當天是到期日也算；可用 from、to 限縮範圍', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const schedule = await createSchedule(w, tpl.id, { intervalMonths: 6, startOn: '2026-01-01', endOn: '2026-07-01' });

    expect(await dueDatesOf(w.owner, schedule.id, '?from=2026-01-01')).toEqual(['2026-01-01', '2026-07-01']);
    expect(await dueDatesOf(w.owner, schedule.id, '?from=2026-01-02&to=2026-06-30')).toEqual([]);
    expect(await dueDatesOf(w.owner, schedule.id, '?from=2026-07-02')).toEqual([]);
    expect(await dueDatesOf(w.owner, schedule.id, '?from=2026-01-01&to=2026-02-01')).toEqual(['2026-01-01']);
  });

  test('不存在的排程 → 404 schedule_not_found；from 格式不對 → 400', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const schedule = await createSchedule(w, tpl.id);

    const missing = await w.owner.get('/api/maintenance/schedules/00000000-0000-4000-8000-000000000000/due-dates');
    const bad = await w.owner.get(`/api/maintenance/schedules/${schedule.id}/due-dates?from=2026-13-01`);

    expect([missing.status, await json(missing)]).toEqual([404, { error: 'schedule_not_found' }]);
    expect(bad.status).toBe(400);
  });
});

describe('權限與操作紀錄', () => {
  test('範本與排程限負責人：櫃檯、技師、對帳人員全部 403，未登入 401', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    const schedule = await createSchedule(w, tpl.id);
    const requests: [string, string, unknown?][] = [
      ['GET', '/api/maintenance/templates'],
      ['POST', '/api/maintenance/templates', template()],
      ['GET', `/api/maintenance/templates/${tpl.id}`],
      ['PATCH', `/api/maintenance/templates/${tpl.id}`, { name: '改' }],
      ['GET', '/api/maintenance/schedules'],
      ['POST', '/api/maintenance/schedules', scheduleBody(w, tpl.id)],
      ['GET', `/api/maintenance/schedules/${schedule.id}`],
      ['GET', `/api/maintenance/schedules/${schedule.id}/due-dates`],
    ];

    for (const roles of [['counter'], ['technician'], ['reconciler']]) {
      const client = await h.signIn(await h.createAccount(w.a.provider, { roles }));
      for (const [method, path, body] of requests) {
        expect([roles[0], method, path, (await client.request(method, path, body)).status]).toEqual([roles[0], method, path, 403]);
      }
    }
    for (const [method, path, body] of requests) {
      expect([method, path, (await h.anonymous().request(method, path, body)).status]).toEqual([method, path, 401]);
    }
    expect((await json(await w.owner.get(`/api/maintenance/templates/${tpl.id}`))).template.version).toBe(1);
    expect((await json(await w.owner.get('/api/maintenance/schedules'))).schedules).toHaveLength(1);
  });

  test('範本建立、修改與排程建立都進操作紀錄，帶前後內容', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    await w.owner.request('PATCH', `/api/maintenance/templates/${tpl.id}`, { name: '冷凍櫃月保養' });
    const schedule = await createSchedule(w, tpl.id, { equipmentIds: [w.equipment[1].id, w.equipment[0].id] });

    const entries = (await json(await w.owner.get('/api/operation-log'))).entries.filter((e: any) => e.action.startsWith('maintenance_'));

    expect(entries.map((e: any) => [e.action, e.targetType, e.targetId, e.actorAccountId])).toEqual([
      ['maintenance_schedule.created', 'maintenance_schedule', schedule.id, w.a.owner.id],
      ['maintenance_template.updated', 'maintenance_template', tpl.id, w.a.owner.id],
      ['maintenance_template.created', 'maintenance_template', tpl.id, w.a.owner.id],
    ]);
    expect(entries[0].before).toBeNull();
    expect(entries[0].after).toEqual({
      contractId: w.contract.id,
      templateId: tpl.id,
      equipmentIds: [w.equipment[0].id, w.equipment[1].id].sort(),
      intervalMonths: 3,
      startOn: '2026-01-01',
      endOn: '2026-12-31',
    });
    expect(entries[1].before).toEqual({ version: 1, name: '冷凍櫃季保養', items: ITEMS });
    expect(entries[1].after).toEqual({ version: 2, name: '冷凍櫃月保養', items: ITEMS });
    expect(entries[2].before).toBeNull();
    expect(entries[2].after).toEqual({ version: 1, name: '冷凍櫃季保養', items: ITEMS });
  });

  test('被拒的建立不留操作紀錄', async () => {
    const w = await setup();
    const tpl = await createTemplate(w.owner);
    await w.owner.post('/api/maintenance/schedules', scheduleBody(w, tpl.id, { endOn: '2027-01-01' }));

    const entries = (await json(await w.owner.get('/api/operation-log'))).entries;

    expect(entries.filter((e: any) => e.action === 'maintenance_schedule.created')).toEqual([]);
  });
});
