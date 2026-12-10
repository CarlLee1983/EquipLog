import { createApp } from './app';
import { systemClock } from './clock';
import { loadConfig } from './config';
import { createSql } from './db/client';
import { createS3Storage } from './storage/object-storage';

const config = loadConfig();
const app = createApp({ sql: createSql(config.databaseUrl), clock: systemClock, storage: createS3Storage(config.s3), config });

const server = Bun.serve({ port: config.port, fetch: app.fetch });
console.log(`api listening on ${server.url}`);
