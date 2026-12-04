import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock } from '../clock';
import type { Sql } from './client';

export const APP_ROLE = 'equiplog_app';
export const DEFAULT_MIGRATIONS_DIR = join(import.meta.dir, '../../migrations');

// t<票號3碼>_<序號2碼>_<描述>.sql：票號區分並行施工的票，同票內的序號決定先後。
export const MIGRATION_FILE_PATTERN = /^t\d{3}_\d{2}_[a-z0-9_]+\.sql$/;

export async function listMigrationFiles(dir: string = DEFAULT_MIGRATIONS_DIR): Promise<string[]> {
  const names = await readdir(dir);
  return names.filter((n) => n.endsWith('.sql')).sort();
}

// 角色是整個 Postgres 叢集共用的；多個 worktree 的測試庫可能同時建立，遇到並行衝突就重試。
async function ensureAppRole(admin: Sql, password: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await admin.unsafe(`
        DO $$ BEGIN
          CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
        EXCEPTION WHEN duplicate_object THEN NULL;
        END $$`);
      const [{ stmt }] = await admin`SELECT format('ALTER ROLE %I PASSWORD %L', ${APP_ROLE}::text, ${password}::text) AS stmt`;
      await admin.unsafe(stmt);
      return;
    } catch (error) {
      if (attempt >= 5) throw error;
      await Bun.sleep(100 * attempt);
    }
  }
}

/** 依檔名順序套用尚未套用的 migration，回傳這次套用的檔名。整批在同一個交易內，任一檔失敗就全部回復。 */
export async function runMigrations(
  admin: Sql,
  options: { appRolePassword: string; clock: Clock; dir?: string },
): Promise<string[]> {
  await ensureAppRole(admin, options.appRolePassword);
  const files = await listMigrationFiles(options.dir);
  const applied: string[] = [];
  await admin.begin(async (lock) => {
    // 同一個資料庫同時只允許一個 migration 在跑。
    await lock`SELECT pg_advisory_xact_lock(hashtext('equiplog-migrate'))`;
    await lock.unsafe('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL)');
    const done = new Set((await lock`SELECT name FROM schema_migrations`).map((r: { name: string }) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      const body = await Bun.file(join(options.dir ?? DEFAULT_MIGRATIONS_DIR, file)).text();
      await lock.unsafe(body);
      await lock`INSERT INTO schema_migrations (name, applied_at) VALUES (${file}, ${options.clock.now()})`;
      applied.push(file);
    }
  });
  return applied;
}
