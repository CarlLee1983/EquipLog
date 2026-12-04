import { defineConfig } from '@playwright/test';
import { LOOPBACK, apiPort, webPort } from './support/env';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: { baseURL: `http://${LOOPBACK}:${webPort}`, locale: 'zh-TW', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: [
    {
      // 先重建並灌好資料庫，再啟動 API。
      command: 'bun seed.ts && bun api-server.ts',
      url: `http://${LOOPBACK}:${apiPort}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `bun run --cwd ../web dev --host ${LOOPBACK} --port ${webPort} --strictPort`,
      url: `http://${LOOPBACK}:${webPort}/login`,
      env: { API_PROXY_TARGET: `http://${LOOPBACK}:${apiPort}` },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
