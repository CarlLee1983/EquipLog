import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { freezeAndSign, laborLine, partLine, runJob, seedBilling, visitFeeLine, type BillingWorld } from '../../../test/support/billing-fixtures';
import { createWorkOrder } from '../../../test/support/intake-fixtures';
import { withProvider } from '../../db/tenant';
import { lastBillableSheet } from '../service-sheets/service';
import { findWorkOrder } from '../work-orders/service';
import { regenerateBillingDetails } from './details';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();

const detailsOf = async (s: BillingWorld, workOrderId: string): Promise<any[]> =>
  (await json(await s.reconciler.get(`/api/billing/work-orders/${workOrderId}/details`))).details;

const allLines = (statement: any): any[] => statement.sites.flatMap((site: any) => site.lines);

async function draft(client: TestClient, customerId: string, month: string): Promise<any> {
  const res = await client.post('/api/billing/statements/draft', { customerId, month });
  if (res.status !== 200) throw new Error(`測試產生草稿失敗：${res.status} ${await res.text()}`);
  return (await json(res)).statement;
}

const mark = (client: TestClient, workOrderId: string, originalWorkOrderId: string) =>
  client.request('PUT', `/api/rework/work-orders/${workOrderId}`, { originalWorkOrderId });

const judge = (client: TestClient, workOrderId: string, body: Record<string, unknown>) =>
  client.post(`/api/rework/work-orders/${workOrderId}/judgement`, body);

async function operations(s: BillingWorld, action: string): Promise<any[]> {
  const { entries } = await json(await s.ownerClient.get('/api/operation-log'));
  return entries.filter((entry: any) => entry.action === action);
}

// 原工單 1/5 到場換壓縮機（價目表保固 90 天 → 保固到期 2026-04-05），1/20 完工。
async function seedOriginal() {
  const s = await seedBilling(h);
  const item = (await json(await s.ownerClient.post('/api/price-list', { kind: 'part', name: '壓縮機', unit: '個', unitPrice: 1800, warrantyDays: 90 }))).item;
  const original = await runJob(h, s, {
    quoteLines: [{ priceListItemId: item.id, quantity: 1 }],
    authorize: [0],
    visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]] }],
    completeAt: '2026-01-20T10:00:00+08:00',
  });
  return { s, item, original };
}

// 疑似回修的本工單：2/10 到場，用料 1,800、工資 2 小時 × 600 = 1,200，2/15 完工。
const followUp = (s: BillingWorld, extra: { authorize?: number[]; completeAt?: string | null; sign?: boolean } = {}) =>
  runJob(h, s, {
    quoteLines: [partLine('壓縮機', 1800, 1), laborLine(600, 2)],
    authorize: extra.authorize ?? [0, 1],
    visits: [{ day: '2026-02-10', parts: [['壓縮機', 1]], laborHours: 2 }],
    completeAt: extra.completeAt === null ? undefined : (extra.completeAt ?? '2026-02-15T10:00:00+08:00'),
    sign: extra.sign,
  });

describe('標記疑似回修並連到原工單', () => {
  test('櫃檯與被指派的技師都能標記，記一筆 rework.marked 操作紀錄；重複標記同一張原工單不重複記錄', async () => {
    const { s, original } = await seedOriginal();
    const counterOrder = await followUp(s);
    const res = await mark(s.counter, counterOrder.workOrder.id, original.workOrder.id);
    expect(res.status).toBe(200);
    expect((await json(res)).case).toMatchObject({
      workOrderId: counterOrder.workOrder.id,
      originalWorkOrderId: original.workOrder.id,
      verdict: null,
      reason: null,
    });
    expect((await mark(s.counter, counterOrder.workOrder.id, original.workOrder.id)).status).toBe(200);

    const techOrder = await followUp(s, { completeAt: '2026-02-16T10:00:00+08:00' });
    expect((await mark(s.lead, techOrder.workOrder.id, original.workOrder.id)).status).toBe(200);

    const logged = await operations(s, 'rework.marked');
    expect(logged.map((entry) => [entry.targetId, entry.actorAccountId])).toEqual([
      [techOrder.workOrder.id, s.technicianAccount.id],
      [counterOrder.workOrder.id, s.counterAccount.id],
    ]);
    expect(logged[1]).toMatchObject({ before: null, after: { originalWorkOrderId: original.workOrder.id, originalWorkOrderNumber: original.workOrder.number } });
  });

  test('沒被指派的技師 403 not_assigned、對帳人員 403 forbidden', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    s.stranger.cookie = (await h.signIn(s.strangerAccount)).cookie;

    const stranger = await mark(s.stranger, order.workOrder.id, original.workOrder.id);
    expect([stranger.status, (await json(stranger)).error]).toEqual([403, 'not_assigned']);
    const reconciler = await mark(s.reconciler, order.workOrder.id, original.workOrder.id);
    expect([reconciler.status, (await json(reconciler)).error]).toEqual([403, 'forbidden']);
    expect(await operations(s, 'rework.marked')).toEqual([]);
  });

  test('原工單必須存在且已完工、不能連到自己', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    const open = await createWorkOrder(s.counter, { siteId: s.site.id, leadTechnicianId: s.technicianAccount.id, equipmentIds: [s.bigFridge.id] });

    const codes = async (res: Response) => [res.status, (await json(res)).error];
    expect(await codes(await mark(s.counter, order.workOrder.id, open.id))).toEqual([409, 'original_not_completed']);
    expect(await codes(await mark(s.counter, order.workOrder.id, order.workOrder.id))).toEqual([409, 'same_work_order']);
    expect(await codes(await mark(s.counter, order.workOrder.id, crypto.randomUUID()))).toEqual([404, 'original_not_found']);
    expect(await codes(await mark(s.counter, crypto.randomUUID(), original.workOrder.id))).toEqual([404, 'work_order_not_found']);
    expect((await mark(s.counter, order.workOrder.id, 'not-a-uuid')).status).toBe(400);
  });

  test('未判定前可改連另一張原工單；判定後不能再標記', async () => {
    const { s, original } = await seedOriginal();
    const other = await followUp(s, { completeAt: '2026-02-12T10:00:00+08:00' });
    const order = await followUp(s, { completeAt: '2026-02-20T10:00:00+08:00' });
    await mark(s.counter, order.workOrder.id, original.workOrder.id);

    const relinked = await mark(s.counter, order.workOrder.id, other.workOrder.id);
    expect((await json(relinked)).case.originalWorkOrderId).toBe(other.workOrder.id);
    expect((await operations(s, 'rework.marked')).map((entry) => entry.before)).toEqual([{ originalWorkOrderId: original.workOrder.id }, null]);

    expect((await judge(s.ownerClient, order.workOrder.id, { verdict: 'regular', reason: '不同故障' })).status).toBe(200);
    const again = await mark(s.counter, order.workOrder.id, original.workOrder.id);
    expect([again.status, (await json(again)).error]).toEqual([409, 'rework_already_judged']);
  });
});

describe('未判定的疑似回修不進月結', () => {
  test('整張排除在月結外，列在月結待處理清單與負責人的待判定回修清單；判定後進月結', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);

    const statement = await draft(s.reconciler, s.customer.id, '2026-02');
    expect(allLines(statement)).toEqual([]);
    const pending = (await json(await s.reconciler.get('/api/billing/pending'))).workOrders;
    expect(pending).toMatchObject([{ workOrderId: order.workOrder.id, reasons: ['rework_pending'], unauthorizedItems: [] }]);

    const waiting = (await json(await s.ownerClient.get('/api/rework/pending'))).cases;
    expect(waiting).toEqual([
      {
        workOrderId: order.workOrder.id,
        workOrderNumber: order.workOrder.number,
        status: 'completed',
        siteName: '好食堂 清水店',
        originalWorkOrderId: original.workOrder.id,
        originalWorkOrderNumber: original.workOrder.number,
        markedAt: expect.any(String),
      },
    ]);

    expect((await judge(s.ownerClient, order.workOrder.id, { verdict: 'regular', reason: '不同零件故障' })).status).toBe(200);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-02')).map((line) => line.receivable)).toEqual([1800, 1200]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toEqual([]);
    expect((await json(await s.ownerClient.get('/api/rework/pending'))).cases).toEqual([]);
  });

  test('已列月結的明細不會因為之後才標記而改動：標記被拒絕 details_locked', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    const statement = await draft(s.reconciler, s.customer.id, '2026-02');
    expect((await s.reconciler.post(`/api/billing/statements/${statement.id}/confirm`, { contentHash: statement.contentHash })).status).toBe(200);

    const res = await mark(s.counter, order.workOrder.id, original.workOrder.id);
    expect([res.status, (await json(res)).error]).toEqual([409, 'details_locked']);
  });
});

describe('回修判定與月結確認共用工單列鎖', () => {
  const waitForLockWait = async (queryLike: string) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [waiting] = await h.admin`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${queryLike}`;
      if (waiting.n > 0) return;
      if (Date.now() > deadline) throw new Error(`沒有人在等鎖：${queryLike}`);
      await Bun.sleep(20);
    }
  };

  /** 在另一個交易持有 SQL 指定的列鎖，直到 release()；回傳「交易結束」的 promise。 */
  function holdLock(query: (tx: any) => Promise<unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const finished = h.admin.begin(async (tx) => {
      await query(tx);
      locked();
      await gate;
    });
    return { holding, release, finished };
  }

  test('重新判定進行中（持有工單列鎖）時，確認會等它，之後依新結論重算而回 statement_outdated，不會用舊的應收確認', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    expect((await judge(s.ownerClient, order.workOrder.id, { verdict: 'regular', reason: '不同零件故障' })).status).toBe(200);
    const seen = await draft(s.reconciler, s.customer.id, '2026-02');
    expect(seen.totalReceivable).toBe(3000);
    // 把判定卡在寫入結論：它已經鎖了工單列，等另一個交易放掉 rework_cases 那一列。
    const blocker = holdLock((tx) => tx`SELECT work_order_id FROM rework_cases WHERE work_order_id = ${order.workOrder.id} FOR UPDATE`);
    await blocker.holding;

    const judging = judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '改判保固內' });
    await waitForLockWait('%UPDATE rework_cases%');
    const confirming = s.reconciler.post(`/api/billing/statements/${seen.id}/confirm`, { contentHash: seen.contentHash });
    await waitForLockWait('%FROM work_orders%FOR UPDATE%');
    blocker.release();
    await blocker.finished;

    expect((await judging).status).toBe(200);
    const res = await confirming;
    expect([res.status, await json(res)]).toEqual([409, { error: 'statement_outdated' }]);
    expect((await json(await s.reconciler.get(`/api/billing/statements/${seen.id}`))).statement.status).toBe('draft');
    expect((await detailsOf(s, order.workOrder.id)).map((d) => d.receivable)).toEqual([0, 0]);
  });

  test('確認進行中（持有工單列鎖）時，判定會等它，之後看到明細已列月結而回 details_locked，結論與金額不變', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    expect((await judge(s.ownerClient, order.workOrder.id, { verdict: 'regular', reason: '不同零件故障' })).status).toBe(200);
    const seen = await draft(s.reconciler, s.customer.id, '2026-02');
    // 把確認卡在鎖定各列：它已經鎖了工單列，等另一個交易放掉計費明細那一列。
    const blocker = holdLock((tx) => tx`SELECT id FROM billing_details WHERE work_order_id = ${order.workOrder.id} FOR UPDATE`);
    await blocker.holding;

    const confirming = s.reconciler.post(`/api/billing/statements/${seen.id}/confirm`, { contentHash: seen.contentHash });
    await waitForLockWait('%UPDATE billing_details%');
    const judging = judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '改判保固內' });
    await waitForLockWait('%FROM work_orders%FOR UPDATE%');
    blocker.release();
    await blocker.finished;

    expect((await confirming).status).toBe(200);
    const res = await judging;
    expect([res.status, (await json(res)).error]).toEqual([409, 'details_locked']);
    expect((await detailsOf(s, order.workOrder.id)).map((d) => [d.receivable, d.status])).toEqual([[1800, 'billed'], [1200, 'billed']]);
  });
});

describe('回修判定', () => {
  test('只有負責人能判定與查看待判定清單與判定畫面', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    const body = { verdict: 'free', reason: '保固內' };

    for (const client of [s.counter, s.reconciler, s.lead]) {
      expect((await judge(client, order.workOrder.id, body)).status).toBe(403);
      expect((await client.get('/api/rework/pending')).status).toBe(403);
      expect((await client.get(`/api/rework/work-orders/${order.workOrder.id}`)).status).toBe(403);
    }
    expect((await detailsOf(s, order.workOrder.id)).map((d) => d.receivable)).toEqual([1800, 1200]);
    expect(await operations(s, 'rework.judged')).toEqual([]);
    expect((await judge(h.anonymous(), order.workOrder.id, body)).status).toBe(401);
  });

  test('判定畫面並排原工單的用料、到場日與計費明細的保固到期日', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);

    const res = await s.ownerClient.get(`/api/rework/work-orders/${order.workOrder.id}`);
    expect(res.status).toBe(200);
    const { rework } = await json(res);
    expect(rework.case).toMatchObject({ workOrderId: order.workOrder.id, originalWorkOrderId: original.workOrder.id, verdict: null });
    expect(rework.workOrder).toMatchObject({ id: order.workOrder.id, number: order.workOrder.number, status: 'completed' });
    expect(rework.details.map((d: any) => [d.sourceKind, d.description, d.standardAmount, d.reworkWaived])).toEqual([
      ['part', '壓縮機', 1800, false],
      ['labor', '冷凍技師工資', 1200, false],
    ]);
    expect(rework.original).toMatchObject({ id: original.workOrder.id, number: original.workOrder.number });
    expect(rework.original.visits.map((v: any) => [v.startedAt, v.parts.map((p: any) => [p.name, p.quantity, p.unit])])).toEqual([
      ['2026-01-05T02:00:00.000Z', [['壓縮機', 1, '個']]],
    ]);
    expect(rework.original.details.map((d: any) => [d.description, d.serviceDate, d.warrantyExpiresOn])).toEqual([['壓縮機', '2026-01-05', '2026-04-05']]);
  });

  test('保固到期日是產生計費明細當時的價目表天數，之後改價目表不影響', async () => {
    const { s, item, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);

    const changed = await s.ownerClient.request('PATCH', `/api/price-list/${item.id}`, { warrantyDays: 7, unitPrice: 9999 });
    expect(changed.status).toBe(200);

    const { rework } = await json(await s.ownerClient.get(`/api/rework/work-orders/${order.workOrder.id}`));
    expect(rework.original.details.map((d: any) => [d.warrantyExpiresOn, d.unitPrice])).toEqual([['2026-04-05', 1800]]);
    expect((await detailsOf(s, original.workOrder.id)).map((d) => d.warrantyExpiresOn)).toEqual(['2026-04-05']);
  });

  test('保固內免費：本工單每一列標「不收費（回修保固）」、應收 0 仍進月結，理由進操作紀錄', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);

    const res = await judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '原壓縮機保固內，同一故障點' });
    expect(res.status).toBe(200);
    expect((await json(res)).rework.case).toMatchObject({ verdict: 'free', reason: '原壓縮機保固內，同一故障點', judgedAt: h.clock.now().toISOString() });

    const details = await detailsOf(s, order.workOrder.id);
    expect(details.map((d) => [d.standardAmount, d.receivable, d.reworkWaived])).toEqual([
      [1800, 0, true],
      [1200, 0, true],
    ]);
    const statement = await draft(s.reconciler, s.customer.id, '2026-02');
    expect(allLines(statement).map((line) => [line.standardAmount, line.receivable, line.note])).toEqual([
      [1800, 0, '不收費（回修保固）'],
      [1200, 0, '不收費（回修保固）'],
    ]);
    expect(statement.totalReceivable).toBe(0);

    const [logged] = await operations(s, 'rework.judged');
    expect(logged).toMatchObject({
      actorAccountId: s.owner.id,
      targetType: 'work_order',
      targetId: order.workOrder.id,
      before: { verdict: null },
      after: { verdict: 'free', reason: '原壓縮機保固內，同一故障點', originalWorkOrderId: original.workOrder.id, chargedAmount: 0 },
    });
    expect(logged.after.waivedLines.map((line: any) => [line.description, line.standardAmount])).toEqual([['壓縮機', 1800], ['冷凍技師工資', 1200]]);
  });

  test('部分收費：只標選取的列不收費，月結只計收費列', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    const parts = (await detailsOf(s, order.workOrder.id)).find((d) => d.sourceKind === 'part');

    const res = await judge(s.ownerClient, order.workOrder.id, { verdict: 'partial', reason: '料件保固內，工資照收', waivedDetailIds: [parts.id] });
    expect(res.status).toBe(200);

    expect((await detailsOf(s, order.workOrder.id)).map((d) => [d.sourceKind, d.receivable, d.reworkWaived])).toEqual([
      ['part', 0, true],
      ['labor', 1200, false],
    ]);
    const statement = await draft(s.reconciler, s.customer.id, '2026-02');
    expect(allLines(statement).map((line) => [line.description, line.receivable, line.note])).toEqual([
      ['壓縮機', 0, '不收費（回修保固）'],
      ['冷凍技師工資', 1200, null],
    ]);
    expect(statement.totalReceivable).toBe(1200);
    const [logged] = await operations(s, 'rework.judged');
    expect(logged.after).toMatchObject({ verdict: 'partial', chargedAmount: 1200 });
  });

  test('一般維修：全額照收進月結；重新判定可改結論，已列月結後不能再判定', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);

    expect((await judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '先判保固' })).status).toBe(200);
    expect((await judge(s.ownerClient, order.workOrder.id, { verdict: 'regular', reason: '看過現場，是不同故障' })).status).toBe(200);
    expect((await detailsOf(s, order.workOrder.id)).map((d) => [d.receivable, d.reworkWaived])).toEqual([[1800, false], [1200, false]]);
    expect((await operations(s, 'rework.judged')).map((entry) => [entry.before.verdict, entry.after.verdict])).toEqual([['free', 'regular'], [null, 'free']]);

    const statement = await draft(s.reconciler, s.customer.id, '2026-02');
    expect(statement.totalReceivable).toBe(3000);
    await s.reconciler.post(`/api/billing/statements/${statement.id}/confirm`, { contentHash: statement.contentHash });
    const late = await judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '想改' });
    expect([late.status, (await json(late)).error]).toEqual([409, 'details_locked']);
  });

  test('判定內容檢查：理由必填、部分收費要選列且不能全選或選到別張工單的列、非部分收費不能帶列', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    const [partDetail, laborDetail] = await detailsOf(s, order.workOrder.id);
    const originalDetail = (await detailsOf(s, original.workOrder.id))[0];

    const codes = async (body: Record<string, unknown>) => {
      const res = await judge(s.ownerClient, order.workOrder.id, body);
      return [res.status, (await json(res)).error];
    };
    expect(await codes({ verdict: 'free' })).toEqual([400, 'invalid_request']);
    expect(await codes({ verdict: 'free', reason: '  ' })).toEqual([400, 'invalid_request']);
    expect(await codes({ verdict: 'unknown', reason: '理由' })).toEqual([400, 'invalid_request']);
    expect(await codes({ verdict: 'free', reason: '理由', waivedDetailIds: [partDetail.id] })).toEqual([400, 'invalid_request']);
    expect(await codes({ verdict: 'partial', reason: '理由' })).toEqual([400, 'invalid_request']);
    expect(await codes({ verdict: 'partial', reason: '理由', waivedDetailIds: [] })).toEqual([400, 'invalid_request']);
    expect(await codes({ verdict: 'partial', reason: '理由', waivedDetailIds: [partDetail.id, laborDetail.id] })).toEqual([409, 'invalid_selection']);
    expect(await codes({ verdict: 'partial', reason: '理由', waivedDetailIds: [originalDetail.id] })).toEqual([409, 'invalid_selection']);
    expect((await detailsOf(s, order.workOrder.id)).map((d) => d.receivable)).toEqual([1800, 1200]);
    expect(await operations(s, 'rework.judged')).toEqual([]);

    const unmarked = await followUp(s, { completeAt: '2026-02-18T10:00:00+08:00' });
    const res = await judge(s.ownerClient, unmarked.workOrder.id, { verdict: 'free', reason: '理由' });
    expect([res.status, (await json(res)).error]).toEqual([404, 'rework_case_not_found']);
  });

  test('工單還沒完工或取消時不能判定（計費明細還沒產生）', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s, { completeAt: null });
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    expect((await json(await s.ownerClient.get('/api/rework/pending'))).cases).toMatchObject([{ workOrderId: order.workOrder.id, status: 'in_progress' }]);

    const res = await judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '理由' });
    expect([res.status, (await json(res)).error]).toEqual([409, 'work_order_not_closed']);
  });

  test('判定在計費明細產生之前也成立：完工時未簽收、判定保固內免費，之後補簽收產生的明細仍標不收費', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s, { sign: false });
    expect(await detailsOf(s, order.workOrder.id)).toEqual([]);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    expect((await judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '保固內' })).status).toBe(200);

    await freezeAndSign(s.lead, order.workOrder.id);
    expect((await detailsOf(s, order.workOrder.id)).map((d) => [d.receivable, d.reworkWaived])).toEqual([[0, true], [0, true]]);
  });

  test('部分收費的標記在重新產生計費明細（完工後修正）後仍保留在同一列', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s);
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    const before = await detailsOf(s, order.workOrder.id);
    const labor = before.find((d) => d.sourceKind === 'labor');
    await judge(s.ownerClient, order.workOrder.id, { verdict: 'partial', reason: '工資保固內', waivedDetailIds: [labor.id] });

    await withProvider(h.sql, s.provider.id, async (tx) =>
      regenerateBillingDetails(tx, h.clock, s.provider.id, (await findWorkOrder(tx, order.workOrder.id))!, await lastBillableSheet(tx, order.workOrder.id)),
    );

    const after = await detailsOf(s, order.workOrder.id);
    expect(after.map((d) => [d.id, d.sourceKind, d.receivable, d.reworkWaived])).toEqual([
      [before[0].id, 'part', 1800, false],
      [labor.id, 'labor', 0, true],
    ]);
  });

  test('保固內免費的列不需要授權：沒授權的收費項目判免費後不再擋月結', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s, { authorize: [] });
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    await judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '保固內' });

    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toEqual([]);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-02')).map((line) => line.receivable)).toEqual([0, 0]);
  });

  test('部分收費後仍有收費列未授權，工單照樣擋在月結外', async () => {
    const { s, original } = await seedOriginal();
    const order = await followUp(s, { authorize: [0] });
    await mark(s.counter, order.workOrder.id, original.workOrder.id);
    const part = (await detailsOf(s, order.workOrder.id)).find((d) => d.sourceKind === 'part');
    await judge(s.ownerClient, order.workOrder.id, { verdict: 'partial', reason: '料件保固內', waivedDetailIds: [part.id] });

    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-02'))).toEqual([]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toMatchObject([{ reasons: ['unauthorized'] }]);
  });
});

describe('取消的工單也能判定', () => {
  test('到場後取消的疑似回修工單：判定保固內免費後明細標不收費、不再卡在待處理清單', async () => {
    const { s, original } = await seedOriginal();
    const order = await runJob(h, s, { quoteLines: [visitFeeLine(500)], authorize: [0], visits: [{ day: '2026-02-10' }] });
    await mark(s.lead, order.workOrder.id, original.workOrder.id);
    expect((await s.counter.post(`/api/work-orders/${order.workOrder.id}/cancel`, { reason: '客戶改期' })).status).toBe(200);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toMatchObject([{ reasons: ['rework_pending'] }]);

    const res = await judge(s.ownerClient, order.workOrder.id, { verdict: 'free', reason: '保固內' });
    expect(res.status).toBe(200);
    expect((await detailsOf(s, order.workOrder.id)).map((d) => [d.sourceKind, d.receivable, d.reworkWaived])).toEqual([['visit_fee', 0, true]]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toEqual([]);
  });
});
