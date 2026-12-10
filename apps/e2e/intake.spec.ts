import { networkInterfaces } from 'node:os';
import { expect, test } from '@playwright/test';
import { apiPort, counterLogin, webPort } from './support/env';

const TARGET_SECONDS = 60;

test('櫃檯只用鍵盤，從輸入搜尋到完成派工', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('電子郵件').fill(counterLogin.email);
  await page.getByLabel('密碼').fill(counterLogin.password);
  await page.getByRole('button', { name: '登入' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await page.goto('/intake');
  await expect(page.getByRole('combobox', { name: '搜尋' })).toBeFocused();

  // 從這裡開始只用鍵盤，計時到畫面出現「已建立工單」。
  const startedAt = Date.now();
  await page.keyboard.type('清水 冰箱');
  await expect(page.getByRole('option', { name: /大冰箱/ })).toBeVisible();
  await page.keyboard.press('Enter'); // 預設停在第一台命中的設備
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter'); // 複選第二台
  await expect(page.getByRole('option', { name: /已選/ })).toHaveCount(2);

  await page.keyboard.press('Tab'); // 跳到報修原話
  await expect(page.getByLabel('報修原話')).toBeFocused();
  await page.keyboard.type('兩台冰箱都不冷了，裡面 12 度');
  await page.keyboard.press('Tab'); // 報修人
  await page.keyboard.type('王小姐');
  await page.keyboard.press('Tab'); // 電話（挑到聯絡人時自動帶入）
  await page.keyboard.press('Tab'); // 主責技師（單選，預設「先不派工」）
  await expect(page.getByRole('radio', { name: '（先不派工）' })).toBeFocused();
  await page.keyboard.press('ArrowDown'); // 選第一位技師（陳師傅）
  await expect(page.getByRole('radio', { name: '陳師傅' })).toBeChecked();
  await page.keyboard.press('Control+Enter');

  await expect(page.getByRole('status').filter({ hasText: '已建立工單 #1（已派工給 陳師傅）' })).toBeVisible();
  const seconds = (Date.now() - startedAt) / 1000;
  console.log(`接單耗時 ${seconds.toFixed(1)} 秒（目標 ${TARGET_SECONDS} 秒內）`);
  expect(seconds).toBeLessThan(TARGET_SECONDS);

  const { workOrders } = await (await page.request.get('/api/work-orders')).json();
  expect(workOrders).toHaveLength(1);
  expect(workOrders[0]).toMatchObject({
    kind: 'emergency',
    status: 'dispatched',
    reportedText: '兩台冰箱都不冷了，裡面 12 度',
    site: { name: '好食堂 清水店' },
    reporter: { name: '王小姐', phone: '0912-111-222', role: '店長' },
  });
  expect(workOrders[0].equipmentIds).toHaveLength(2);
});

test('e2e 伺服器只聽 loopback：用本機對外網卡位址連不上', async () => {
  const external = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal);
  test.skip(!external, '這台機器沒有對外網卡');
  for (const port of [apiPort, webPort]) {
    await expect(fetch(`http://${external!.address}:${port}/`)).rejects.toThrow();
  }
});
