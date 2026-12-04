import { beforeEach, describe, expect, test } from 'bun:test';
import { withProvider } from '../../db/tenant';
import { created } from '../../../test/support/intake-fixtures';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import {
  allLines,
  authorize,
  createContract,
  detailsOf,
  draft,
  json,
  freezeAndSign,
  laborLine,
  moveClock,
  partLine,
  pdfText,
  pendingCustomerPlace,
  runJob,
  seedBilling,
  visitFeeLine,
  type BillingWorld,
} from '../../../test/support/billing-fixtures';
import { regenerateBillingDetails } from './details';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const brief = (d: any) => ({
  kind: d.sourceKind,
  description: d.description,
  serviceDate: d.serviceDate,
  standard: d.standardAmount,
  covered: d.covered,
  receivable: d.receivable,
});

// 規劃驗收例：合約涵蓋工資、不涵蓋料件；工資 2 小時 × 600 = 1,200、料件 1,800。
async function plannedExample(s: BillingWorld, extra: { completeAt?: string } = {}) {
  await createContract(s);
  return runJob(h, s, {
    quoteLines: [laborLine(600, 2), partLine('壓縮機', 1800, 1)],
    authorize: [1],
    visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]], laborHours: 2 }],
    completeAt: extra.completeAt ?? '2026-01-20T10:00:00+08:00',
  });
}

describe('計費明細的產生', () => {
  test('完工時從最後簽收的服務單產生：合約涵蓋工資不涵蓋料件，工資 1,200 標準金額應收 0、料件 1,800 應收 1,800', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await plannedExample(s);

    const details = await detailsOf(s, workOrder.id);
    expect(details.map(brief)).toEqual([
      { kind: 'part', description: '壓縮機', serviceDate: '2026-01-05', standard: 1800, covered: false, receivable: 1800 },
      { kind: 'labor', description: '冷凍技師工資', serviceDate: '2026-01-05', standard: 1200, covered: true, receivable: 0 },
    ]);
    expect(details[0]).toMatchObject({ workOrderNumber: workOrder.number, sheetVersionNo: 1, billedOn: '2026-01-20', status: 'unbilled', authorization: 'approved' });
    // 規格故事 48：工資沒有授權記錄，但被合約涵蓋（應收 0），不算未授權。
    expect(details[1]).toMatchObject({ authorization: 'unauthorized', contractId: expect.any(String) });
    const pending = await json(await s.reconciler.get('/api/billing/pending'));
    expect(pending.workOrders).toEqual([]);
  });

  test('工時每列四捨五入：0.5 小時 × 333 = 166.5 進位為 167，不是加總後再進位', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await runJob(h, s, {
      quoteLines: [laborLine(333, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-05', laborHours: 0.5 }, { day: '2026-01-06', laborHours: 0.5 }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });
    expect((await detailsOf(s, workOrder.id)).map((d) => d.standardAmount)).toEqual([167, 167]);
  });

  test('合約到期前後的兩次到場分別判定涵蓋', async () => {
    const s = await seedBilling(h);
    await createContract(s, { endOn: '2026-01-31' });
    const { workOrder } = await runJob(h, s, {
      quoteLines: [laborLine(600, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-31', laborHours: 1 }, { day: '2026-02-01', laborHours: 1 }],
      completeAt: '2026-02-10T10:00:00+08:00',
    });

    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual([
      { kind: 'labor', description: '冷凍技師工資', serviceDate: '2026-01-31', standard: 600, covered: true, receivable: 0 },
      { kind: 'labor', description: '冷凍技師工資', serviceDate: '2026-02-01', standard: 600, covered: false, receivable: 600 },
    ]);
  });

  test('到場費每次到場一筆；保固到期日 = 到場日 + 價目表保固天數', async () => {
    const s = await seedBilling(h);
    const item = (await json(await s.ownerClient.post('/api/price-list', { kind: 'part', name: '啟動電容', unit: '個', unitPrice: 450, warrantyDays: 90 }))).item;
    const { workOrder } = await runJob(h, s, {
      quoteLines: [{ priceListItemId: item.id, quantity: 1 }, visitFeeLine(500)],
      authorize: [0, 1],
      visits: [{ day: '2026-01-05', parts: [['啟動電容', 1]] }, { day: '2026-01-12' }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });

    const details = await detailsOf(s, workOrder.id);
    expect(details.map((d) => [d.sourceKind, d.serviceDate, d.receivable, d.warrantyExpiresOn])).toEqual([
      ['part', '2026-01-05', 450, '2026-04-05'],
      ['visit_fee', '2026-01-05', 500, null],
      ['visit_fee', '2026-01-12', 500, null],
    ]);
  });

  test('報價與價目表都沒有對應項目的紀錄：單價 0、未授權的明細（整張工單進待處理清單）；到場前取消的工單不產生明細（連「其他」項目也不收）', async () => {
    const s = await seedBilling(h);
    const withUnpriced = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 1800, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1], ['螺絲', 4]] }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });
    expect((await detailsOf(s, withUnpriced.workOrder.id)).map((d) => [d.description, d.unitPrice, d.standardAmount, d.quoteLineId === null, d.authorization])).toEqual([
      ['壓縮機', 1800, 1800, false, 'approved'],
      ['螺絲', 0, 0, true, 'unauthorized'],
    ]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders.map((p: any) => [p.workOrderNumber, p.reasons])).toEqual([[withUnpriced.workOrder.number, ['unauthorized']]]);

    const cancelled = await runJob(h, s, { quoteLines: [{ kind: 'other', name: '運費', quantity: 1, unitPrice: 200 }], authorize: [0], visits: [] });
    const res = await s.counter.post(`/api/work-orders/${cancelled.workOrder.id}/cancel`, { reason: '客戶取消' });
    expect(res.status).toBe(200);
    expect(await detailsOf(s, cancelled.workOrder.id)).toEqual([]);
  });

  test('到場後取消：有簽收的服務單就產生明細，「其他」項目照收', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await runJob(h, s, {
      quoteLines: [visitFeeLine(500), { kind: 'other', name: '運費', quantity: 1, unitPrice: 200 }],
      authorize: [0, 1],
      visits: [{ day: '2026-01-05' }],
    });
    const res = await s.counter.post(`/api/work-orders/${workOrder.id}/cancel`, { reason: '客戶改期' });
    expect(res.status).toBe(200);
    expect((await detailsOf(s, workOrder.id)).map(brief)).toEqual([
      { kind: 'visit_fee', description: '到場費', serviceDate: '2026-01-05', standard: 500, covered: false, receivable: 500 },
      { kind: 'other', description: '運費', serviceDate: null, standard: 200, covered: false, receivable: 200 },
    ]);
  });

  test('完工時未簽收：沒有明細；之後補簽收才從那個版本產生', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 1800, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]] }],
      sign: false,
      completeAt: '2026-01-20T10:00:00+08:00',
    });
    expect(await detailsOf(s, workOrder.id)).toEqual([]);

    await freezeAndSign(s.lead, workOrder.id);
    expect((await detailsOf(s, workOrder.id)).map((d) => d.receivable)).toEqual([1800]);
  });

  test('完工後以同唯一鍵覆蓋：不在新版本的未列月結列刪除、新的補上、相同的更新（不重複）', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 1800, 1), laborLine(600, 2)],
      authorize: [0, 1],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]], laborHours: 2 }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });
    const before = await detailsOf(s, workOrder.id);
    expect(before.map((d) => d.sourceKind)).toEqual(['part', 'labor']);

    const sheet = (await json(await s.lead.get(`/api/work-orders/${workOrder.id}/service-sheets`))).serviceSheets.at(-1);
    const labor = sheet.snapshot.charges.find((c: any) => c.kind === 'labor');
    const revised = {
      ...sheet,
      id: sheet.id,
      versionNo: 2,
      snapshot: {
        ...sheet.snapshot,
        charges: [
          { ...sheet.snapshot.charges.find((c: any) => c.kind === 'part'), quantity: 2, amount: 3600 },
          { ...labor, kind: 'visit_fee', sourceId: sheet.snapshot.visits[0].id, name: '到場費', quantity: 1, unitPrice: 500, amount: 500 },
        ],
      },
    };
    const closed = (await json(await s.counter.get(`/api/work-orders/${workOrder.id}`))).workOrder;
    await withProvider(h.sql, s.provider.id, (tx) =>
      regenerateBillingDetails(tx, h.clock, s.provider.id, { ...closed, completedAt: new Date(closed.completedAt), cancelledAt: null }, {
        ...revised,
        createdAt: new Date(sheet.createdAt),
        signed: null,
      }),
    );

    const after = await detailsOf(s, workOrder.id);
    expect(after.map((d) => [d.sourceKind, d.receivable, d.sheetVersionNo])).toEqual([
      ['part', 3600, 2],
      ['visit_fee', 500, 2],
    ]);
    expect(after[0].id).toBe(before[0].id);
  });
});

describe('月結單草稿', () => {
  test('規劃驗收例：月結單兩列、應收 1,800；涵蓋項目列標準金額並註明；重跑仍 1,800、計費明細不重複', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await plannedExample(s);

    const first = await draft(s.reconciler, s.customer.id, '2026-01');
    expect(first).toMatchObject({ status: 'draft', period: { start: '2026-01-01', end: '2026-01-31' }, totalReceivable: 1800 });
    expect(first.customer).toMatchObject({ brandName: '好食堂', taxId: '12345678' });
    expect(first.sites).toHaveLength(1);
    expect(first.sites[0]).toMatchObject({ siteName: '好食堂 清水店', subtotal: 1800 });
    expect(allLines(first).map((l) => [l.description, l.standardAmount, l.receivable, l.note, l.workOrderNumber, l.sheetVersionNo])).toEqual([
      ['壓縮機', 1800, 1800, null, workOrder.number, 1],
      ['冷凍技師工資', 1200, 0, '合約涵蓋、應收 0', workOrder.number, 1],
    ]);
    expect(allLines(first)[0].sheetVersionId).toBeString();

    const second = await draft(s.reconciler, s.customer.id, '2026-01');
    expect(second).toMatchObject({ id: first.id, totalReceivable: 1800, contentHash: first.contentHash });
    expect(allLines(second).map((l) => l.id)).toEqual(allLines(first).map((l) => l.id));
    expect(await detailsOf(s, workOrder.id)).toHaveLength(2);
    const list = await json(await s.reconciler.get(`/api/billing/statements?customerId=${s.customer.id}`));
    expect(list.statements).toMatchObject([{ id: first.id, lineCount: 2, totalReceivable: 1800, status: 'draft' }]);
  });

  test('依客戶歸戶、依完工日與結帳日歸期：結帳日 15 時 1/20 完工歸 2/15 結的那一期', async () => {
    const s = await seedBilling(h);
    await plannedExample(s);
    expect((await s.reconciler.request('PUT', `/api/customers/${s.customer.id}/billing-day`, { billingDay: 15 })).status).toBe(200);

    const january = await draft(s.reconciler, s.customer.id, '2026-01');
    expect(january.period).toEqual({ start: '2025-12-16', end: '2026-01-15' });
    expect(allLines(january)).toEqual([]);
    const february = await draft(s.reconciler, s.customer.id, '2026-02');
    expect(february.period).toEqual({ start: '2026-01-16', end: '2026-02-15' });
    expect(february.totalReceivable).toBe(1800);

    const other = await createOtherCustomerOrder(s);
    expect(allLines(await draft(s.reconciler, other, '2026-02'))).toEqual([]);
  });

  test('客戶待確認、有未授權項目的工單整張不進月結，出現在待處理清單；補上客戶後進月結', async () => {
    const s = await seedBilling(h);
    const unauthorized = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 1800, 1), laborLine(600, 1)],
      authorize: [1],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]], laborHours: 1 }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });
    const pendingPlace = await pendingCustomerPlace(s);
    const pendingCustomer = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 700, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-06', parts: [['壓縮機', 1]] }],
      completeAt: '2026-01-21T10:00:00+08:00',
      place: pendingPlace.place,
    });
    const clean = await runJob(h, s, {
      quoteLines: [partLine('電容', 450, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-07', parts: [['電容', 1]] }],
      completeAt: '2026-01-22T10:00:00+08:00',
    });

    const statement = await draft(s.reconciler, s.customer.id, '2026-01');
    expect(allLines(statement).map((l) => [l.workOrderNumber, l.description])).toEqual([[clean.workOrder.number, '電容']]);
    expect(statement.totalReceivable).toBe(450);

    const pending = (await json(await s.reconciler.get('/api/billing/pending'))).workOrders;
    expect(pending).toEqual([
      {
        workOrderId: unauthorized.workOrder.id,
        workOrderNumber: unauthorized.workOrder.number,
        siteName: '好食堂 清水店',
        customer: { id: s.customer.id, brandName: '好食堂' },
        reasons: ['unauthorized'],
        unauthorizedItems: [{ id: expect.any(String), description: '壓縮機', authorization: 'unauthorized', standardAmount: 1800 }],
      },
      {
        workOrderId: pendingCustomer.workOrder.id,
        workOrderNumber: pendingCustomer.workOrder.number,
        siteName: '新據點',
        customer: null,
        reasons: ['customer_pending'],
        unauthorizedItems: [],
      },
    ]);

    const patched = await s.counter.request('PATCH', `/api/sites/${pendingPlace.site.id}`, { customerId: s.customer.id });
    expect(patched.status).toBe(200);
    const after = await draft(s.reconciler, s.customer.id, '2026-01');
    expect(allLines(after).map((l) => l.workOrderNumber).sort((a, b) => a - b)).toEqual([pendingCustomer.workOrder.number, clean.workOrder.number].sort((a, b) => a - b));
    expect(after.sites.map((site: any) => site.siteName).sort()).toEqual(['好食堂 清水店', '新據點']);
    expect(after.totalReceivable).toBe(1150);
    const stillPending = (await json(await s.reconciler.get('/api/billing/pending'))).workOrders;
    expect(stillPending.map((p: any) => p.workOrderId)).toEqual([unauthorized.workOrder.id]);
  });

  test('先做先記、報價沒有對應項目的用料：以價目表標準價列為未授權，整張工單不進月結、出現在待處理清單', async () => {
    const s = await seedBilling(h);
    await created(await s.ownerClient.post('/api/price-list', { kind: 'part', name: '螺絲', unit: '包', unitPrice: 25, warrantyDays: 30 }));
    const unquoted = await runJob(h, s, {
      visits: [{ day: '2026-01-05', parts: [['螺絲', 4]] }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });
    const clean = await runJob(h, s, {
      quoteLines: [partLine('電容', 450, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-07', parts: [['電容', 1]] }],
      completeAt: '2026-01-22T10:00:00+08:00',
    });

    expect((await detailsOf(s, unquoted.workOrder.id)).map((d) => [d.sourceKind, d.description, d.quantity, d.unitPrice, d.standardAmount, d.quoteLineId, d.authorization])).toEqual([
      ['part', '螺絲', 4, 25, 100, null, 'unauthorized'],
    ]);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-01')).map((l) => l.workOrderNumber)).toEqual([clean.workOrder.number]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders).toEqual([
      {
        workOrderId: unquoted.workOrder.id,
        workOrderNumber: unquoted.workOrder.number,
        siteName: '好食堂 清水店',
        customer: { id: s.customer.id, brandName: '好食堂' },
        reasons: ['unauthorized'],
        unauthorizedItems: [{ id: expect.any(String), description: '螺絲', authorization: 'unauthorized', standardAmount: 100 }],
      },
    ]);
  });

  test('實際用量超過報價授權的數量：整列視為未授權，整張工單不進月結', async () => {
    const s = await seedBilling(h);
    const over = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 1800, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1], ['壓縮機', 1]] }],
      completeAt: '2026-01-20T10:00:00+08:00',
    });

    expect((await detailsOf(s, over.workOrder.id)).map((d) => [d.description, d.quantity, d.authorization])).toEqual([
      ['壓縮機', 1, 'unauthorized'],
      ['壓縮機', 1, 'unauthorized'],
    ]);
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-01'))).toEqual([]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders.map((p: any) => [p.workOrderNumber, p.reasons])).toEqual([[over.workOrder.number, ['unauthorized']]]);
  });

  test('客戶不同意的項目也不進月結（不是「同意」就不能收）', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await runJob(h, s, {
      quoteLines: [partLine('壓縮機', 1800, 1)],
      visits: [{ day: '2026-01-05', parts: [['壓縮機', 1]] }],
      sign: false,
    });
    const quote = (await json(await s.counter.get(`/api/work-orders/${workOrder.id}/quote`))).quote;
    await authorize(s.counter, workOrder.id, quote.lines[0].id, 'declined');
    await freezeAndSign(s.lead, workOrder.id);
    expect((await s.counter.post(`/api/work-orders/${workOrder.id}/complete`, {})).status).toBe(200);

    expect((await detailsOf(s, workOrder.id))[0]).toMatchObject({ authorization: 'declined', receivable: 1800 });
    expect(allLines(await draft(s.reconciler, s.customer.id, '2026-01'))).toEqual([]);
    expect((await json(await s.reconciler.get('/api/billing/pending'))).workOrders[0]).toMatchObject({ reasons: ['unauthorized'] });
  });
});

async function createOtherCustomerOrder(s: BillingWorld): Promise<string> {
  const other = (await json(await s.counter.post('/api/customers', { brandName: '別家客戶', taxId: '87654321' }))).customer;
  return other.id;
}

describe('確認與入帳', () => {
  async function confirmedStatement() {
    const s = await seedBilling(h);
    const { workOrder } = await plannedExample(s);
    const first = await draft(s.reconciler, s.customer.id, '2026-01');
    await moveClock(h, s, '2026-02-02T10:00:00+08:00');
    const res = await s.reconciler.post(`/api/billing/statements/${first.id}/confirm`, { contentHash: first.contentHash });
    expect(res.status).toBe(200);
    return { s, workOrder, first, confirmed: (await json(res)).statement };
  }

  test('確認後各列為已列月結、PDF 凍結；PDF 按據點分組、每列連到工單與服務單版本，涵蓋項目註明應收 0', async () => {
    const { s, workOrder, first, confirmed } = await confirmedStatement();

    expect(confirmed).toMatchObject({ id: first.id, status: 'confirmed', totalReceivable: 1800, confirmedAt: '2026-02-02T02:00:00.000Z' });
    expect(confirmed.pdfFileId).toBeString();
    expect((await detailsOf(s, workOrder.id)).map((d) => d.status)).toEqual(['billed', 'billed']);

    const pdf = await s.reconciler.get(`/api/billing/statements/${first.id}/pdf`);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    const text = await pdfText(pdf);
    expect(text).toContain('月結單');
    expect(text).toContain('好食堂 清水店');
    expect(text).toContain(`工單 #${workOrder.number}`);
    expect(text).toContain('服務單第 1 版');
    expect(text).toContain('合約涵蓋、應收 0');
    expect(text).toContain('標準金額 1,200');
    expect(text).toContain('合計應收：新台幣 1,800 元');
  });

  test('確認後內容與 PDF 不再改變：改客戶名稱、重跑草稿、重新產生明細都不影響；已確認的月結單不能重跑', async () => {
    const { s, workOrder, first } = await confirmedStatement();
    const frozen = new Uint8Array(await (await s.reconciler.get(`/api/billing/statements/${first.id}/pdf`)).arrayBuffer());

    await s.counter.request('PATCH', `/api/customers/${s.customer.id}`, { brandName: '改名後的客戶' });
    h.clock.advance(24 * 60 * 60 * 1000);
    const rerun = await s.reconciler.post('/api/billing/statements/draft', { customerId: s.customer.id, month: '2026-01' });
    expect(rerun.status).toBe(409);
    expect(await json(rerun)).toEqual({ error: 'statement_not_draft' });

    const sheet = (await json(await s.lead.get(`/api/work-orders/${workOrder.id}/service-sheets`))).serviceSheets.at(-1);
    const closed = (await json(await s.counter.get(`/api/work-orders/${workOrder.id}`))).workOrder;
    await withProvider(h.sql, s.provider.id, (tx) =>
      regenerateBillingDetails(tx, h.clock, s.provider.id, { ...closed, completedAt: new Date(closed.completedAt), cancelledAt: null }, {
        ...sheet,
        createdAt: new Date(sheet.createdAt),
        snapshot: { ...sheet.snapshot, charges: [] },
        signed: null,
      }),
    );
    expect(await detailsOf(s, workOrder.id)).toHaveLength(2);

    const after = new Uint8Array(await (await s.reconciler.get(`/api/billing/statements/${first.id}/pdf`)).arrayBuffer());
    expect(after).toEqual(frozen);
    const view = (await json(await s.reconciler.get(`/api/billing/statements/${first.id}`))).statement;
    expect(view.customer.brandName).toBe('好食堂');
    expect(view.totalReceivable).toBe(1800);

    await expect(h.admin`UPDATE billing_details SET receivable = 0, covered = false WHERE work_order_id = ${workOrder.id}`).rejects.toThrow();
    await expect(h.admin`DELETE FROM billing_details WHERE work_order_id = ${workOrder.id}`).rejects.toThrow();
    await expect(h.admin`UPDATE statements SET customer_brand_name = 'x' WHERE id = ${first.id}`).rejects.toThrow();
  });

  test('入帳是整張：整張月結單與各列一起變已入帳；草稿與已入帳的月結單不能再入帳或確認', async () => {
    const { s, workOrder, first } = await confirmedStatement();

    const early = await draft(s.reconciler, s.customer.id, '2026-02');
    expect((await s.reconciler.post(`/api/billing/statements/${early.id}/post`, {})).status).toBe(409);
    expect((await s.reconciler.post(`/api/billing/statements/${early.id}/confirm`, { contentHash: early.contentHash })).status).toBe(409);

    await moveClock(h, s, '2026-02-10T10:00:00+08:00');
    const posted = await s.reconciler.post(`/api/billing/statements/${first.id}/post`, {});
    expect(posted.status).toBe(200);
    expect((await json(posted)).statement).toMatchObject({ status: 'posted', postedAt: '2026-02-10T02:00:00.000Z', totalReceivable: 1800 });
    expect((await detailsOf(s, workOrder.id)).map((d) => d.status)).toEqual(['posted', 'posted']);
    expect((await s.reconciler.post(`/api/billing/statements/${first.id}/post`, {})).status).toBe(409);
    expect((await s.reconciler.post(`/api/billing/statements/${first.id}/confirm`, { contentHash: first.contentHash })).status).toBe(409);

    const log = (await json(await s.ownerClient.get('/api/operation-log'))).entries.filter((e: any) => e.action.startsWith('statement.'));
    expect(log.map((e: any) => e.action).sort()).toEqual(['statement.confirmed', 'statement.posted']);
    expect(log.find((e: any) => e.action === 'statement.confirmed')).toMatchObject({
      actorAccountId: expect.any(String),
      targetId: first.id,
      after: { status: 'confirmed', lineCount: 2, totalReceivable: 1800 },
    });
  });

  test('確認要帶看到的內容雜湊：草稿之後又變了回 statement_outdated，重跑後才能確認；沒有任何一列不能確認', async () => {
    const s = await seedBilling(h);
    await plannedExample(s);
    const seen = await draft(s.reconciler, s.customer.id, '2026-01');
    await runJob(h, s, {
      quoteLines: [partLine('電容', 450, 1)],
      authorize: [0],
      visits: [{ day: '2026-01-07', parts: [['電容', 1]] }],
      completeAt: '2026-01-22T10:00:00+08:00',
    });

    const stale = await s.reconciler.post(`/api/billing/statements/${seen.id}/confirm`, { contentHash: seen.contentHash });
    expect(stale.status).toBe(409);
    expect(await json(stale)).toEqual({ error: 'statement_outdated' });
    expect((await json(await s.reconciler.get(`/api/billing/statements/${seen.id}`))).statement.status).toBe('draft');

    const fresh = await draft(s.reconciler, s.customer.id, '2026-01');
    expect(fresh.totalReceivable).toBe(2250);
    expect((await s.reconciler.post(`/api/billing/statements/${seen.id}/confirm`, { contentHash: fresh.contentHash })).status).toBe(200);

    const empty = await draft(s.reconciler, s.customer.id, '2026-03');
    const res = await s.reconciler.post(`/api/billing/statements/${empty.id}/confirm`, { contentHash: empty.contentHash });
    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'statement_empty' });
  });

  test('並行確認同一張月結單：只有一個成功，另一個回 statement_not_draft，只留一筆確認紀錄', async () => {
    const s = await seedBilling(h);
    await plannedExample(s);
    const seen = await draft(s.reconciler, s.customer.id, '2026-01');
    const other = await h.signIn(await h.createAccount(s.provider, { roles: ['reconciler'] }));

    const results = await Promise.all([s.reconciler, other].map((c) => c.post(`/api/billing/statements/${seen.id}/confirm`, { contentHash: seen.contentHash })));

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(await json(loser)).toEqual({ error: 'statement_not_draft' });
    const log = (await json(await s.ownerClient.get('/api/operation-log'))).entries.filter((e: any) => e.action === 'statement.confirmed');
    expect(log).toHaveLength(1);
  });
});

describe('權限與隔離', () => {
  test('月結只有對帳人員與負責人：櫃檯與技師 403、未登入 401', async () => {
    const s = await seedBilling(h);
    const { workOrder } = await plannedExample(s);
    const statement = await draft(s.reconciler, s.customer.id, '2026-01');
    const reads = ['/api/billing/pending', `/api/billing/work-orders/${workOrder.id}/details`, '/api/billing/statements', `/api/billing/statements/${statement.id}`, `/api/billing/statements/${statement.id}/pdf`];
    const writes = [
      ['/api/billing/statements/draft', { customerId: s.customer.id, month: '2026-01' }],
      [`/api/billing/statements/${statement.id}/confirm`, { contentHash: statement.contentHash }],
      [`/api/billing/statements/${statement.id}/post`, {}],
    ] as const;

    for (const [name, client] of [['櫃檯', s.counter], ['技師', s.lead]] as const) {
      for (const path of reads) expect([name, path, (await client.get(path)).status]).toEqual([name, path, 403]);
      for (const [path, body] of writes) expect([name, path, (await client.post(path, body)).status]).toEqual([name, path, 403]);
    }
    for (const path of reads) expect([path, (await h.anonymous().get(path)).status]).toEqual([path, 401]);
    for (const [path, body] of writes) expect([path, (await h.anonymous().post(path, body)).status]).toEqual([path, 401]);
    for (const path of reads) expect([path, (await s.ownerClient.get(path)).status]).toEqual([path, 200]);
    expect((await s.ownerClient.post('/api/billing/statements/draft', { customerId: s.customer.id, month: '2026-01' })).status).toBe(200);
  });

  test('別家維保商看不到月結單；不存在的客戶與格式不對的請求', async () => {
    const s = await seedBilling(h);
    await plannedExample(s);
    const statement = await draft(s.reconciler, s.customer.id, '2026-01');
    const b = await h.createProvider('B 冷凍');
    const stranger = await h.signIn(await h.createAccount(b.provider, { roles: ['reconciler'] }));

    expect((await stranger.get(`/api/billing/statements/${statement.id}`)).status).toBe(404);
    expect((await stranger.get(`/api/billing/statements/${statement.id}/pdf`)).status).toBe(404);
    expect((await stranger.post(`/api/billing/statements/${statement.id}/post`, {})).status).toBe(404);
    expect((await json(await stranger.get('/api/billing/statements'))).statements).toEqual([]);
    expect((await json(await stranger.get('/api/billing/pending'))).workOrders).toEqual([]);
    expect((await stranger.post('/api/billing/statements/draft', { customerId: s.customer.id, month: '2026-01' })).status).toBe(404);
    expect((await s.reconciler.post('/api/billing/statements/draft', { customerId: s.customer.id, month: '2026-13' })).status).toBe(400);
    expect((await s.reconciler.get('/api/billing/statements/not-a-uuid')).status).toBe(404);
  });
});
