import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import {
  allLines,
  authorize,
  createContract,
  detailsOf,
  draft,
  freezeAndSign,
  json,
  laborLine,
  moveClock,
  partLine,
  pdfText,
  runJob,
  seedBilling,
  type BillingWorld,
} from '../../../test/support/billing-fixtures';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const brief = (d: any) => ({ kind: d.sourceKind, quantity: d.quantity, receivable: d.receivable, sheetVersionNo: d.sheetVersionNo, authorization: d.authorization });

const sheetsOf = async (s: BillingWorld, workOrderId: string): Promise<any[]> =>
  (await json(await s.lead.get(`/api/work-orders/${workOrderId}/service-sheets`))).serviceSheets;

async function partOf(s: BillingWorld, workOrderId: string): Promise<{ visitId: string; partId: string }> {
  const visit = (await json(await s.counter.get(`/api/work-orders/${workOrderId}/visits`))).visits[0];
  return { visitId: visit.id, partId: visit.parts[0].id };
}

const correct = (s: BillingWorld, ids: { visitId: string; partId: string }, quantity: number) =>
  s.counter.request('PATCH', `/api/visits/${ids.visitId}/parts/${ids.partId}`, { quantity });

const operationLog = async (s: BillingWorld, prefix: string): Promise<any[]> =>
  (await json(await s.ownerClient.get('/api/operation-log'))).entries.filter((e: any) => e.action.startsWith(prefix));

// 報價授權壓縮機 2 個 × 1,800（讓更正數量不超出授權）、實際用 1 個，已授權，簽收後 1/20 完工。
const completedJob = (s: BillingWorld, extra: { authorize?: number[]; sign?: boolean } = {}) =>
  runJob(h, s, {
    quoteLines: [partLine('壓縮機', 1800, 2)],
    authorize: extra.authorize ?? [0],
    visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]] }],
    sign: extra.sign,
    completeAt: '2026-01-20T10:00:00+08:00',
  });

async function confirmJanuary(s: BillingWorld) {
  const first = await draft(s.reconciler, s.customer.id, '2026-01');
  await moveClock(h, s, '2026-02-02T10:00:00+08:00');
  const res = await s.reconciler.post(`/api/billing/statements/${first.id}/confirm`, { contentHash: first.contentHash });
  expect(res.status).toBe(200);
  return (await json(res)).statement;
}

describe('完工後、月結確認前的修正', () => {
  test('修正用料數量：先開新的未簽收版本，重新簽收後計費明細以同一唯一鍵更新、不重複', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await completedJob(s);
    const before = await detailsOf(s, workOrder.id);
    expect(before.map(brief)).toEqual([{ kind: 'part', quantity: 1, receivable: 1800, sheetVersionNo: 1, authorization: 'approved' }]);

    const res = await correct(s, await partOf(s, workOrder.id), 2);

    expect(res.status).toBe(200);
    expect((await json(res)).part).toMatchObject({ name: '壓縮機', quantity: 2 });
    const sheets = await sheetsOf(s, workOrder.id);
    expect(sheets.map((x) => [x.versionNo, x.signed !== null])).toEqual([[1, true], [2, false]]);
    // 新版本還沒簽收：計費明細仍照最後簽收的第 1 版。
    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual(before.map(brief));

    await freezeAndSign(s.lead, workOrder.id);

    const after = await detailsOf(s, workOrder.id);
    expect(after.map(brief)).toEqual([{ kind: 'part', quantity: 2, receivable: 3600, sheetVersionNo: 2, authorization: 'approved' }]);
    expect(after[0].id).toBe(before[0].id);
    expect((await operationLog(s, 'visit_part.')).map((e) => [e.action, e.before.quantity, e.after.quantity])).toEqual([['visit_part.corrected', 1, 2]]);
    expect((await operationLog(s, 'service_sheet.revised')).length).toBe(1);

    // 草稿讀到更新後的金額；數量沒變的更正不寫入、不留紀錄。
    expect((await draft(s.reconciler, s.customer.id, '2026-01')).totalReceivable).toBe(3600);
    expect((await correct(s, await partOf(s, workOrder.id), 2)).status).toBe(200);
    expect(await operationLog(s, 'visit_part.')).toHaveLength(1);
  });

  test('客戶沒簽收：櫃檯記未簽收理由，計費明細改以那一版產生；內容再變動理由即失效', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await completedJob(s);
    const ids = await partOf(s, workOrder.id);
    expect((await correct(s, ids, 2)).status).toBe(200);

    const waived = await s.counter.post(`/api/work-orders/${workOrder.id}/service-sheets/waive-signature`, { reason: '店長不在、電話確認數量' });

    expect(waived.status).toBe(200);
    expect((await json(waived)).serviceSheet).toMatchObject({ versionNo: 2, signed: null, unsignedReason: '店長不在、電話確認數量' });
    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual([{ kind: 'part', quantity: 2, receivable: 3600, sheetVersionNo: 2, authorization: 'approved' }]);
    expect((await operationLog(s, 'service_sheet.signature_waived')).map((e) => e.after.unsignedReason)).toEqual(['店長不在、電話確認數量']);

    // 理由只對當時看到的內容有效：再改數量後 v2 沒有理由，計費明細回到最後可計費的第 1 版。
    expect((await correct(s, ids, 3)).status).toBe(200);
    const sheets = await sheetsOf(s, workOrder.id);
    expect(sheets.map((x) => [x.versionNo, x.unsignedReason])).toEqual([[1, null], [2, null]]);
    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual([{ kind: 'part', quantity: 1, receivable: 1800, sheetVersionNo: 1, authorization: 'approved' }]);
  });

  test('記未簽收理由的限制：最新內容已簽收、工單未結、空白理由、技師與對帳人員', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await completedJob(s);
    const path = `/api/work-orders/${workOrder.id}/service-sheets/waive-signature`;

    const signed = await s.counter.post(path, { reason: '客戶不在' });
    expect([signed.status, await json(signed)]).toEqual([409, { error: 'already_signed' }]);
    expect((await s.counter.post(path, { reason: '  ' })).status).toBe(400);
    for (const client of [s.lead, s.reconciler]) expect((await client.post(path, { reason: '客戶不在' })).status).toBe(403);
    expect((await h.anonymous().post(path, { reason: '客戶不在' })).status).toBe(401);
    expect(await sheetsOf(s, workOrder.id)).toHaveLength(1);

    const open = await runJob(h, s, { quoteLines: [partLine('電容', 450, 1)], authorize: [0], visits: [{ day: '2026-02-03', parts: [['電容', 1]] }] });
    const notClosed = await s.counter.post(`/api/work-orders/${open.workOrder.id}/service-sheets/waive-signature`, { reason: '客戶不在' });
    expect([notClosed.status, await json(notClosed)]).toEqual([409, { error: 'work_order_not_closed' }]);
  });

  test('只有櫃檯與負責人能更正用料；技師、對帳人員、未登入被拒，且不存在的用料 404、數量不合法 400', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await completedJob(s);
    const ids = await partOf(s, workOrder.id);
    const path = `/api/visits/${ids.visitId}/parts/${ids.partId}`;

    for (const client of [s.lead, s.reconciler]) expect((await client.request('PATCH', path, { quantity: 2 })).status).toBe(403);
    expect((await h.anonymous().request('PATCH', path, { quantity: 2 })).status).toBe(401);
    for (const quantity of [0, -1, 'x']) expect((await s.counter.request('PATCH', path, { quantity })).status).toBe(400);
    const missing = await s.counter.request('PATCH', `/api/visits/${ids.visitId}/parts/${crypto.randomUUID()}`, { quantity: 2 });
    expect([missing.status, await json(missing)]).toEqual([404, { error: 'part_not_found' }]);
    expect((await s.ownerClient.request('PATCH', path, { quantity: 2 })).status).toBe(200);
    expect(await operationLog(s, 'visit_part.')).toHaveLength(1);
  });
});

describe('完工後、月結確認前的工時與檢查更正', () => {
  // 工資報價 4 小時（讓更正不超出授權）、實際 2 小時；檢查記了「壓縮機異音」。
  const laborJob = (s: BillingWorld) =>
    runJob(h, s, {
      quoteLines: [laborLine(600, 4)],
      authorize: [0],
      visits: [{ day: '2026-01-05', inspections: ['壓縮機異音'], laborHours: 2 }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });

  const visitOf = async (s: BillingWorld, workOrderId: string) => (await json(await s.counter.get(`/api/work-orders/${workOrderId}/visits`))).visits[0];
  const correctLabor = (s: BillingWorld, visitId: string, body: unknown) => s.counter.request('PATCH', `/api/visits/${visitId}/labor`, body);
  const correctInspection = (client: TestClient, visitId: string, inspectionId: string, body: unknown) =>
    client.request('PATCH', `/api/visits/${visitId}/inspections/${inspectionId}`, body);

  test('更正工時：新版未簽收版本，重新簽收後計費明細以新工時覆蓋；操作紀錄留前後值', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await laborJob(s);
    const visit = await visitOf(s, workOrder.id);
    expect((await detailsOf(s, workOrder.id)).map((d) => [d.sourceKind, d.quantity, d.receivable])).toEqual([['labor', 2, 1200]]);

    const res = await correctLabor(s, visit.id, { equipmentId: visit.labor[0].equipmentId, accountId: visit.labor[0].accountId, hours: 3 });

    expect(res.status).toBe(200);
    expect((await json(res)).labor).toMatchObject({ visitId: visit.id, equipmentId: visit.labor[0].equipmentId, accountId: visit.labor[0].accountId, hours: 3 });
    expect((await sheetsOf(s, workOrder.id)).map((x) => [x.versionNo, x.signed !== null])).toEqual([[1, true], [2, false]]);
    expect((await detailsOf(s, workOrder.id)).map((d) => d.quantity)).toEqual([2]);
    await freezeAndSign(s.lead, workOrder.id);
    expect((await detailsOf(s, workOrder.id)).map((d) => [d.quantity, d.receivable, d.sheetVersionNo])).toEqual([[3, 1800, 2]]);
    expect((await operationLog(s, 'visit_labor.')).map((e) => [e.action, e.targetId, e.before.hours, e.after.hours, e.after.accountId])).toEqual([
      ['visit_labor.corrected', visit.id, 2, 3, visit.labor[0].accountId],
    ]);
    expect((await correctLabor(s, visit.id, { equipmentId: visit.labor[0].equipmentId, accountId: visit.labor[0].accountId, hours: 3 })).status).toBe(200);
    expect(await operationLog(s, 'visit_labor.')).toHaveLength(1);
  });

  test('更正檢查內容與照片：新版內容跟著變，操作紀錄留前後的觀察文字與照片', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await laborJob(s);
    const visit = await visitOf(s, workOrder.id);
    const inspection = visit.inspections[0];

    const res = await correctInspection(s.counter, visit.id, inspection.id, { observation: '壓縮機異音，已更換風扇馬達', photoFileIds: [] });

    expect(res.status).toBe(200);
    expect((await json(res)).inspection).toMatchObject({ id: inspection.id, observation: '壓縮機異音，已更換風扇馬達', photoFileIds: [] });
    const sheets = await sheetsOf(s, workOrder.id);
    expect(sheets.map((x) => [x.versionNo, x.signed !== null])).toEqual([[1, true], [2, false]]);
    expect(sheets[1].snapshot.visits[0].inspections.map((i: any) => i.observation)).toEqual(['壓縮機異音，已更換風扇馬達']);
    expect(sheets[0].snapshot.visits[0].inspections.map((i: any) => i.observation)).toEqual(['壓縮機異音']);
    expect((await operationLog(s, 'visit_inspection.')).map((e) => [e.action, e.targetId, e.before.observation, e.after.observation])).toEqual([
      ['visit_inspection.corrected', inspection.id, '壓縮機異音', '壓縮機異音，已更換風扇馬達'],
    ]);
  });

  test('權限與錯誤：櫃檯與負責人可更正；技師、對帳人員 403、未登入 401；找不到 404、欄位不合法 400；月結確認後 billing_locked', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await laborJob(s);
    const visit = await visitOf(s, workOrder.id);
    const labor = { equipmentId: visit.labor[0].equipmentId, accountId: visit.labor[0].accountId };
    const inspectionPath = `/api/visits/${visit.id}/inspections/${visit.inspections[0].id}`;

    for (const client of [s.lead, s.reconciler]) {
      expect((await client.request('PATCH', `/api/visits/${visit.id}/labor`, { ...labor, hours: 3 })).status).toBe(403);
      expect((await client.request('PATCH', inspectionPath, { observation: '改' })).status).toBe(403);
    }
    expect((await h.anonymous().request('PATCH', inspectionPath, { observation: '改' })).status).toBe(401);
    for (const hours of [0, 25, 1.3, 'x']) expect((await correctLabor(s, visit.id, { ...labor, hours })).status).toBe(400);
    expect((await correctInspection(s.counter, visit.id, visit.inspections[0].id, { observation: '  ' })).status).toBe(400);
    const noLabor = await correctLabor(s, visit.id, { equipmentId: labor.equipmentId, accountId: crypto.randomUUID(), hours: 1 });
    expect([noLabor.status, await json(noLabor)]).toEqual([404, { error: 'labor_not_found' }]);
    const noInspection = await correctInspection(s.counter, visit.id, crypto.randomUUID(), { observation: '改' });
    expect([noInspection.status, await json(noInspection)]).toEqual([404, { error: 'inspection_not_found' }]);
    const missingPhoto = await correctInspection(s.counter, visit.id, visit.inspections[0].id, { observation: '改', photoFileIds: [crypto.randomUUID()] });
    expect([missingPhoto.status, await json(missingPhoto)]).toEqual([404, { error: 'photo_not_found' }]);
    expect((await correctInspection(s.ownerClient, visit.id, visit.inspections[0].id, { observation: '負責人改' })).status).toBe(200);

    await confirmJanuary(s);
    for (const res of [await correctLabor(s, visit.id, { ...labor, hours: 3 }), await correctInspection(s.counter, visit.id, visit.inspections[0].id, { observation: '確認後再改' })]) {
      expect([res.status, await json(res)]).toEqual([409, { error: 'billing_locked' }]);
    }
    expect(await operationLog(s, 'visit_labor.')).toEqual([]);
    expect((await operationLog(s, 'visit_inspection.')).map((e) => e.after.observation)).toEqual(['負責人改']);
  });
});

describe('完工後補記授權（請款前先補齊）', () => {
  test('完工時未授權的工單在待處理清單；補記授權後重新凍結簽收，計費明細轉為已授權、進得了月結', async () => {
    const s = await seedBilling(h);
    const { workOrder, quote } = await completedJob(s, { authorize: [] });
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders.map((p: any) => p.workOrderId)).toEqual([workOrder.id]);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-01'))).toEqual([]);

    await authorize(s.counter, workOrder.id, quote.lines[0].id);

    // 授權已記，但服務單與計費明細要等重新簽收才反映。
    expect((await detailsOf(s, workOrder.id))[0]).toMatchObject({ authorization: 'unauthorized', sheetVersionNo: 1 });
    await freezeAndSign(s.lead, workOrder.id);
    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual([{ kind: 'part', quantity: 1, receivable: 1800, sheetVersionNo: 2, authorization: 'approved' }]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toEqual([]);
    expect((await draft(s.reconciler, s.customer.id, '2026-01')).totalReceivable).toBe(1800);
  });

  test('取消的工單也能補記授權；客戶沒簽收就記未簽收理由，計費明細以那一版覆蓋', async () => {
    const s = await seedBilling(h);
    const { workOrder, quote } = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 1800, 1)],
      authorize: [],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]] }],
    });
    await moveClock(h, s, '2026-01-20T10:00:00+08:00');
    expect((await s.counter.post(`/api/work-orders/${workOrder.id}/cancel`, { reason: '客戶改期' })).status).toBe(200);
    expect((await detailsOf(s, workOrder.id))[0]).toMatchObject({ authorization: 'unauthorized' });

    await authorize(s.counter, workOrder.id, quote.lines[0].id);
    const waived = await s.counter.post(`/api/work-orders/${workOrder.id}/service-sheets/waive-signature`, { reason: '客戶口頭同意' });

    expect(waived.status).toBe(200);
    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual([{ kind: 'part', quantity: 1, receivable: 1800, sheetVersionNo: 2, authorization: 'approved' }]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toEqual([]);
  });

  test('完工時未簽收（記了未簽收理由）的工單沒有明細；櫃檯對最新內容記未簽收理由後才有', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await completedJob(s, { sign: false });
    expect(await detailsOf(s, workOrder.id)).toEqual([]);

    const waived = await s.counter.post(`/api/work-orders/${workOrder.id}/service-sheets/waive-signature`, { reason: '客戶不在' });

    expect(waived.status).toBe(200);
    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual([{ kind: 'part', quantity: 1, receivable: 1800, sheetVersionNo: 1, authorization: 'approved' }]);
  });
});

describe('月結確認後：原明細與月結單不可修改', () => {
  test('更正用料、補記授權、記未簽收理由都回 billing_locked，明細與服務單版本照舊；資料庫也擋改動', async () => {
    const s = await seedBilling(h);
    const { workOrder, quote } = await completedJob(s);
    const ids = await partOf(s, workOrder.id);
    const confirmed = await confirmJanuary(s);
    const detailsBefore = await detailsOf(s, workOrder.id);

    const locked = [
      await correct(s, ids, 2),
      await s.counter.post(`/api/work-orders/${workOrder.id}/quote/authorizations`, {
        lineId: quote.lines[0].id,
        decision: 'declined',
        method: 'phone',
        authorizer: { name: '王小姐' },
      }),
      await s.counter.post(`/api/work-orders/${workOrder.id}/service-sheets/waive-signature`, { reason: '客戶不在' }),
    ];

    for (const res of locked) expect([res.status, await json(res)]).toEqual([409, { error: 'billing_locked' }]);
    expect(await detailsOf(s, workOrder.id)).toEqual(detailsBefore);
    expect(detailsBefore.map((d) => d.status)).toEqual(['billed']);
    expect(await sheetsOf(s, workOrder.id)).toHaveLength(1);
    expect(await operationLog(s, 'visit_part.')).toEqual([]);
    expect((await h.admin`SELECT billing_locked FROM work_orders WHERE id = ${workOrder.id}`)[0]!.billing_locked).toBe(true);
    const view = (await json(await s.reconciler.get(`/api/billing/statements/${confirmed.id}`))).statement;
    expect(view).toMatchObject({ status: 'confirmed', totalReceivable: 1800 });
    expect((await s.reconciler.post('/api/billing/statements/draft', { customerId: s.customer.id, month: '2026-01' })).status).toBe(409);
    await expect(h.admin`UPDATE billing_details SET receivable = 1 WHERE work_order_id = ${workOrder.id}`).rejects.toThrow();
    await expect(h.admin`UPDATE statements SET customer_brand_name = 'x' WHERE id = ${confirmed.id}`).rejects.toThrow();
  });

  test('確認與完工後的修正共用工單列鎖：修正還沒提交時確認會等它，之後算出的內容與看到的不同而回 statement_outdated', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await completedJob(s);
    const seen = await draft(s.reconciler, s.customer.id, '2026-01');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));

    // 模擬另一個交易正在修正這張工單（持有工單列鎖，並更新了計費明細）。
    const correcting = h.admin.begin(async (tx) => {
      await tx`SELECT id FROM work_orders WHERE id = ${workOrder.id} FOR UPDATE`;
      locked();
      await gate;
      await tx`UPDATE billing_details SET unit_price = 1900, standard_amount = 1900, receivable = 1900 WHERE work_order_id = ${workOrder.id}`;
    });
    await holding;
    const confirming = s.reconciler.post(`/api/billing/statements/${seen.id}/confirm`, { contentHash: seen.contentHash });
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [waiting] = await h.admin`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM work_orders%FOR UPDATE%'`;
        if (waiting.n > 0) break;
        if (Date.now() > deadline) throw new Error('確認沒有等工單列鎖');
        await Bun.sleep(20);
      }
    } finally {
      release();
      await correcting;
    }

    const res = await confirming;
    expect([res.status, await json(res)]).toEqual([409, { error: 'statement_outdated' }]);
    expect((await json(await s.reconciler.get(`/api/billing/statements/${seen.id}`))).statement.status).toBe('draft');
  });
});

describe('調整明細', () => {
  // 合約涵蓋工資、不涵蓋料件：1 月月結單應收 1,800（料件）、工資標準金額 1,200 應收 0。
  async function confirmedWithContract() {
    const s = await seedBilling(h);
    await createContract(s);
    const { workOrder } = await runJob(h, s, {
      quoteLines: [laborLine(600, 2), partLine('壓縮機', 1800, 1)],
      authorize: [1],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]], laborHours: 2 }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });
    const confirmed = await confirmJanuary(s);
    const details = await detailsOf(s, workOrder.id);
    return { s, workOrder, confirmed, partDetail: details.find((d) => d.sourceKind === 'part'), laborDetail: details.find((d) => d.sourceKind === 'labor') };
  }

  const adjust = (s: BillingWorld, detailId: string, body: unknown) => s.reconciler.post(`/api/billing/details/${detailId}/adjustments`, body);

  test('確認後建立調整（負與正）：連回原列、進操作紀錄，列入下一期月結單，原月結單不變', async () => {
    const { s, workOrder, confirmed, partDetail } = await confirmedWithContract();

    const minus = await adjust(s, partDetail.id, { amount: -300, reason: '用料登錄多一個，折讓' });
    const plus = await adjust(s, partDetail.id, { amount: 500, reason: '漏收運送費' });

    expect([minus.status, plus.status]).toEqual([201, 201]);
    expect((await json(minus)).adjustment).toMatchObject({
      originalDetailId: partDetail.id,
      amount: -300,
      reason: '用料登錄多一個，折讓',
      status: 'unbilled',
      statementId: null,
      original: { workOrderId: workOrder.id, description: '壓縮機' },
    });
    const log = (await operationLog(s, 'billing_adjustment.')).reverse(); // 操作紀錄新的在前
    expect(log.map((e) => [e.action, e.after.amount, e.after.reason, e.after.originalDetailId, e.after.workOrderNumber])).toEqual([
      ['billing_adjustment.created', -300, '用料登錄多一個，折讓', partDetail.id, workOrder.number],
      ['billing_adjustment.created', 500, '漏收運送費', partDetail.id, workOrder.number],
    ]);
    expect(log[0].actorAccountId).toBe(s.reconcilerAccount.id);

    const february = await draft(s.reconciler, s.customer.id, '2026-02');
    expect(february).toMatchObject({ status: 'draft', period: { start: '2026-02-01', end: '2026-02-28' }, totalReceivable: 200 });
    expect(allLines(february).map((l) => [l.kind, l.adjustsDetailId, l.receivable, l.description, l.workOrderNumber, l.sheetVersionNo, l.note])).toEqual([
      ['adjustment', partDetail.id, -300, '用料登錄多一個，折讓', workOrder.number, 1, '調整原列：壓縮機'],
      ['adjustment', partDetail.id, 500, '漏收運送費', workOrder.number, 1, '調整原列：壓縮機'],
    ]);
    expect(february.sites).toMatchObject([{ siteName: '好食堂 清水店', subtotal: 200 }]);

    // 原月結單與原明細不受影響。
    const original = (await json(await s.reconciler.get(`/api/billing/statements/${confirmed.id}`))).statement;
    expect(original).toMatchObject({ status: 'confirmed', totalReceivable: 1800 });
    expect(allLines(original).map((l) => l.kind)).toEqual(['part', 'labor']);
    expect((await detailsOf(s, workOrder.id)).map((d) => [d.sourceKind, d.receivable, d.status])).toEqual([['part', 1800, 'billed'], ['labor', 0, 'billed']]);

    // 下一期確認後調整變已列月結，入帳後變已入帳。
    expect((await s.reconciler.post(`/api/billing/statements/${february.id}/confirm`, { contentHash: february.contentHash })).status).toBe(200);
    const adjustments = async () => (await json(await s.reconciler.get(`/api/billing/work-orders/${workOrder.id}/details`))).adjustments;
    expect((await adjustments()).map((a: any) => [a.amount, a.status, a.statementId])).toEqual([[-300, 'billed', february.id], [500, 'billed', february.id]]);
    expect((await s.reconciler.post(`/api/billing/statements/${february.id}/post`, {})).status).toBe(200);
    expect((await adjustments()).map((a: any) => a.status)).toEqual(['posted', 'posted']);
    const list = await json(await s.reconciler.get(`/api/billing/statements?customerId=${s.customer.id}`));
    expect(list.statements.map((x: any) => [x.id, x.lineCount, x.totalReceivable])).toEqual([[february.id, 2, 200], [confirmed.id, 2, 1800]]);
  });

  test('下一期的判定：原月結單之後最早的草稿收；更早的草稿出現就轉過去；已確認的期別不再收', async () => {
    const { s, partDetail } = await confirmedWithContract();
    expect((await adjust(s, partDetail.id, { amount: -300, reason: '折讓' })).status).toBe(201);

    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-03')).map((l) => l.receivable)).toEqual([-300]);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-02')).map((l) => l.receivable)).toEqual([-300]);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-03'))).toEqual([]);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-02')).map((l) => l.receivable)).toEqual([-300]);
  });

  test('原列還沒列月結、金額為 0 或不是整數、沒有原因、不存在的明細都被拒；調整只增不改不刪', async () => {
    const { s, workOrder, partDetail } = await confirmedWithContract();
    const open = await runJob(h, s, {
      quoteLines: [partLine('電容', 450, 1)],
      authorize: [0],
      visits: [{ day: '2026-02-03', parts: [['電容', 1]] }],
      completeAt: '2026-02-10T10:00:00+08:00',
    });
    const unbilled = (await detailsOf(s, open.workOrder.id))[0];

    const notBilled = await adjust(s, unbilled.id, { amount: -100, reason: '折讓' });
    expect([notBilled.status, await json(notBilled)]).toEqual([409, { error: 'detail_not_billed' }]);
    for (const body of [{ amount: 0, reason: '折讓' }, { amount: 1.5, reason: '折讓' }, { amount: -100, reason: ' ' }, { amount: -100 }, { reason: '折讓' }, { amount: -100, reason: '折讓', extra: 1 }]) {
      expect([JSON.stringify(body), (await adjust(s, partDetail.id, body)).status]).toEqual([JSON.stringify(body), 400]);
    }
    const missing = await adjust(s, crypto.randomUUID(), { amount: -100, reason: '折讓' });
    expect([missing.status, await json(missing)]).toEqual([404, { error: 'detail_not_found' }]);
    expect((await adjust(s, 'not-a-uuid', { amount: -100, reason: '折讓' })).status).toBe(404);
    expect((await json(await s.reconciler.get(`/api/billing/work-orders/${workOrder.id}/details`))).adjustments).toEqual([]);

    expect((await adjust(s, partDetail.id, { amount: -100, reason: '折讓' })).status).toBe(201);
    await expect(h.admin`UPDATE billing_adjustments SET amount = -1`).rejects.toThrow();
    await expect(h.admin`UPDATE billing_adjustments SET reason = 'x'`).rejects.toThrow();
    await expect(h.admin`DELETE FROM billing_adjustments`).rejects.toThrow();
  });

  test('權限與隔離：只有對帳人員與負責人能建立；櫃檯與技師 403、未登入 401、別家維保商 404', async () => {
    const { s, partDetail } = await confirmedWithContract();
    const body = { amount: -100, reason: '折讓' };
    const path = `/api/billing/details/${partDetail.id}/adjustments`;
    const stranger = await h.signIn(await h.createAccount((await h.createProvider('B 冷凍')).provider, { roles: ['reconciler'] }));

    for (const client of [s.counter, s.lead]) expect((await client.post(path, body)).status).toBe(403);
    expect((await h.anonymous().post(path, body)).status).toBe(401);
    expect((await stranger.post(path, body)).status).toBe(404);
    expect((await s.ownerClient.post(path, body)).status).toBe(201);
  });

  test('補印：舊版服務單與已確認的月結單在更正與調整之後，PDF 與金額都不變', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await completedJob(s);
    const [firstSheet] = await sheetsOf(s, workOrder.id);
    const sheetPdf = async (id: string) => new Uint8Array(await (await s.reconciler.get(`/api/service-sheets/${id}/pdf`)).arrayBuffer());
    const sheetV1 = await sheetPdf(firstSheet.id);

    expect((await correct(s, await partOf(s, workOrder.id), 2)).status).toBe(200);
    await freezeAndSign(s.lead, workOrder.id);

    expect(await sheetPdf(firstSheet.id)).toEqual(sheetV1);
    expect((await detailsOf(s, workOrder.id))[0]).toMatchObject({ receivable: 3600, sheetVersionNo: 2 });

    const confirmed = await confirmJanuary(s);
    const statementPdf = async () => s.reconciler.get(`/api/billing/statements/${confirmed.id}/pdf`);
    const frozen = new Uint8Array(await (await statementPdf()).arrayBuffer());
    const [detail] = await detailsOf(s, workOrder.id);
    expect((await adjust(s, detail.id, { amount: -600, reason: '折讓' })).status).toBe(201);
    await draft(s.reconciler, s.customer.id, '2026-02');

    expect(new Uint8Array(await (await statementPdf()).arrayBuffer())).toEqual(frozen);
    expect(await pdfText(await statementPdf())).toContain('合計應收：新台幣 3,600 元');
    expect((await json(await s.reconciler.get(`/api/billing/statements/${confirmed.id}`))).statement).toMatchObject({ totalReceivable: 3600 });
    const next = (await json(await s.reconciler.get(`/api/billing/statements?customerId=${s.customer.id}`))).statements[0];
    const februaryText = await pdfText(await s.reconciler.get(`/api/billing/statements/${next.id}/pdf`));
    expect(februaryText).toContain('調整金額 -600');
    expect(februaryText).toContain('調整原列：壓縮機');
    expect(februaryText).toContain('合計應收：新台幣 -600 元');
  });
});
