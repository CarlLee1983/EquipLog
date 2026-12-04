import { systemClock } from '../src/clock';
import { runMigrations } from '../src/db/migrate';
import { createSql } from '../src/db/client';
import { maintenanceUrl, testAdminUrl, testAppPassword, testDbName } from './support/env';

// bun test 的 preload：確保這個 worktree 的測試資料庫存在且 migration 已套用。
const maintenance = createSql(maintenanceUrl, { max: 1 });
try {
  await maintenance`SELECT pg_advisory_lock(hashtext('equiplog-test-db-setup'))`;
  const existing = await maintenance`SELECT 1 FROM pg_database WHERE datname = ${testDbName}`;
  if (existing.length === 0) await maintenance.unsafe(`CREATE DATABASE "${testDbName}"`);
  await maintenance`SELECT pg_advisory_unlock(hashtext('equiplog-test-db-setup'))`;
} finally {
  await maintenance.close();
}

const admin = createSql(testAdminUrl, { max: 1 });
try {
  await runMigrations(admin, { appRolePassword: testAppPassword, clock: systemClock });
} finally {
  await admin.close();
}
