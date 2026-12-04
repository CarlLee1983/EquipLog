import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';

// 與 API 測試相同的做法：每個 worktree 用自己的資料庫與埠，共用同一個 Postgres／MinIO 容器。
// 從 apps/e2e 執行（bun run e2e 或 bun run test）。
const repoRoot = resolve(process.cwd(), '../..');
const slug = basename(repoRoot).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 30);
const hash = createHash('sha1').update(repoRoot).digest('hex');

const host = process.env.TEST_PG_HOST ?? '127.0.0.1';
const port = process.env.TEST_PG_PORT ?? process.env.PG_PORT ?? '55432';
const adminPassword = process.env.PG_ADMIN_PASSWORD ?? 'equiplog_dev';
const appPassword = process.env.APP_DB_PASSWORD ?? 'equiplog_app_dev';

export const e2eDbName = process.env.E2E_DB_NAME ?? `equiplog_e2e_${slug}_${hash.slice(0, 8)}`;
export const maintenanceUrl = `postgres://equiplog:${adminPassword}@${host}:${port}/postgres`;
export const e2eAdminUrl = `postgres://equiplog:${adminPassword}@${host}:${port}/${e2eDbName}`;
export const e2eAppUrl = `postgres://equiplog_app:${appPassword}@${host}:${port}/${e2eDbName}`;
export const e2eAppPassword = appPassword;

// 埠依路徑雜湊落在 40000–49999，避開 compose 的固定埠，多個 worktree 同時跑不會互撞（可用環境變數覆寫）。
const base = 40000 + (parseInt(hash.slice(8, 12), 16) % 5000) * 2;
export const apiPort = Number(process.env.E2E_API_PORT ?? base);
export const webPort = Number(process.env.E2E_WEB_PORT ?? base + 1);

export const LOOPBACK = '127.0.0.1';

export const counterLogin = { email: 'counter@e2e.test', password: 'counter-password-1' };
