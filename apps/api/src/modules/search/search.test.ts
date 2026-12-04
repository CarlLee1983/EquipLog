import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness } from '../../../test/support/harness';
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

const DAY_MS = 24 * 60 * 60 * 1000;

/** 規格的虛構情境：好食堂的清水店（三台相似設備）、沙鹿店，與加盟主的梧棲店。 */
async function seedScenario() {
  const a = await setupProvider(h);
  const fridge = await createCategory(a.ownerClient, '冷藏櫃');
  const freezer = await createCategory(a.ownerClient, '冷凍櫃');
  const iceMaker = await createCategory(a.ownerClient, '製冰機');
  const hq = await createCustomer(a.counter, '好食堂');
  const franchisee = await createCustomer(a.counter, '阿明小吃店');

  const qingshui = await createSite(a.counter, {
    name: '好食堂 清水店',
    address: '台中市清水區中山路 100 號',
    phone: '04-2622-1111',
    customerId: hq.id,
    contacts: [{ name: '王小姐', phone: '0912-111-222', role: '店長' }],
  });
  const shalu = await createSite(a.counter, {
    name: '好食堂 沙鹿店',
    address: '台中市沙鹿區光華路 50 號',
    phone: '04-2662-2222',
    customerId: hq.id,
  });
  const wuqi = await createSite(a.counter, {
    name: '好食堂 梧棲店',
    address: '台中市梧棲區文化路 8 號',
    phone: '04-2656-3333',
    customerId: franchisee.id,
  });

  // 清水店：冰淇淋櫃先建、大冰箱後建；搜尋「冰箱」時命中的大冰箱要排到前面。
  const iceCreamCabinet = await createEquipment(a.counter, qingshui.id, freezer, {
    brand: '瑞興',
    model: 'SF-200 臥式',
    aliases: ['冰淇淋櫃'],
    location: '外場櫃台下',
  });
  const bigFridge = await createEquipment(a.counter, qingshui.id, fridge, {
    brand: '大同',
    model: 'RF-400 四門',
    serialNumber: 'TD2301-0087',
    aliases: ['大冰箱', '前面那台'],
    location: '廚房入口左側',
  });
  const backFridge = await createEquipment(a.counter, qingshui.id, fridge, {
    brand: '大同',
    model: 'RF-400 四門',
    serialNumber: 'TD2301-0091',
    aliases: ['後面冰箱'],
    location: '後場洗碗區旁',
  });
  const shaluFridge = await createEquipment(a.counter, shalu.id, fridge, { brand: '大同', model: 'RF-400 四門', aliases: ['大冰箱'] });
  const shaluIce = await createEquipment(a.counter, shalu.id, iceMaker, { brand: 'Hoshizaki', model: 'IM-45', serialNumber: 'HZ45-99120', aliases: ['製冰機'] });
  await createEquipment(a.counter, wuqi.id, fridge, { aliases: ['冰箱'] });

  return { ...a, qingshui, shalu, wuqi, iceCreamCabinet, bigFridge, backFridge, shaluFridge, shaluIce };
}

const names = (body: any) => body.sites.map((s: any) => s.name);

describe('接單搜尋：關鍵字比對', () => {
  test('「清水 冰箱」只回清水店，且命中「冰箱」的設備排在沒命中的前面', async () => {
    const s = await seedScenario();

    const res = await s.counter.get(`/api/search?q=${encodeURIComponent('清水 冰箱')}`);

    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(names(body)).toEqual(['好食堂 清水店']);
    const [site] = body.sites;
    expect(site).toMatchObject({
      id: s.qingshui.id,
      address: '台中市清水區中山路 100 號',
      phone: '04-2622-1111',
      customer: { id: expect.any(String), brandName: '好食堂' },
    });
    const byOrder = site.equipment.map((e: any) => [e.aliases[0], e.matched]);
    expect(byOrder.slice(0, 2).sort()).toEqual([
      ['大冰箱', true],
      ['後面冰箱', true],
    ].sort());
    expect(byOrder[2]).toEqual(['冰淇淋櫃', false]);
  });

  test('多個關鍵字都要命中：清水店沒有製冰機，所以「清水 製冰機」沒有結果；「製冰機」單獨搜到沙鹿店', async () => {
    const s = await seedScenario();

    const none: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent('清水 製冰機')}`)).json();
    const only: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent('製冰機')}`)).json();

    expect(none.sites).toEqual([]);
    expect(names(only)).toEqual(['好食堂 沙鹿店']);
  });

  test('兩個關鍵字可以分別命中據點與該據點的設備，也可以分別命中同據點的不同設備', async () => {
    const s = await seedScenario();

    const siteAndEquipment: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent('沙鹿 IM-45')}`)).json();
    const twoEquipment: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent('冰淇淋 洗碗')}`)).json();

    expect(names(siteAndEquipment)).toEqual(['好食堂 沙鹿店']);
    expect(names(twoEquipment)).toEqual(['好食堂 清水店']);
  });

  test.each([
    ['據點電話（去掉連字號）', '26221111', ['好食堂 清水店']],
    ['據點地址', '光華路', ['好食堂 沙鹿店']],
    ['聯絡人姓名', '王小姐', ['好食堂 清水店']],
    ['聯絡人電話（去掉連字號）', '0912111222', ['好食堂 清水店']],
    ['設備種類', '冷凍櫃', ['好食堂 清水店']],
    ['品牌與型號（忽略大小寫與連字號）', 'hoshizaki im45', ['好食堂 沙鹿店']],
    ['序號（忽略大小寫）', 'td2301-0091', ['好食堂 清水店']],
    ['別名', '前面那台', ['好食堂 清水店']],
    ['店內位置', '洗碗區', ['好食堂 清水店']],
  ])('可用%s搜到據點', async (_label, query, expected) => {
    const s = await seedScenario();

    const body: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent(query)}`)).json();

    expect(names(body)).toEqual(expected);
  });

  test('沒有關鍵字（空白、只有連字號）回空清單，不會回全部據點', async () => {
    const s = await seedScenario();

    for (const q of ['', '   ', '-', ' - - ']) {
      const body: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent(q)}`)).json();
      expect([q, body.sites]).toEqual([q, []]);
    }
  });

  test('設備卡只露出序號末四碼，不回完整序號', async () => {
    const s = await seedScenario();

    const body: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent('TD2301-0087')}`)).json();

    const card = body.sites[0].equipment.find((e: any) => e.id === s.bigFridge.id);
    expect(card).toMatchObject({ serialLast4: '0087', categoryName: '冷藏櫃', brand: '大同', model: 'RF-400 四門', location: '廚房入口左側' });
    expect(JSON.stringify(body)).not.toContain('TD2301');
  });
});

describe('接單搜尋：權限與租戶隔離', () => {
  test('只有櫃檯（含負責人）能搜尋：技師與對帳人員 403，未登入 401', async () => {
    const s = await seedScenario();
    const technician = await h.signIn(s.technicianAccount);
    const reconciler = await h.signIn(await h.createAccount(s.provider, { roles: ['reconciler'] }));
    const q = `/api/search?q=${encodeURIComponent('清水')}`;

    expect((await technician.get(q)).status).toBe(403);
    expect((await reconciler.get(q)).status).toBe(403);
    expect((await h.anonymous().get(q)).status).toBe(401);
    expect((await s.ownerClient.get(q)).status).toBe(200);
  });

  test('B 維保商的櫃檯搜不到 A 的據點與設備', async () => {
    await seedScenario();
    const b = await setupProvider(h, 'B 冷凍');

    const body: any = await (await b.counter.get(`/api/search?q=${encodeURIComponent('清水')}`)).json();

    expect(body.sites).toEqual([]);
  });
});

describe('接單搜尋：同據點未結工單、最近處置與回修提示', () => {
  test('同據點的未結工單列在據點下，已完工與已取消的不列；別的據點的工單不混入', async () => {
    const s = await seedScenario();
    const open = await createWorkOrder(s.counter, { siteId: s.qingshui.id, equipmentIds: [s.bigFridge.id], reportedText: '大冰箱不冷' });
    const done = await createWorkOrder(s.counter, { siteId: s.qingshui.id, reportedText: '舊單' });
    await completeWorkOrder(h, done.id, h.clock.now());
    const cancelled = await createWorkOrder(s.counter, { siteId: s.qingshui.id, reportedText: '取消的單' });
    await h.admin`UPDATE work_orders SET status = 'cancelled' WHERE id = ${cancelled.id}`;
    await createWorkOrder(s.counter, { siteId: s.shalu.id, reportedText: '沙鹿的單' });

    const body: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent('清水')}`)).json();

    expect(body.sites[0].openWorkOrders).toEqual([
      expect.objectContaining({ id: open.id, number: open.number, kind: 'emergency', status: 'pending_dispatch', reportedText: '大冰箱不冷', equipmentIds: [s.bigFridge.id] }),
    ]);
  });

  test('設備卡帶最近一筆工單（來電時間最新者），沒有工單的設備為 null', async () => {
    const s = await seedScenario();
    await createWorkOrder(s.counter, { siteId: s.qingshui.id, equipmentIds: [s.bigFridge.id], reportedText: '舊的', calledAt: '2026-01-01T09:00:00+08:00' });
    const newer = await createWorkOrder(s.counter, { siteId: s.qingshui.id, equipmentIds: [s.bigFridge.id], reportedText: '新的', calledAt: '2026-01-03T09:00:00+08:00' });

    const body: any = await (await s.counter.get(`/api/search?q=${encodeURIComponent('清水')}`)).json();

    const cards = Object.fromEntries(body.sites[0].equipment.map((e: any) => [e.id, e]));
    expect(cards[s.bigFridge.id].lastWorkOrder).toMatchObject({ id: newer.id, reportedText: '新的' });
    expect(cards[s.backFridge.id].lastWorkOrder).toBeNull();
  });

  describe('回修提示（設備近 90 天內有完工工單，邊界依注入的時鐘）', () => {
    async function hintAfter(daysSinceCompletion: number, extraMs = 0, completeAtOnly = true) {
      const s = await seedScenario();
      const order = await createWorkOrder(s.counter, { siteId: s.qingshui.id, equipmentIds: [s.bigFridge.id] });
      const completedAt = h.clock.now();
      if (completeAtOnly) await completeWorkOrder(h, order.id, completedAt);
      h.clock.advance(daysSinceCompletion * DAY_MS + extraMs);
      const counter = await h.signIn(s.counterAccount); // 時鐘往前走後原本的登入已過期
      const body: any = await (await counter.get(`/api/search?q=${encodeURIComponent('清水')}`)).json();
      const cards = Object.fromEntries(body.sites[0].equipment.map((e: any) => [e.id, e]));
      return { s, order, cards };
    }

    test('完工後第 89 天出現提示，並指向那張完工工單', async () => {
      const { s, order, cards } = await hintAfter(89);
      expect(cards[s.bigFridge.id].reworkHint).toMatchObject({ id: order.id, status: 'completed' });
    });

    test('剛好滿 90 天仍出現提示；多 1 秒就不出現', async () => {
      const exactly = await hintAfter(90);
      expect(exactly.cards[exactly.s.bigFridge.id].reworkHint).toMatchObject({ id: exactly.order.id });

      const over = await hintAfter(90, 1000);
      expect(over.cards[over.s.bigFridge.id].reworkHint).toBeNull();
    });

    test('只有完工的工單才算：未結工單不觸發提示；工單沒有包含的設備也不會有提示', async () => {
      const { s, cards } = await hintAfter(1, 0, false);
      expect(cards[s.bigFridge.id].reworkHint).toBeNull();

      const done = await hintAfter(1);
      expect(done.cards[done.s.backFridge.id].reworkHint).toBeNull();
    });

    test('天數依維保商的設定（rework_window_days）：設 30 天時第 31 天不提示、第 30 天仍提示', async () => {
      const s = await seedScenario();
      await h.admin`UPDATE providers SET rework_window_days = 30 WHERE id = ${s.provider.id}`;
      const order = await createWorkOrder(s.counter, { siteId: s.qingshui.id, equipmentIds: [s.bigFridge.id] });
      await completeWorkOrder(h, order.id, h.clock.now());
      const hint = async () => {
        const counter = await h.signIn(s.counterAccount); // 時鐘往前走後原本的登入已過期
        const body: any = await (await counter.get(`/api/search?q=${encodeURIComponent('清水')}`)).json();
        return body.sites[0].equipment.find((e: any) => e.id === s.bigFridge.id).reworkHint;
      };

      h.clock.advance(30 * DAY_MS);
      expect(await hint()).toMatchObject({ id: order.id });
      h.clock.advance(DAY_MS);
      expect(await hint()).toBeNull();
    });
  });
});
