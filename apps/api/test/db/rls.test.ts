import { beforeEach, describe, expect, test } from 'bun:test';
import { withProvider } from '../../src/db/tenant';
import { createHarness, type Harness } from '../support/harness';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

describe('RLS 隔離（ADR 0001）', () => {
  test('app 連線角色不是超級使用者、不繞過 RLS、也不是表的擁有者', async () => {
    const [role] = await h.sql`
      SELECT r.rolsuper, r.rolbypassrls, r.rolname,
             (SELECT tableowner FROM pg_tables WHERE tablename = 'accounts') AS accounts_owner
      FROM pg_roles r WHERE r.rolname = current_user`;
    expect(role.rolname).toBe('equiplog_app');
    expect(role.rolsuper).toBe(false);
    expect(role.rolbypassrls).toBe(false);
    expect(role.accounts_owner).not.toBe('equiplog_app');
  });

  test('以 A 維保商設定、不加任何篩選，只查得到 A 的帳號，查不到 B 的列', async () => {
    const a = await h.createProvider('A 冷凍');
    const b = await h.createProvider('B 冷凍');
    await h.createAccount(a.provider, { email: 'a-counter@example.test', roles: ['counter'] });
    await h.createAccount(b.provider, { email: 'b-counter@example.test', roles: ['counter'] });

    const rows = await withProvider(h.sql, a.provider.id, (tx) => tx`SELECT email FROM accounts ORDER BY email`);
    expect(rows.map((r: { email: string }) => r.email)).toEqual(['a-counter@example.test', a.owner.email].sort());
    const providers = await withProvider(h.sql, a.provider.id, (tx) => tx`SELECT name FROM providers`);
    expect(providers.map((r: { name: string }) => r.name)).toEqual(['A 冷凍']);
  });

  test('sessions 也依維保商隔離', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();
    await h.signIn(a.owner);
    await h.signIn(b.owner);

    const seenByA = await withProvider(h.sql, a.provider.id, (tx) => tx`SELECT provider_id FROM sessions`);
    expect(seenByA.map((r: { provider_id: string }) => r.provider_id)).toEqual([a.provider.id]);
  });

  test('沒設定目前維保商時，什麼都看不到（預設拒絕）', async () => {
    await h.createProvider();
    expect(await h.sql`SELECT id FROM accounts`).toHaveLength(0);
    expect(await h.sql`SELECT id FROM providers`).toHaveLength(0);
    expect(await h.sql`SELECT token_hash FROM sessions`).toHaveLength(0);
  });

  test('在 A 的交易裡不能寫入屬於 B 的列（WITH CHECK）', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();
    const insertForB = withProvider(
      h.sql,
      a.provider.id,
      (tx) => tx`
        INSERT INTO accounts (provider_id, email, name, password_hash, roles, created_at)
        VALUES (${b.provider.id}, 'intruder@example.test', 'x', 'x', ${tx.array(['counter'], 'TEXT')}, ${h.clock.now()})`,
    );
    await expect(insertForB).rejects.toThrow();
    const [count] = await h.admin`SELECT count(*)::int AS n FROM accounts WHERE email = 'intruder@example.test'`;
    expect(count.n).toBe(0);
  });

  test('交易結束後 app.provider_id 不會殘留到下一個使用同連線的請求', async () => {
    const a = await h.createProvider();
    await withProvider(h.sql, a.provider.id, (tx) => tx`SELECT 1`);
    const [leak] = await h.sql`SELECT current_setting('app.provider_id', true) AS value`;
    expect(leak.value ?? '').toBe('');
  });

  test('防呆：凡有 provider_id 欄位的資料表都必須啟用 RLS 並有 policy，且 app 角色不得擁有 DDL 權限', async () => {
    const tables = await h.admin`
      SELECT c.relname, c.relrowsecurity,
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      WHERE c.relkind = 'r' AND c.relname <> 'schema_migrations'
        AND (c.relname = 'providers'
             OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'provider_id' AND NOT a.attisdropped))`;
    expect(tables.map((t: { relname: string }) => t.relname)).toEqual(expect.arrayContaining(['providers', 'accounts', 'sessions']));
    for (const t of tables) {
      expect([t.relname, t.relrowsecurity, t.policies > 0]).toEqual([t.relname, true, true]);
    }
    const [{ can_create }] = await h.sql`SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS can_create`;
    expect(can_create).toBe(false);
  });
});
