import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATION_FILE_PATTERN, listMigrationFiles, runMigrations } from '../../src/db/migrate';
import { ROLES } from '../../src/modules/auth/roles';
import { getAdminSql } from '../support/harness';
import { createTestClock } from '../support/clock';
import { testAppPassword } from '../support/env';

describe('migration', () => {
  test.each(['accounts', 'account_invitations'])('%s.roles 的 CHECK 與 ROLES 常數是同一組值', async (table) => {
    const [row] = await getAdminSql()`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = ${table}::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%roles%'`;
    const allowed = [...(row.def as string).matchAll(/'(\w+)'::text/g)].map((m) => m[1]);
    expect(allowed.sort()).toEqual([...ROLES].sort());
  });

  test('檔名符合 t<票號3碼>_<序號2碼>_<描述>.sql，且沒有重複的票號＋序號', async () => {
    const files = await listMigrationFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect([f, MIGRATION_FILE_PATTERN.test(f)]).toEqual([f, true]);
    const keys = files.map((f) => f.slice(0, 7));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('已套用的 migration 重跑不會再套用任何檔案', async () => {
    const applied = await runMigrations(getAdminSql(), { appRolePassword: testAppPassword, clock: createTestClock() });
    expect(applied).toEqual([]);
  });

  test('樂觀排序：之後才合併進來、檔名排在已套用檔之前的 migration 仍會被套用', async () => {
    const admin = getAdminSql();
    const dir = await mkdtemp(join(tmpdir(), 'mig-'));
    await Bun.write(join(dir, 't000_01_early.sql'), 'CREATE TABLE IF NOT EXISTS mig_probe (id int);');
    try {
      const clock = createTestClock(new Date('2031-03-01T08:00:00Z'));
      const applied = await runMigrations(admin, { appRolePassword: testAppPassword, clock, dir });
      expect(applied).toEqual(['t000_01_early.sql']);
      // 套用時間由注入的時鐘寫入，不用資料庫的 now()。
      const [record] = await admin`SELECT applied_at FROM schema_migrations WHERE name = 't000_01_early.sql'`;
      expect(record.applied_at.toISOString()).toBe('2031-03-01T08:00:00.000Z');
      const [row] = await admin`SELECT to_regclass('public.mig_probe') AS t`;
      expect(row.t).toBe('mig_probe');
    } finally {
      await admin`DROP TABLE IF EXISTS mig_probe`;
      await admin`DELETE FROM schema_migrations WHERE name = 't000_01_early.sql'`;
      await rm(dir, { recursive: true });
    }
  });
});
