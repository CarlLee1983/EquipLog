import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { completeWorkOrder, createCustomer, createSite, createWorkOrder, setupProvider } from '../../../test/support/intake-fixtures';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();

async function created(res: Response, what: string): Promise<any> {
  if (res.status !== 201) throw new Error(`測試建立${what}失敗：${res.status} ${await res.text()}`);
  return json(res);
}

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

// 好食堂清水店（店長王小姐）派給陳師傅的一張工單，價目表有一個料件、一項工資。
async function seed() {
  const a = await setupProvider(h);
  const customer = await createCustomer(a.counter, '好食堂');
  const site = await createSite(a.counter, {
    name: '好食堂 清水店',
    address: '台中市清水區中山路 100 號',
    customerId: customer.id,
    contacts: [{ name: '王小姐', phone: '0912-111-222', role: '店長' }],
  });
  const workOrder = await createWorkOrder(a.counter, { siteId: site.id, leadTechnicianId: a.technicianAccount.id });
  const tech = await h.signIn(a.technicianAccount);
  const strangerAccount = await h.createAccount(a.provider, { name: '周師傅', roles: ['technician'] });
  const stranger = await h.signIn(strangerAccount);
  const reconciler = await h.signIn(await h.createAccount(a.provider, { roles: ['reconciler'] }));
  const capacitor = (
    await created(await a.ownerClient.post('/api/price-list', { kind: 'part', name: '啟動電容', unit: '個', unitPrice: 450, warrantyDays: 90 }), '價目表')
  ).item;
  const labor = (
    await created(await a.ownerClient.post('/api/price-list', { kind: 'labor', name: '冷凍技師工資', unit: '小時', unitPrice: 800, warrantyDays: 30 }), '價目表')
  ).item;
  return { ...a, customer, site, workOrder, tech, stranger, reconciler, capacitor, labor };
}

type World = Awaited<ReturnType<typeof seed>>;

const quotePath = (w: World, suffix = '') => `/api/work-orders/${w.workOrder.id}/quote${suffix}`;

const putQuote = (client: TestClient, w: World, body: Record<string, unknown>) => client.request('PUT', quotePath(w), body);

const freeLine = (name: string, unitPrice: number, quantity = 1) => ({ kind: 'other', name, quantity, unitPrice });

async function saveQuote(client: TestClient, w: World, baseVersion: number | null, lines: unknown[]): Promise<any> {
  const res = await putQuote(client, w, { baseVersion, lines });
  if (res.status !== 200) throw new Error(`測試存報價失敗：${res.status} ${await res.text()}`);
  return (await json(res)).quote;
}

const authorize = (client: TestClient, w: World, lineId: string, overrides: Record<string, unknown> = {}) =>
  client.post(quotePath(w, '/authorizations'), {
    lineId,
    decision: 'approved',
    method: 'phone',
    authorizer: { name: '王小姐', phone: '0912-111-222', role: '店長' },
    ...overrides,
  });

const authorizationLog = async (w: World) =>
  (await json(await w.ownerClient.get('/api/operation-log'))).entries.filter((e: any) => e.action === 'quote.authorization_recorded');

describe('報價與版本', () => {
  test('價格預設帶入價目表、可修改；也可手填其他項目；數量乘單價加總', async () => {
    const w = await seed();

    const quote = await saveQuote(w.counter, w, null, [
      { priceListItemId: w.capacitor.id, quantity: 2 },
      { priceListItemId: w.labor.id, quantity: 1.5, unitPrice: 900, name: '加班工資' },
      freeLine('運費', 200),
    ]);

    expect(quote.version).toBe(1);
    expect(quote.currentVersion).toBe(1);
    expect(quote.lines.map((l: any) => [l.position, l.kind, l.name, l.unit, l.quantity, l.unitPrice, l.amount, l.priceListItemId])).toEqual([
      [1, 'part', '啟動電容', '個', 2, 450, 900, w.capacitor.id],
      [2, 'labor', '加班工資', '小時', 1.5, 900, 1350, w.labor.id],
      [3, 'other', '運費', null, 1, 200, 200, null],
    ]);
    expect(quote.total).toBe(2450);
  });

  test('改價或追加產生新版本，舊版本內容不變，也不受價目表之後的改價或刪除影響', async () => {
    const w = await seed();
    const v1 = await saveQuote(w.counter, w, null, [{ priceListItemId: w.capacitor.id, quantity: 1 }]);

    await w.ownerClient.request('PATCH', `/api/price-list/${w.capacitor.id}`, { unitPrice: 999 });
    const v2 = await saveQuote(w.counter, w, 1, [
      { priceListItemId: w.capacitor.id, quantity: 1, unitPrice: 500 },
      freeLine('追加：清洗冷凝器', 1200),
    ]);
    await w.ownerClient.request('DELETE', `/api/price-list/${w.capacitor.id}`);

    expect(v2.version).toBe(2);
    expect(v2.currentVersion).toBe(2);
    expect(v2.total).toBe(1700);
    expect(v2.versions.map((v: any) => v.version)).toEqual([1, 2]);
    const old = (await json(await w.counter.get(quotePath(w, '?version=1')))).quote;
    expect(old.version).toBe(1);
    expect(old.currentVersion).toBe(2);
    expect(old.lines.map((l: any) => [l.name, l.unitPrice, l.amount])).toEqual([['啟動電容', 450, 450]]);
    expect(old.total).toBe(450);
    expect(old.lines[0].id).toBe(v1.lines[0].id);
    const current = (await json(await w.counter.get(quotePath(w)))).quote;
    expect(current.lines.map((l: any) => [l.name, l.unitPrice])).toEqual([['啟動電容', 500], ['追加：清洗冷凝器', 1200]]);
  });

  test('版本與項目在資料庫層只增不刪：連擁有者也改不動舊版本', async () => {
    const w = await seed();
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);

    await expect(h.admin`UPDATE quote_lines SET unit_price = 1`).rejects.toThrow();
    await expect(h.admin`DELETE FROM quote_lines`).rejects.toThrow();
    await expect(h.admin`DELETE FROM quote_versions`).rejects.toThrow();
    expect((await json(await w.counter.get(quotePath(w)))).quote.lines[0].unitPrice).toBe(1000);
  });

  test('每個新版本進操作紀錄，前後版本的項目與合計都在；內容沒變就不新增版本也不留紀錄', async () => {
    const w = await seed();
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    await saveQuote(w.counter, w, 1, [freeLine('檢修', 1500)]);
    const same = await saveQuote(w.counter, w, 2, [freeLine('檢修', 1500)]);

    expect(same.version).toBe(2);
    expect(same.versions).toHaveLength(2);
    const entries = (await json(await w.ownerClient.get('/api/operation-log'))).entries.filter((e: any) => e.action === 'quote.version_created');
    expect(entries.map((e: any) => [e.targetType, e.targetId, e.actorAccountId])).toEqual([
      ['quote', same.id, w.counterAccount.id],
      ['quote', same.id, w.counterAccount.id],
    ]);
    const line = (unitPrice: number) => ({ kind: 'other', name: '檢修', unit: null, quantity: 1, unitPrice, priceListItemId: null });
    expect(entries[1].before).toBeNull();
    expect(entries[1].after).toEqual({ version: 1, lines: [line(1000)], total: 1000 });
    expect(entries[0].before).toEqual({ version: 1, lines: [line(1000)], total: 1000 });
    expect(entries[0].after).toEqual({ version: 2, lines: [line(1500)], total: 1500 });
  });

  test('兩人以同一版本號送出，後者收到衝突且不覆蓋前者', async () => {
    const w = await seed();
    const second = await h.signIn(await h.createAccount(w.provider, { roles: ['counter'] }));
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);

    const first = await putQuote(w.counter, w, { baseVersion: 1, lines: [freeLine('檢修', 1200)] });
    const late = await putQuote(second, w, { baseVersion: 1, lines: [freeLine('檢修', 1100)] });

    expect(first.status).toBe(200);
    expect(late.status).toBe(409);
    expect(await json(late)).toEqual({ error: 'version_conflict', currentVersion: 2 });
    const current = (await json(await w.counter.get(quotePath(w)))).quote;
    expect(current.version).toBe(2);
    expect(current.lines.map((l: any) => l.unitPrice)).toEqual([1200]);
    expect(current.versions).toHaveLength(2);
    // 重新以最新版本號送出就能成功。
    expect((await putQuote(second, w, { baseVersion: 2, lines: [freeLine('檢修', 1100)] })).status).toBe(200);
  });

  test('第一次建立也比對：報價已存在時以「沒有版本」送出回衝突；沒有報價卻帶版本號回找不到', async () => {
    const w = await seed();
    expect(await json(await putQuote(w.counter, w, { baseVersion: 1, lines: [freeLine('檢修', 1)] }))).toEqual({ error: 'quote_not_found' });
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);

    const again = await putQuote(w.counter, w, { baseVersion: null, lines: [freeLine('別的', 5)] });

    expect(again.status).toBe(409);
    expect(await json(again)).toEqual({ error: 'version_conflict', currentVersion: 1 });
  });

  test('並行送出同一個版本號：恰好一個成功、一個衝突，版本號連續不重複', async () => {
    const w = await seed();
    const second = await h.signIn(await h.createAccount(w.provider, { roles: ['counter'] }));
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);

    const results = await Promise.all([
      putQuote(w.counter, w, { baseVersion: 1, lines: [freeLine('檢修', 1200)] }),
      putQuote(second, w, { baseVersion: 1, lines: [freeLine('檢修', 1300)] }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(await json(loser)).toEqual({ error: 'version_conflict', currentVersion: 2 });
    const current = (await json(await w.counter.get(quotePath(w)))).quote;
    expect(current.versions.map((v: any) => v.version)).toEqual([1, 2]);
  });

  test('並行的第一次建立也只有一個成功', async () => {
    const w = await seed();
    const second = await h.signIn(await h.createAccount(w.provider, { roles: ['counter'] }));

    const results = await Promise.all([
      putQuote(w.counter, w, { baseVersion: null, lines: [freeLine('甲', 100)] }),
      putQuote(second, w, { baseVersion: null, lines: [freeLine('乙', 200)] }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const current = (await json(await w.counter.get(quotePath(w)))).quote;
    expect(current.versions).toHaveLength(1);
  });

  test('寫報價會在工單列上排隊：鎖被占住時請求卡在鎖等待，放開後才完成', async () => {
    const w = await seed();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const gotLock = new Promise<void>((resolve) => (locked = resolve));
    const holder = h.admin.begin(async (tx) => {
      await tx`SELECT id FROM work_orders WHERE id = ${w.workOrder.id} FOR UPDATE`;
      locked();
      await held;
    });
    await gotLock;

    const pending = putQuote(w.counter, w, { baseVersion: null, lines: [freeLine('檢修', 1000)] });
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting === 0; attempt++) {
      waiting = (
        await h.admin`
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM work_orders%FOR UPDATE%' AND datname = current_database()`
      ).length;
      if (waiting === 0) await Bun.sleep(50);
    }
    release();
    await holder;

    expect(waiting).toBe(1);
    expect((await pending).status).toBe(200);
  });

  test('輸入驗證：項目不可為空、數量要正、沒有價目表項目時類型名稱單價必填、價目表項目不存在回 404', async () => {
    const w = await seed();
    const invalid = [
      { baseVersion: null, lines: [] },
      { baseVersion: null, lines: [{ kind: 'other', name: '檢修', quantity: 0, unitPrice: 1 }] },
      { baseVersion: null, lines: [{ kind: 'other', name: '檢修', quantity: 1, unitPrice: -1 }] },
      { baseVersion: null, lines: [{ kind: 'other', name: '檢修', quantity: 1 }] },
      { baseVersion: null, lines: [{ kind: 'other', quantity: 1, unitPrice: 1 }] },
      { baseVersion: null, lines: [{ name: '檢修', quantity: 1, unitPrice: 1 }] },
      { baseVersion: null, lines: [{ kind: 'part', priceListItemId: w.capacitor.id, quantity: 1 }] },
      { baseVersion: 0, lines: [freeLine('檢修', 1)] },
    ];
    for (const body of invalid) expect((await putQuote(w.counter, w, body)).status).toBe(400);

    const missing = await putQuote(w.counter, w, { baseVersion: null, lines: [{ priceListItemId: crypto.randomUUID(), quantity: 1 }] });
    expect(missing.status).toBe(404);
    expect(await json(missing)).toEqual({ error: 'price_item_not_found' });
    expect((await w.counter.get(quotePath(w))).status).toBe(404);
  });

  test('權限：櫃檯與負責人能建立與修改；技師、對帳人員被拒，未登入 401', async () => {
    const w = await seed();
    const body = { baseVersion: null, lines: [freeLine('檢修', 1000)] };

    for (const client of [w.tech, w.reconciler]) expect((await putQuote(client, w, body)).status).toBe(403);
    expect((await putQuote(h.anonymous(), w, body)).status).toBe(401);
    expect((await w.counter.get(quotePath(w))).status).toBe(404);
    expect((await putQuote(w.ownerClient, w, body)).status).toBe(200);
  });

  test('已完工的工單不能再改報價', async () => {
    const w = await seed();
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    await completeWorkOrder(h, w.workOrder.id, h.clock.now());

    const res = await putQuote(w.counter, w, { baseVersion: 1, lines: [freeLine('檢修', 2000)] });

    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'work_order_closed' });
  });

  test('維保商之間隔離：別家的人讀不到也改不到這張工單的報價', async () => {
    const w = await seed();
    const other = await setupProvider(h, 'B 冷凍');
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);

    expect((await other.counter.get(quotePath(w))).status).toBe(404);
    expect(await json(await putQuote(other.counter, w, { baseVersion: 1, lines: [freeLine('檢修', 1)] }))).toEqual({ error: 'work_order_not_found' });
  });
});

describe('技師與讀取', () => {
  test('被指派的技師、櫃檯、對帳人員可讀報價；沒被指派的技師回 not_assigned', async () => {
    const w = await seed();
    await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);

    for (const client of [w.tech, w.counter, w.reconciler, w.ownerClient]) {
      const res = await client.get(quotePath(w));
      expect(res.status).toBe(200);
      expect((await json(res)).quote.total).toBe(1000);
    }
    const stranger = await w.stranger.get(quotePath(w));
    expect(stranger.status).toBe(403);
    expect(await json(stranger)).toEqual({ error: 'not_assigned' });
  });

  test('列印 A4 報價單：含工單與版本、項目金額、授權狀態與合計，文字做 HTML 跳脫；技師不能印', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('更換 <風扇> & 馬達', 3500), { priceListItemId: w.capacitor.id, quantity: 2 }]);
    await authorize(w.counter, w, quote.lines[0].id);

    const res = await w.counter.get(quotePath(w, '/print'));
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(html).toContain('size: A4');
    expect(html).toContain('更換 &lt;風扇&gt; &amp; 馬達');
    expect(html).not.toContain('<風扇>');
    expect(html).toContain('好食堂 清水店');
    expect(html).toContain('第 1 版');
    expect(html).toContain('已授權');
    expect(html).toContain('未授權');
    expect(html).toContain('4,400');
    expect((await w.tech.get(quotePath(w, '/print'))).status).toBe(403);
  });
});

describe('授權', () => {
  test('櫃檯記錄授權：授權人快照、時間、方式、憑證完整保存並進操作紀錄；沒授權的項目標為未授權', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000), freeLine('換料', 2000)]);
    const first = quote.lines[0];
    const evidenceId = crypto.randomUUID();
    expect((await w.counter.upload('PUT', `/api/files/${evidenceId}`, SIGNATURE, 'image/png')).status).toBe(201);
    h.clock.advance(60_000);

    const res = await authorize(w.counter, w, first.id, {
      authorizer: { contactId: w.site.contacts[0].id },
      method: 'line',
      authorizedAt: '2026-01-05T10:30:00+08:00',
      evidenceFileId: evidenceId,
    });

    expect(res.status).toBe(201);
    const { authorization } = await json(res);
    expect(authorization).toMatchObject({
      quoteLineId: first.id,
      decision: 'approved',
      method: 'line',
      authorizer: { name: '王小姐', phone: '0912-111-222', role: '店長' },
      authorizedAt: '2026-01-05T02:30:00.000Z',
      evidenceFileId: evidenceId,
      recordedBy: w.counterAccount.id,
    });
    const read = (await json(await w.counter.get(quotePath(w)))).quote;
    expect(read.lines.map((l: any) => [l.name, l.authorization, l.authorizations.length])).toEqual([
      ['檢修', 'approved', 1],
      ['換料', 'unauthorized', 0],
    ]);
    expect(read.lines[0].authorizations[0]).toEqual(authorization);
    const [entry] = await authorizationLog(w);
    expect(entry).toMatchObject({ targetType: 'quote_authorization', targetId: authorization.id, actorAccountId: w.counterAccount.id, before: null });
    expect(entry.after).toEqual({
      quoteId: quote.id,
      version: 1,
      lineId: first.id,
      lineName: '檢修',
      amount: 1000,
      decision: 'approved',
      method: 'line',
      authorizer: { name: '王小姐', phone: '0912-111-222', role: '店長' },
      authorizedAt: '2026-01-05T02:30:00.000Z',
      evidenceFileId: evidenceId,
    });
  });

  test('時間省略取注入的時鐘；授權人可手打；同一項目再記一筆以最後一筆為準，兩筆都留著', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    const line = quote.lines[0];

    const declinedAt = h.clock.now().toISOString();
    const declined = await json(await authorize(w.counter, w, line.id, { decision: 'declined', authorizer: { name: '李老闆' } }));
    h.clock.advance(3600_000);
    await authorize(w.counter, w, line.id, { decision: 'approved', method: 'written', authorizer: { name: '李老闆', role: '老闆' } });

    expect(declined.authorization).toMatchObject({
      decision: 'declined',
      authorizer: { name: '李老闆', phone: null, role: null },
      authorizedAt: declinedAt,
      evidenceFileId: null,
    });
    const read = (await json(await w.counter.get(quotePath(w)))).quote.lines[0];
    expect(read.authorization).toBe('approved');
    expect(read.authorizations.map((a: any) => [a.decision, a.method])).toEqual([['declined', 'phone'], ['approved', 'written']]);
  });

  test('授權人是快照：聯絡人之後改名或刪除，授權記錄與操作紀錄仍是當時的內容', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    await authorize(w.counter, w, quote.lines[0].id, { authorizer: { contactId: w.site.contacts[0].id } });

    await w.counter.request('PATCH', `/api/sites/${w.site.id}/contacts/${w.site.contacts[0].id}`, { name: '王店長', phone: '0900-000-000' });
    await w.counter.request('DELETE', `/api/sites/${w.site.id}/contacts/${w.site.contacts[0].id}`);

    const read = (await json(await w.counter.get(quotePath(w)))).quote.lines[0];
    expect(read.authorizations[0].authorizer).toEqual({ name: '王小姐', phone: '0912-111-222', role: '店長' });
    expect((await authorizationLog(w))[0].after.authorizer).toEqual({ name: '王小姐', phone: '0912-111-222', role: '店長' });
  });

  test('客戶新增的聯絡人出現在授權人清單，可直接挑選；別據點的聯絡人不能挑', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    const { contact } = await json(
      await w.counter.post(`/api/customers/${w.customer.id}/contacts`, { name: '總公司採購', phone: '02-2345-6789', role: '採購' }),
    );
    const otherSite = await createSite(w.counter, { name: '好食堂 沙鹿店', address: '台中市沙鹿區光華路 50 號', customerId: w.customer.id, contacts: [{ name: '沙鹿店長' }] });

    const authorizers = (await json(await w.counter.get(`/api/work-orders/${w.workOrder.id}/authorizers`))).authorizers;
    const picked = await authorize(w.counter, w, quote.lines[0].id, { authorizer: { contactId: contact.id } });
    const foreign = await authorize(w.counter, w, quote.lines[0].id, { authorizer: { contactId: otherSite.contacts[0].id } });

    expect(authorizers).toEqual([
      { contactId: w.site.contacts[0].id, name: '王小姐', phone: '0912-111-222', role: '店長', source: 'site' },
      { contactId: contact.id, name: '總公司採購', phone: '02-2345-6789', role: '採購', source: 'customer' },
    ]);
    expect(picked.status).toBe(201);
    expect((await json(picked)).authorization.authorizer).toEqual({ name: '總公司採購', phone: '02-2345-6789', role: '採購' });
    expect(foreign.status).toBe(404);
    expect(await json(foreign)).toEqual({ error: 'contact_not_found' });
  });

  test('授權綁在「報價版本 × 項目」：新版本的項目不繼承舊版本的授權，舊版本的仍保留', async () => {
    const w = await seed();
    const v1 = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    await authorize(w.counter, w, v1.lines[0].id);

    const v2 = await saveQuote(w.counter, w, 1, [freeLine('檢修', 1000), freeLine('追加：換風扇', 2500)]);

    expect(v2.lines.map((l: any) => l.authorization)).toEqual(['unauthorized', 'unauthorized']);
    const old = (await json(await w.counter.get(quotePath(w, '?version=1')))).quote;
    expect(old.lines[0].authorization).toBe('approved');
    expect((await authorizationLog(w))[0].after).toMatchObject({ version: 1, lineName: '檢修' });
  });

  test('輸入驗證與找不到：憑證檔不存在、項目不屬於這張工單、方式與決定不合法', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    const lineId = quote.lines[0].id;
    const otherOrder = await createWorkOrder(w.counter, { siteId: w.site.id });
    const otherQuote = (
      await json(await w.counter.request('PUT', `/api/work-orders/${otherOrder.id}/quote`, { baseVersion: null, lines: [freeLine('別張', 1)] }))
    ).quote;

    const noFile = await authorize(w.counter, w, lineId, { evidenceFileId: crypto.randomUUID() });
    const wrongOrder = await authorize(w.counter, w, otherQuote.lines[0].id);

    expect(noFile.status).toBe(404);
    expect(await json(noFile)).toEqual({ error: 'evidence_not_found' });
    expect(wrongOrder.status).toBe(404);
    expect(await json(wrongOrder)).toEqual({ error: 'line_not_found' });
    for (const bad of [{ method: 'fax' }, { decision: 'maybe' }, { authorizer: { name: ' ' } }, { authorizer: undefined }, { lineId: 'x' }]) {
      expect((await authorize(w.counter, w, lineId, bad)).status).toBe(400);
    }
    expect(await authorizationLog(w)).toEqual([]);
  });

  test('已完工的工單不能再記授權；對帳人員與未登入被拒', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);

    expect((await authorize(w.reconciler, w, quote.lines[0].id)).status).toBe(403);
    expect((await authorize(h.anonymous(), w, quote.lines[0].id)).status).toBe(401);
    await completeWorkOrder(h, w.workOrder.id, h.clock.now());
    const closed = await authorize(w.counter, w, quote.lines[0].id);

    expect(closed.status).toBe(409);
    expect(await json(closed)).toEqual({ error: 'work_order_closed' });
    expect(await authorizationLog(w)).toEqual([]);
  });

  test('技師只能記錄「現場簽名」：其他方式被拒且沒有留下任何記錄，同樣的請求改成現場簽名就成功', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('追加：換風扇', 2500)]);
    const lineId = quote.lines[0].id;

    for (const method of ['phone', 'line', 'written']) {
      const refused = await authorize(w.tech, w, lineId, { method });
      expect(refused.status).toBe(403);
      expect(await json(refused)).toEqual({ error: 'method_not_allowed' });
    }
    expect(await authorizationLog(w)).toEqual([]);
    expect((await json(await w.counter.get(quotePath(w)))).quote.lines[0].authorization).toBe('unauthorized');

    const onSite = await authorize(w.tech, w, lineId, { method: 'on_site_signature' });

    expect(onSite.status).toBe(201);
    expect((await json(onSite)).authorization).toMatchObject({ method: 'on_site_signature', recordedBy: w.technicianAccount.id });
    expect((await authorizationLog(w))[0]).toMatchObject({ actorAccountId: w.technicianAccount.id });
  });

  test('技師的邊界：沒被指派的技師連現場簽名也不行；技師看得到授權人候選；同時有櫃檯角色的帳號不受方式限制', async () => {
    const w = await seed();
    const quote = await saveQuote(w.counter, w, null, [freeLine('檢修', 1000)]);
    const lineId = quote.lines[0].id;
    const both = await h.signIn(await h.createAccount(w.provider, { roles: ['technician', 'counter'] }));

    const stranger = await authorize(w.stranger, w, lineId, { method: 'on_site_signature' });
    const authorizers = await w.tech.get(`/api/work-orders/${w.workOrder.id}/authorizers`);

    expect(stranger.status).toBe(403);
    expect(await json(stranger)).toEqual({ error: 'not_assigned' });
    expect(authorizers.status).toBe(200);
    expect((await json(authorizers)).authorizers.map((a: any) => a.name)).toEqual(['王小姐']);
    expect((await w.stranger.get(`/api/work-orders/${w.workOrder.id}/authorizers`)).status).toBe(403);
    expect((await authorize(both, w, lineId, { method: 'phone' })).status).toBe(201);
    expect(await authorizationLog(w)).toHaveLength(1);
  });
});
