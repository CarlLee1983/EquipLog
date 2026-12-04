import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { counterLogin } from './support/env';

// 規格「技師離線草稿與重送」：1×1 的 PNG 當作現場拍的照片。
const PHOTO = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const techLogin = { email: 'tech1@e2e.test', password: 'tech-password-1' };

async function signedIn(playwright: { request: { newContext(o: { baseURL: string }): Promise<APIRequestContext> } }, baseURL: string, login: { email: string; password: string }) {
  const api = await playwright.request.newContext({ baseURL });
  const res = await api.post('/api/auth/login', { data: login });
  expect(res.status()).toBe(200);
  return api;
}

/** 櫃檯開一張指派給陳師傅的工單（清水店、一台設備）；回工單編號。 */
async function dispatchWorkOrder(counter: APIRequestContext): Promise<number> {
  const { sites } = await (await counter.get('/api/sites')).json();
  const site = sites.find((s: { name: string }) => s.name === '好食堂 清水店');
  const { technicians } = await (await counter.get('/api/work-orders/technicians')).json();
  const tech = technicians.find((t: { name: string }) => t.name === '陳師傅');
  const created = await counter.post('/api/work-orders', {
    data: { kind: 'emergency', reportedText: '冰箱不冷', siteId: site.id, leadTechnicianId: tech.id },
  });
  expect(created.status()).toBe(201);
  return (await created.json()).workOrder.number;
}

async function signInTechnician(page: Page) {
  await page.goto('/login');
  await page.getByLabel('電子郵件').fill(techLogin.email);
  await page.getByLabel('密碼').fill(techLogin.password);
  await page.getByRole('button', { name: '登入' }).click();
  await page.waitForURL((url) => url.pathname === '/');
}

/** 在線上開啟技師頁並等 Service Worker 接手（首次離線載入的前提：先在線造訪一次）。 */
async function openTechPageOnline(page: Page, number: number) {
  await page.goto('/tech');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await openWorkOrder(page, number);
}

const openWorkOrder = async (page: Page, number: number) => {
  await page.getByRole('article').filter({ hasText: `#${number} ` }).getByRole('button', { name: '開啟' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(`^#${number} `) })).toBeVisible();
};

async function fillDraft(page: Page) {
  const draft = page.getByTestId('draft');
  await draft.getByLabel('設備').selectOption({ index: 1 });
  await draft.getByPlaceholder('觀察').fill('冷凝器積塵，已清潔');
  await draft.getByLabel('照片').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: PHOTO });
  await draft.getByRole('button', { name: '記檢查' }).click();
  await expect(draft.getByText('檢查', { exact: false }).filter({ hasText: '冷凝器積塵' })).toBeVisible();
  await draft.getByPlaceholder('料件').fill('風扇馬達');
  await draft.getByRole('button', { name: '記用料' }).click();
  await expect(draft.getByText('用料', { exact: false }).filter({ hasText: '風扇馬達' })).toBeVisible();
}

async function visitsOf(tech: APIRequestContext, number: number) {
  const { workOrders } = await (await tech.get('/api/technician/work-orders')).json();
  const workOrder = workOrders.find((w: { number: number }) => w.number === number);
  const { visits } = await (await tech.get(`/api/work-orders/${workOrder.id}/visits`)).json();
  return visits as { inspections: { photoFileIds: string[] }[]; parts: unknown[] }[];
}

const setOffline = (context: BrowserContext, offline: boolean) => context.setOffline(offline);

test('開單後離線填寫並拍照、重新整理、恢復連線：最後只有一筆紀錄與一份照片', async ({ page, context, playwright, baseURL }) => {
  const counter = await signedIn(playwright, baseURL!, counterLogin);
  const number = await dispatchWorkOrder(counter);
  await signInTechnician(page);
  await openTechPageOnline(page, number);
  await expect(page.getByRole('note')).toContainText('加入主畫面');

  await setOffline(context, true);
  await page.getByRole('button', { name: '開始到場' }).click();
  await fillDraft(page);
  await expect(page.getByTestId('draft').getByRole('heading')).toContainText('本機草稿（尚未送達）');
  await expect(page.getByTestId('unsent-count')).toHaveText('1');
  await expect(page.getByText('連不上伺服器')).toBeVisible();

  // 離線重新整理：外殼由 Service Worker 提供，登入身分、今日指派、草稿都還在。
  await page.reload();
  await expect(page.getByTestId('unsent-count')).toHaveText('1');
  await expect(page.getByText('本機草稿 1 筆尚未送達')).toBeVisible();
  await openWorkOrder(page, number);
  await expect(page.getByTestId('draft')).toContainText('待送出');

  // 恢復連線：online 事件觸發重送，不需要任何操作。
  await setOffline(context, false);
  await expect(page.getByTestId('unsent-count')).toHaveText('0');
  await expect(page.getByTestId('delivered-visit')).toContainText('已送達');
  await expect(page.getByTestId('draft')).toHaveCount(0);

  const tech = await signedIn(playwright, baseURL!, techLogin);
  const visits = await visitsOf(tech, number);
  expect(visits).toHaveLength(1);
  expect(visits[0]!.parts).toHaveLength(1);
  expect(visits[0]!.inspections).toHaveLength(1);
  const [photoId] = visits[0]!.inspections[0]!.photoFileIds;
  expect(visits[0]!.inspections[0]!.photoFileIds).toHaveLength(1);
  expect((await tech.get(`/api/files/${photoId}/url`)).status()).toBe(200);
});

test('伺服器已處理但回應遺失：重送後仍只有一筆紀錄與一份照片', async ({ page, playwright, baseURL }) => {
  const counter = await signedIn(playwright, baseURL!, counterLogin);
  const number = await dispatchWorkOrder(counter);
  await signInTechnician(page);
  await openTechPageOnline(page, number);

  // 每種請求第一次都讓伺服器處理完、再把回應丟掉（客戶端看到的是網路失敗）。
  const lost = new Set<string>();
  for (const [name, pattern] of [
    ['visit', '**/api/work-orders/*/visits'],
    ['photo', '**/api/files/*'],
    ['inspection', '**/api/visits/*/inspections'],
    ['part', '**/api/visits/*/parts'],
  ] as const) {
    await page.route(pattern, async (route) => {
      if (route.request().method() !== 'GET' && !lost.has(name)) {
        lost.add(name);
        await route.fetch();
        await route.abort('connectionreset');
      } else {
        await route.fallback();
      }
    });
  }

  await page.getByRole('button', { name: '開始到場' }).click();
  await fillDraft(page);
  // 前景重送只在四個時機觸發；這裡每個請求第一次都失敗，所以按「立即重送」直到全部送達。
  await expect(async () => {
    await page.getByRole('button', { name: '立即重送' }).click();
    await expect(page.getByTestId('unsent-count')).toHaveText('0', { timeout: 1_500 });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByTestId('delivered-visit')).toHaveCount(1);
  expect([...lost].sort()).toEqual(['inspection', 'part', 'photo', 'visit']);

  const tech = await signedIn(playwright, baseURL!, techLogin);
  const visits = await visitsOf(tech, number);
  expect(visits).toHaveLength(1);
  expect(visits[0]!.parts).toHaveLength(1);
  expect(visits[0]!.inspections).toHaveLength(1);
  expect(visits[0]!.inspections[0]!.photoFileIds).toHaveLength(1);
});

test('登出：有未送達草稿先確認，確認後草稿、快取與 Service Worker 全部清空', async ({ page, playwright, baseURL }) => {
  const counter = await signedIn(playwright, baseURL!, counterLogin);
  const number = await dispatchWorkOrder(counter);
  await signInTechnician(page);
  await openTechPageOnline(page, number);

  await page.route('**/api/work-orders/*/visits', (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.fallback()));
  await page.getByRole('button', { name: '開始到場' }).click();
  await expect(page.getByTestId('unsent-count')).toHaveText('1');
  await expect(page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name))).resolves.toContain('equiplog-offline');

  await page.goto('/');
  await page.getByRole('button', { name: '登出' }).click();
  await expect(page.getByRole('alert')).toContainText('還有 1 筆草稿沒送達，登出會一併刪除');
  await page.getByRole('button', { name: '放棄草稿並登出' }).click();
  await page.waitForURL((url) => url.pathname === '/login');

  const leftovers = await page.evaluate(async () => ({
    databases: (await indexedDB.databases()).map((d) => d.name),
    caches: await caches.keys(),
    registrations: (await navigator.serviceWorker.getRegistrations()).length,
    localStorage: localStorage.length,
  }));
  expect(leftovers).toEqual({ databases: [], caches: [], registrations: 0, localStorage: 0 });
});
