// e2e 用的 API 伺服器：只聽 loopback，連 seed.ts 建好的資料庫。以 bun 執行：bun api-server.ts
import { createApp } from '../api/src/app';
import { systemClock } from '../api/src/clock';
import { loadConfig } from '../api/src/config';
import { createSql } from '../api/src/db/client';
import { createS3Storage } from '../api/src/storage/object-storage';
import { LOOPBACK, apiPort, e2eAppUrl } from './support/env';

const config = loadConfig({ ...process.env, DATABASE_URL: e2eAppUrl });
const app = createApp({ sql: createSql(config.databaseUrl), clock: systemClock, storage: createS3Storage(config.s3), config });

const server = Bun.serve({ hostname: LOOPBACK, port: apiPort, fetch: app.fetch });
console.log(`e2e api listening on ${server.url}`);
