import { beforeEach, describe, expect, test } from 'bun:test';
import { withProvider } from '../../db/tenant';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { createCategory, createCustomer, createEquipment, createSite, created, setupProvider } from '../../../test/support/intake-fixtures';
import { startVisit } from '../../../test/support/visit-fixtures';
import { endCoverageOnMove } from '../contracts/service';
import { generateForAllProviders } from './generation';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();
const taipei = (date: string, time = '10:00') => new Date(`${date}T${time}:00+08:00`);
const at = (date: string, time?: string) => h.clock.set(taipei(date, time));

const ITEMS = [
  { name: '壓縮機運轉聲音正常', type: 'check', required: true },
  { name: '冷凍室溫度', type: 'number', required: true, unit: '°C', min: -30, max: -10 },
  { name: '備註', type: 'text', required: false },
  { name: '機體照片', type: 'photo', required: true },
];
const WITH_INDEX = ITEMS.map((item, index) => ({ ...item, index, result: null }));

/** 好食堂清水店三台設備；合約 2026 全年涵蓋前兩台（eq[0]、eq[1]）；已建好一份保養範本。 */
async function setup() {
  const a = await setupProvider(h);
  const tech = await h.signIn(a.technicianAccount);
  const strangerAccount = await h.createAccount(a.provider, { name: '周師傅', roles: ['technician'] });
  const stranger = await h.signIn(strangerAccount);
  const category = await createCategory(a.ownerClient, '冷凍櫃');
  const customer = await createCustomer(a.counter, '好食堂');
  const site = await createSite(a.counter, { name: '清水店', address: '清水路 1 號', customerId: customer.id });
  const eq: any[] = [];
  for (const model of ['X-1', 'X-2', 'X-3']) eq.push(await createEquipment(a.counter, site.id, category, { brand: '冰王', model }));
  const contract = (
    await created(
      await a.ownerClient.post('/api/contracts', {
        customerId: customer.id,
        equipmentIds: [eq[0].id, eq[1].id],
        startOn: '2026-01-01',
        endOn: '2026-12-31',
        coversLabor: true,
        coversParts: false,
        coversVisitFee: true,
      }),
    )
  ).contract;
  const template = (await created(await a.ownerClient.post('/api/maintenance/templates', { name: '冷凍櫃保養', items: ITEMS }))).template;
  await keepSessionsAlive();
  return { ...a, tech, stranger, customer, site, eq, contract, template };
}
type World = Awaited<ReturnType<typeof setup>>;

/** 測試會把時鐘撥到幾個月後，登入的 session（14 天）會先過期；這裡只延長測試用 session 的到期時間，不碰被測的規則。 */
const keepSessionsAlive = () => h.admin`UPDATE sessions SET expires_at = '2030-01-01T00:00:00Z'`;

const schedule = async (w: World, equipmentId: string, intervalMonths: number, startOn: string, endOn = '2026-12-31'): Promise<any> =>
  (
    await created(
      await w.ownerClient.post('/api/maintenance/schedules', {
        contractId: w.contract.id,
        templateId: w.template.id,
        equipmentIds: [equipmentId],
        intervalMonths,
        startOn,
        endOn,
      }),
    )
  ).schedule;

/** eq[0] 每 3 個月（1/1、4/1、7/1、10/1）、eq[1] 每月（2/1 起），兩者 4/1 同日到期。 */
async function bothSchedules(w: World) {
  await schedule(w, w.eq[0].id, 3, '2026-01-01');
  await schedule(w, w.eq[1].id, 1, '2026-02-01');
}

const generate = async (client: TestClient): Promise<any> => {
  const res = await client.post('/api/maintenance/generation');
  expect(res.status).toBe(200);
  return (await json(res)).generation;
};

const workOrdersOf = async (w: World): Promise<any[]> => (await json(await w.counter.get('/api/work-orders'))).workOrders;
const tasksOf = async (client: TestClient, workOrderId: string): Promise<any[]> =>
  (await json(await client.get(`/api/maintenance-tasks?workOrderId=${workOrderId}`))).tasks;

async function dispatch(w: World, workOrderId: string): Promise<void> {
  const res = await w.counter.request('PUT', `/api/work-orders/${workOrderId}/assignment`, { leadTechnicianId: w.technicianAccount.id });
  expect(res.status).toBe(200);
}

const putResults = (client: TestClient, taskId: string, results: unknown) => client.request('PUT', `/api/maintenance-tasks/${taskId}/results`, { results });

/** 4/1 到期的定保工單（兩台設備各一個任務）：已產生、已派給陳師傅。 */
async function generatedAndDispatched(w: World) {
  await bothSchedules(w);
  at('2026-03-20');
  const generation = await generate(w.ownerClient);
  const workOrderId = generation.workOrders[0].id;
  await dispatch(w, workOrderId);
  const tasks = await tasksOf(w.counter, workOrderId);
  return { generation, workOrderId, tasks, taskOf: (equipmentId: string) => tasks.find((t) => t.equipmentId === equipmentId) };
}

describe('每日產生定保任務與工單', () => {
  test('兩台設備不同週期：依注入時鐘各自在到期前 14 天內產生，同據點同到期日合併成一張工單並複製範本版本', async () => {
    const w = await setup();
    await bothSchedules(w);

    at('2026-02-20');
    const first = await generate(w.ownerClient);

    expect(first).toMatchObject({ today: '2026-02-20', through: '2026-03-06', tasksCreated: 1, skippedUncovered: 0 });
    expect(first.workOrders).toEqual([{ id: expect.any(String), number: 1, siteId: w.site.id, dueOn: '2026-03-01', created: true }]);
    const march = (await json(await w.counter.get(`/api/work-orders/${first.workOrders[0].id}`))).workOrder;
    expect(march).toMatchObject({
      kind: 'preventive',
      status: 'pending_dispatch',
      equipmentIds: [w.eq[1].id],
      site: { name: '清水店', address: '清水路 1 號' },
      customer: { id: w.customer.id, brandName: '好食堂' },
      reportedText: '定期保養（到期日 2026-03-01）',
      scheduledStart: '2026-02-28T16:00:00.000Z',
      scheduledEnd: '2026-03-01T16:00:00.000Z',
      sourceWorkOrderId: null,
    });

    at('2026-03-20');
    const second = await generate(w.ownerClient);

    expect(second).toMatchObject({ today: '2026-03-20', through: '2026-04-03', tasksCreated: 2 });
    expect(second.workOrders).toEqual([{ id: expect.any(String), number: 2, siteId: w.site.id, dueOn: '2026-04-01', created: true }]);
    const april = (await json(await w.counter.get(`/api/work-orders/${second.workOrders[0].id}`))).workOrder;
    expect(april.equipmentIds.sort()).toEqual([w.eq[0].id, w.eq[1].id].sort());
    const tasks = await tasksOf(w.counter, april.id);
    expect(tasks.map((t) => [t.equipmentId, t.dueOn, t.template.version, t.template.name])).toEqual([
      [w.eq[0].id, '2026-04-01', 1, '冷凍櫃保養'],
      [w.eq[1].id, '2026-04-01', 1, '冷凍櫃保養'],
    ]);
    expect(tasks[0].items).toEqual(WITH_INDEX);
    expect((await workOrdersOf(w)).map((x) => x.number).sort()).toEqual([1, 2]);
  });

  test('產生範圍：今天與第 14 天（台北日期）都含，更早與更晚的不產生', async () => {
    const w = await setup();
    await schedule(w, w.eq[1].id, 1, '2026-02-01');

    h.clock.set(new Date('2026-03-17T15:59:00Z')); // 台北 3/17 23:59：範圍到 3/31，4/1 還沒到
    expect((await generate(w.ownerClient)).tasksCreated).toBe(0);

    h.clock.set(new Date('2026-03-17T16:00:00Z')); // 台北 3/18 00:00：範圍到 4/1（第 14 天，含）
    expect(await generate(w.ownerClient)).toMatchObject({ today: '2026-03-18', through: '2026-04-01', tasksCreated: 1 });

    h.clock.set(new Date('2026-03-31T16:30:00Z')); // 台北 4/1 00:30：當天到期的也在範圍內（已產生過，不重複）
    expect((await generate(w.ownerClient)).tasksCreated).toBe(0);

    at('2026-04-02'); // 4/1 已過，5/1 在範圍外：過期的不補產生
    expect((await generate(w.ownerClient)).tasksCreated).toBe(0);
    expect(await workOrdersOf(w)).toHaveLength(1);
  });

  test('今天到期的任務會產生；每維保商的天數可設定', async () => {
    const w = await setup();
    await schedule(w, w.eq[1].id, 1, '2026-02-01');

    h.clock.set(new Date('2026-02-28T16:30:00Z')); // 台北 3/1 00:30
    expect(await generate(w.ownerClient)).toMatchObject({ today: '2026-03-01', tasksCreated: 1 });

    await h.admin`UPDATE providers SET maintenance_horizon_days = 60 WHERE id = ${w.provider.id}`;
    at('2026-03-20');
    expect(await generate(w.ownerClient)).toMatchObject({ through: '2026-05-19', tasksCreated: 2 }); // 4/1、5/1
  });

  test('重跑不產生重複任務，也不多開工單', async () => {
    const w = await setup();
    await bothSchedules(w);
    at('2026-03-20');

    const first = await generate(w.ownerClient);
    const again = await generate(w.ownerClient);
    at('2026-03-25');
    const later = await generate(w.ownerClient);

    expect(first.tasksCreated).toBe(2);
    expect([again.tasksCreated, again.workOrders]).toEqual([0, []]);
    expect([later.tasksCreated, later.workOrders]).toEqual([0, []]);
    expect(await workOrdersOf(w)).toHaveLength(1);
    expect(await tasksOf(w.counter, first.workOrders[0].id)).toHaveLength(2);
  });

  test('同時有兩個產生作業在跑，也只產生一份', async () => {
    const w = await setup();
    await bothSchedules(w);
    at('2026-03-20');

    const runs = await Promise.all([w.ownerClient.post('/api/maintenance/generation'), w.ownerClient.post('/api/maintenance/generation')]);

    expect(runs.map((r) => r.status)).toEqual([200, 200]);
    const [x, y] = (await Promise.all(runs.map(json))).map((r) => r.generation);
    expect([x.tasksCreated, y.tasksCreated].sort()).toEqual([0, 2]);
    expect(await workOrdersOf(w)).toHaveLength(1);
    const [{ count }] = await h.admin`SELECT count(*)::int AS count FROM maintenance_tasks`;
    expect(count).toBe(2);
  });

  test('被取消的定保工單不會被重新產生', async () => {
    const w = await setup();
    await bothSchedules(w);
    at('2026-03-20');
    const first = await generate(w.ownerClient);
    const workOrderId = first.workOrders[0].id;

    expect((await w.counter.post(`/api/work-orders/${workOrderId}/cancel`, { reason: '客戶說這季不用保養' })).status).toBe(200);
    const rerun = await generate(w.ownerClient);

    expect([rerun.tasksCreated, rerun.workOrders]).toEqual([0, []]);
    const orders = await workOrdersOf(w);
    expect(orders.map((o) => [o.id, o.status])).toEqual([[workOrderId, 'cancelled']]);
  });

  test('同一天稍後才新增的排程，併進同據點同到期日還沒到場的工單；已開始到場的工單不再併入', async () => {
    const w = await setup();
    await schedule(w, w.eq[1].id, 1, '2026-02-01');
    at('2026-03-20');
    const first = await generate(w.ownerClient);
    await schedule(w, w.eq[0].id, 3, '2026-01-01');

    const second = await generate(w.ownerClient);

    expect(second.tasksCreated).toBe(1);
    expect(second.workOrders).toEqual([{ id: first.workOrders[0].id, number: 1, siteId: w.site.id, dueOn: '2026-04-01', created: false }]);
    expect((await tasksOf(w.counter, first.workOrders[0].id)).map((t) => t.equipmentId).sort()).toEqual([w.eq[0].id, w.eq[1].id].sort());

    await dispatch(w, first.workOrders[0].id);
    await startVisit(w.tech, first.workOrders[0].id);
    await schedule(w, w.eq[0].id, 1, '2026-03-01'); // 4/1 又多一份排程，但原工單已到場
    const third = await generate(w.ownerClient);
    expect(third.workOrders).toEqual([{ id: expect.any(String), number: 2, siteId: w.site.id, dueOn: '2026-04-01', created: true }]);
  });

  test('任務複製的是建立當下的範本版本：之後修改範本不影響已產生的任務', async () => {
    const w = await setup();
    await bothSchedules(w);
    at('2026-03-20');
    const first = await generate(w.ownerClient);
    const extra = { name: '冷凝器清潔', type: 'check', required: true };
    await w.ownerClient.request('PATCH', `/api/maintenance/templates/${w.template.id}`, { items: [...ITEMS, extra] });

    at('2026-06-20');
    const next = await generate(w.ownerClient);

    const old = await tasksOf(w.counter, first.workOrders[0].id);
    const fresh = await tasksOf(w.counter, next.workOrders[0].id);
    expect(old.map((t) => [t.template.version, t.items.length])).toEqual([[1, 4], [1, 4]]);
    expect(fresh.map((t) => [t.dueOn, t.template.version, t.items.length])).toEqual([['2026-07-01', 2, 5], ['2026-07-01', 2, 5]]);
  });

  test('技師的今日指派從到期日當天才出現（約定時段是到期日）', async () => {
    const w = await setup();
    await bothSchedules(w);
    at('2026-03-20');
    const { workOrders } = await generate(w.ownerClient);
    await dispatch(w, workOrders[0].id);
    const mine = async () => (await json(await w.tech.get('/api/technician/work-orders'))).workOrders.map((o: any) => o.id);

    expect(await mine()).toEqual([]);
    at('2026-04-01', '08:00');
    expect(await mine()).toEqual([workOrders[0].id]);
  });

  test('只有負責人能觸發產生作業', async () => {
    const w = await setup();

    expect((await w.counter.post('/api/maintenance/generation')).status).toBe(403);
    expect((await w.tech.post('/api/maintenance/generation')).status).toBe(403);
    expect((await h.anonymous().post('/api/maintenance/generation')).status).toBe(401);
  });
});

describe('設備離開合約', () => {
  async function moveOut(w: World, equipmentId: string, movedOn: string): Promise<void> {
    const other = await createCustomer(w.counter, '別家');
    await withProvider(h.sql, w.provider.id, (tx) =>
      endCoverageOnMove(tx, h.clock, { providerId: w.provider.id, accountId: w.owner.id }, { equipmentId, newCustomerId: other.id, movedOn }),
    );
  }

  test('到期日當天已不在合約內的設備不產生任務；仍涵蓋的照常產生', async () => {
    const w = await setup();
    await bothSchedules(w);
    at('2026-03-10');
    await moveOut(w, w.eq[1].id, '2026-03-10');

    at('2026-03-20');
    const generation = await generate(w.ownerClient);

    expect(generation).toMatchObject({ tasksCreated: 1, skippedUncovered: 1 });
    const tasks = await tasksOf(w.counter, generation.workOrders[0].id);
    expect(tasks.map((t) => t.equipmentId)).toEqual([w.eq[0].id]);
  });

  test('搬離日在到期日之後：到期日當天還涵蓋，照常產生', async () => {
    const w = await setup();
    await schedule(w, w.eq[1].id, 1, '2026-02-01');
    await moveOut(w, w.eq[1].id, '2026-04-02');

    at('2026-03-20');

    expect((await generate(w.ownerClient)).tasksCreated).toBe(1);
  });

  test('已產生、還沒到場的工單：設備離開合約後顯示警示，取消後警示消失', async () => {
    const w = await setup();
    const { workOrderId, taskOf } = await generatedAndDispatched(w);
    expect((await json(await w.counter.get('/api/maintenance-tasks/warnings'))).warnings).toEqual([]);

    at('2026-03-25');
    await moveOut(w, w.eq[1].id, '2026-03-25');

    const warnings = (await json(await w.counter.get('/api/maintenance-tasks/warnings'))).warnings;
    expect(warnings).toEqual([
      {
        code: 'equipment_left_contract',
        taskId: taskOf(w.eq[1].id).id,
        workOrderId,
        workOrderNumber: 1,
        siteName: '清水店',
        equipmentId: w.eq[1].id,
        dueOn: '2026-04-01',
      },
    ]);
    const tasks = await tasksOf(w.tech, workOrderId);
    expect(tasks.map((t) => [t.equipmentId, t.warning])).toEqual([
      [w.eq[0].id, null],
      [w.eq[1].id, 'equipment_left_contract'],
    ]);

    await w.counter.post(`/api/work-orders/${workOrderId}/cancel`, { reason: '設備已離開合約' });
    expect((await json(await w.counter.get('/api/maintenance-tasks/warnings'))).warnings).toEqual([]);
    expect((await tasksOf(w.counter, workOrderId)).map((t) => t.warning)).toEqual([null, null]);
  });

  test('已經到場的工單不再警示；警示清單只有櫃檯與負責人能看', async () => {
    const w = await setup();
    const { workOrderId } = await generatedAndDispatched(w);
    at('2026-03-25');
    await moveOut(w, w.eq[1].id, '2026-03-25');
    expect((await json(await w.counter.get('/api/maintenance-tasks/warnings'))).warnings).toHaveLength(1);

    await startVisit(w.tech, workOrderId, '2026-03-26T10:00:00+08:00', null);

    expect((await json(await w.counter.get('/api/maintenance-tasks/warnings'))).warnings).toEqual([]);
    expect((await tasksOf(w.tech, workOrderId)).map((t) => t.warning)).toEqual([null, null]);
    expect((await w.tech.get('/api/maintenance-tasks/warnings')).status).toBe(403);
    expect((await w.ownerClient.get('/api/maintenance-tasks/warnings')).status).toBe(200);
  });
});

describe('逐項填寫與自動標異常', () => {
  const tempResult = async (w: World, taskId: string, value: unknown) => {
    const res = await putResults(w.tech, taskId, [{ index: 1, value }]);
    expect(res.status).toBe(200);
    return (await json(res)).task;
  };

  test('數值超出合理範圍自動標異常，剛好等於下限或上限不算', async () => {
    const w = await setup();
    const { taskOf } = await generatedAndDispatched(w);
    const task = taskOf(w.eq[0].id);

    const cases: [number, boolean][] = [
      [-5, true],
      [-9.99, true],
      [-10, false],
      [-20, false],
      [-30, false],
      [-30.01, true],
      [-31, true],
    ];
    for (const [value, abnormal] of cases) {
      const updated = await tempResult(w, task.id, value);
      expect([value, updated.items[1].result.value, updated.items[1].result.abnormal, updated.abnormal]).toEqual([value, value, abnormal, abnormal]);
    }
  });

  test('四種項目類型各自驗證；重記同一項覆寫，重送結果相同', async () => {
    const w = await setup();
    const { taskOf } = await generatedAndDispatched(w);
    const task = taskOf(w.eq[0].id);
    const photoId = crypto.randomUUID();
    expect((await w.tech.upload('PUT', `/api/files/${photoId}`, new Uint8Array([1, 2, 3]), 'image/png')).status).toBe(201);
    const body = [
      { index: 0, value: true },
      { index: 1, value: -18.5 },
      { index: 2, value: '  噪音稍大  ' },
      { index: 3, value: [photoId, photoId] },
    ];

    const first = await putResults(w.tech, task.id, body);
    const resent = await putResults(w.tech, task.id, body);

    expect(first.status).toBe(200);
    const done = (await json(first)).task;
    expect(done.items.map((i: any) => [i.index, i.result.value, i.result.abnormal])).toEqual([
      [0, true, false],
      [1, -18.5, false],
      [2, '噪音稍大', false],
      [3, [photoId], false],
    ]);
    expect(done.items[0].result.recordedBy).toBe(w.technicianAccount.id);
    expect((await json(resent)).task.items.map((i: any) => i.result.value)).toEqual([true, -18.5, '噪音稍大', [photoId]]);

    await tempResult(w, task.id, -5);
    expect((await tasksOf(w.counter, task.workOrderId)).find((t) => t.id === task.id).abnormal).toBe(true);
    await tempResult(w, task.id, -18);
    expect((await tasksOf(w.counter, task.workOrderId)).find((t) => t.id === task.id).abnormal).toBe(false);
  });

  test('無效的填寫整批不寫入', async () => {
    const w = await setup();
    const { taskOf } = await generatedAndDispatched(w);
    const task = taskOf(w.eq[0].id);
    const unknownPhoto = crypto.randomUUID();
    const attempts: [unknown, number, object][] = [
      [[{ index: 1, value: '冷' }], 400, { error: 'invalid_result', index: 1 }],
      [[{ index: 0, value: 'yes' }], 400, { error: 'invalid_result', index: 0 }],
      [[{ index: 2, value: '   ' }], 400, { error: 'invalid_result', index: 2 }],
      [[{ index: 3, value: [] }], 400, { error: 'invalid_result', index: 3 }],
      [[{ index: 9, value: true }], 400, { error: 'invalid_result', index: 9 }],
      [[{ index: 1 }], 400, { error: 'invalid_result', index: 1 }],
      [[{ index: 3, value: [unknownPhoto] }], 404, { error: 'photo_not_found' }],
      [[{ index: 0, value: true }, { index: 1, value: 'x' }], 400, { error: 'invalid_result', index: 1 }],
      [[], 400, { error: 'invalid_request' }],
      [[{ index: 0, value: true }, { index: 0, value: false }], 400, { error: 'invalid_request' }],
    ];

    for (const [results, status, error] of attempts) {
      const res = await putResults(w.tech, task.id, results);
      expect([res.status, await json(res)]).toEqual([status, error]);
    }
    expect((await tasksOf(w.counter, task.workOrderId)).flatMap((t) => t.items.map((i: any) => i.result))).toEqual(Array(8).fill(null));
  });

  test('只有被指派到這張工單的技師能填；其他角色與別家都不行；已結束的工單不能再填', async () => {
    const w = await setup();
    const { workOrderId, taskOf } = await generatedAndDispatched(w);
    const task = taskOf(w.eq[0].id);
    const body = [{ index: 0, value: true }];
    const other = await setup2();

    const stranger = await putResults(w.stranger, task.id, body);
    const counter = await putResults(w.counter, task.id, body);
    const anonymous = await putResults(h.anonymous(), task.id, body);
    const otherProvider = await putResults(other.ownerClient, task.id, body);
    const unknown = await putResults(w.tech, crypto.randomUUID(), body);
    const notUuid = await putResults(w.tech, 'nope', body);

    expect([stranger.status, await json(stranger)]).toEqual([403, { error: 'not_assigned' }]);
    expect([counter.status, await json(counter)]).toEqual([403, { error: 'forbidden' }]);
    expect(anonymous.status).toBe(401);
    expect([otherProvider.status, await json(otherProvider)]).toEqual([404, { error: 'task_not_found' }]);
    expect([unknown.status, notUuid.status]).toEqual([404, 404]);

    await w.counter.post(`/api/work-orders/${workOrderId}/cancel`, { reason: '不做了' });
    const closed = await putResults(w.tech, task.id, body);
    expect([closed.status, await json(closed)]).toEqual([409, { error: 'work_order_closed' }]);
  });

  test('讀取任務：被指派的技師與櫃檯可讀，沒被指派的技師與別家不行', async () => {
    const w = await setup();
    const { workOrderId } = await generatedAndDispatched(w);
    const other = await setup2();
    const url = `/api/maintenance-tasks?workOrderId=${workOrderId}`;

    expect((await w.tech.get(url)).status).toBe(200);
    expect((await w.counter.get(url)).status).toBe(200);
    const stranger = await w.stranger.get(url);
    expect([stranger.status, await json(stranger)]).toEqual([403, { error: 'not_assigned' }]);
    const otherProvider = await other.ownerClient.get(url);
    expect([otherProvider.status, await json(otherProvider)]).toEqual([404, { error: 'work_order_not_found' }]);
    expect((await w.counter.get('/api/maintenance-tasks')).status).toBe(400);
  });
});

/** 第二家維保商（別家）。 */
async function setup2() {
  const other = await setupProvider(h, 'B 冷凍');
  await keepSessionsAlive();
  return other;
}

describe('從異常另開急修工單', () => {
  async function abnormalTask(w: World) {
    const scenario = await generatedAndDispatched(w);
    const task = scenario.taskOf(w.eq[0].id);
    expect((await putResults(w.tech, task.id, [{ index: 1, value: -5 }])).status).toBe(200);
    return { ...scenario, task };
  }

  const open = (client: TestClient, taskId: string, body: object = {}) => client.post(`/api/maintenance-tasks/${taskId}/emergency-work-order`, body);

  test('開出的急修工單記來源工單、帶這台設備與據點，並寫操作紀錄', async () => {
    const w = await setup();
    const { workOrderId, task } = await abnormalTask(w);

    const res = await open(w.counter, task.id);

    expect(res.status).toBe(201);
    const { workOrder } = await json(res);
    expect(workOrder).toMatchObject({
      kind: 'emergency',
      status: 'pending_dispatch',
      siteId: w.site.id,
      equipmentIds: [w.eq[0].id],
      sourceWorkOrderId: workOrderId,
      reportedText: '定保異常（來源工單 #1）：冷凍室溫度 -5 °C（合理範圍 -30～-10 °C）',
      customer: { brandName: '好食堂' },
    });
    const fetched = (await json(await w.counter.get(`/api/work-orders/${workOrder.id}`))).workOrder;
    expect(fetched.sourceWorkOrderId).toBe(workOrderId);
    expect((await tasksOf(w.counter, workOrderId)).find((t) => t.id === task.id).followUpWorkOrderId).toBe(workOrder.id);
    const log = (await json(await w.ownerClient.get('/api/operation-log'))).entries.find((e: any) => e.targetId === workOrder.id);
    expect(log).toMatchObject({
      action: 'work_order.created',
      actorAccountId: w.counterAccount.id,
      after: { kind: 'emergency', sourceWorkOrderId: workOrderId, maintenanceTaskId: task.id, equipmentIds: [w.eq[0].id] },
    });
  });

  test('可自訂報修原話；每個任務最多開一張，並行重複也只有一張', async () => {
    const w = await setup();
    const { task } = await abnormalTask(w);

    const texts = ['壓縮機溫度偏高，請盡快', '重複'];
    const runs = await Promise.all(texts.map((reportedText) => open(w.counter, task.id, { reportedText })));

    expect(runs.map((r) => r.status).sort()).toEqual([201, 409]);
    const winnerIndex = runs.findIndex((r) => r.status === 201);
    const winner = await json(runs[winnerIndex]!);
    const loser = await json(runs[1 - winnerIndex]!);
    expect(loser).toEqual({ error: 'follow_up_exists', workOrderId: winner.workOrder.id });
    expect(winner.workOrder.reportedText).toBe(texts[winnerIndex]!);
    const emergencies = (await workOrdersOf(w)).filter((o) => o.kind === 'emergency');
    expect(emergencies).toHaveLength(1);
  });

  test('沒有異常結果的任務不能開；其他角色不能開；別家看不到任務', async () => {
    const w = await setup();
    const { task, taskOf } = await abnormalTask(w);
    const normal = taskOf(w.eq[1].id);
    await putResults(w.tech, normal.id, [{ index: 1, value: -20 }]);
    const other = await setup2();

    const none = await open(w.counter, normal.id);
    const tech = await open(w.tech, task.id);
    const otherProvider = await open(other.ownerClient, task.id);
    const unknown = await open(w.counter, crypto.randomUUID());

    expect([none.status, await json(none)]).toEqual([409, { error: 'no_abnormal_result' }]);
    expect(tech.status).toBe(403);
    expect(otherProvider.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect((await workOrdersOf(w)).filter((o) => o.kind === 'emergency')).toEqual([]);
  });

  test('來源工單已完工也能開（完工後才發現異常）', async () => {
    const w = await setup();
    const { workOrderId, task } = await abnormalTask(w);
    await w.counter.post(`/api/work-orders/${workOrderId}/cancel`, { reason: '改期' });

    const res = await open(w.counter, task.id);

    expect(res.status).toBe(201);
    expect((await json(res)).workOrder.sourceWorkOrderId).toBe(workOrderId);
  });
});

describe('租戶隔離與全維保商作業', () => {
  test('每日作業替每家維保商各自產生，互不干擾', async () => {
    const w = await setup();
    await bothSchedules(w);
    const other = await setup2();
    at('2026-03-20');

    const outcomes = await generateForAllProviders({ admin: h.admin, app: h.sql }, h.clock);

    expect(outcomes.map((o) => [o.providerId, o.result?.tasksCreated, o.error]).sort()).toEqual(
      [
        [w.provider.id, 2, undefined],
        [other.provider.id, 0, undefined],
      ].sort(),
    );
    expect(await workOrdersOf(w)).toHaveLength(1);
    expect((await json(await other.counter.get('/api/work-orders'))).workOrders).toEqual([]);
    expect((await generateForAllProviders({ admin: h.admin, app: h.sql }, h.clock)).map((o) => o.result?.tasksCreated)).toEqual([0, 0]);
  });
});

describe('設備合併', () => {
  test('被合併設備的任務改指向保留的設備；同排程同到期日已有保留設備的任務時，被合併的那筆連同結果捨棄', async () => {
    const w = await setup();
    // 同一個排程涵蓋 eq[0]、eq[1]：4/1 兩台各一個任務。
    await created(
      await w.ownerClient.post('/api/maintenance/schedules', {
        contractId: w.contract.id,
        templateId: w.template.id,
        equipmentIds: [w.eq[0].id, w.eq[1].id],
        intervalMonths: 3,
        startOn: '2026-01-01',
        endOn: '2026-12-31',
      }),
    );
    at('2026-03-20');
    const { workOrders } = await generate(w.ownerClient);
    await dispatch(w, workOrders[0].id);
    const tasks = await tasksOf(w.counter, workOrders[0].id);
    const dropped = tasks.find((t) => t.equipmentId === w.eq[1].id);
    expect((await putResults(w.tech, dropped.id, [{ index: 1, value: -5 }])).status).toBe(200);

    const res = await w.counter.post(`/api/equipment/${w.eq[0].id}/merge`, { duplicateId: w.eq[1].id });

    expect(res.status).toBe(200);
    const after = await tasksOf(w.counter, workOrders[0].id);
    expect(after.map((t) => t.equipmentId)).toEqual([w.eq[0].id]);
    const log = (await json(await w.ownerClient.get('/api/operation-log'))).entries.find((e: any) => e.action === 'equipment.merged');
    expect(log.after.moved).toMatchObject({ maintenanceTasks: 0, maintenanceTasksDropped: 1 });
    expect(await h.admin`SELECT 1 FROM maintenance_task_results`).toEqual([]);
  });

  test('保留的設備沒有同一天的任務時，被合併設備的任務改掛到保留的設備', async () => {
    const w = await setup();
    await schedule(w, w.eq[1].id, 1, '2026-02-01');
    at('2026-03-20');
    const { workOrders } = await generate(w.ownerClient);

    const res = await w.counter.post(`/api/equipment/${w.eq[2].id}/merge`, { duplicateId: w.eq[1].id });

    expect(res.status).toBe(200);
    expect((await tasksOf(w.counter, workOrders[0].id)).map((t) => t.equipmentId)).toEqual([w.eq[2].id]);
  });
});
