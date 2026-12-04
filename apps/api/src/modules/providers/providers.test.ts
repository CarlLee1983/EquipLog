import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness } from '../../../test/support/harness';
import { setupProvider } from '../../../test/support/intake-fixtures';
import { testAdminUrl } from '../../../test/support/env';
import { EmailTakenError, createProviderWithOwner } from './service';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

describe('createProviderWithOwner', () => {
  test('建立維保商與負責人，密碼只存雜湊，負責人角色為 owner，時間取自注入的時鐘', async () => {
    const { provider, owner } = await createProviderWithOwner(h.admin, h.clock, {
      providerName: '冷鮮維保',
      ownerEmail: 'Boss@Example.Test',
      ownerName: '王老闆',
      password: 'a-long-password',
    });

    expect(provider.name).toBe('冷鮮維保');
    expect(owner.email).toBe('boss@example.test');
    expect(owner.roles).toEqual(['owner']);
    const [row] = await h.admin`SELECT password_hash, created_at, provider_id FROM accounts WHERE id = ${owner.id}`;
    expect(row.password_hash).not.toContain('a-long-password');
    expect(row.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(row.provider_id).toBe(provider.id);
    expect(new Date(row.created_at).toISOString()).toBe(h.clock.now().toISOString());
  });

  test('email 已被任何維保商使用時拒絕，且不留下半套維保商', async () => {
    await createProviderWithOwner(h.admin, h.clock, {
      providerName: '甲', ownerEmail: 'dup@example.test', ownerName: 'x', password: 'a-long-password',
    });

    const second = createProviderWithOwner(h.admin, h.clock, {
      providerName: '乙', ownerEmail: 'dup@example.test', ownerName: 'y', password: 'a-long-password',
    });

    await expect(second).rejects.toBeInstanceOf(EmailTakenError);
    const names = await h.admin`SELECT name FROM providers`;
    expect(names.map((r: { name: string }) => r.name)).toEqual(['甲']);
  });

  test('密碼少於 10 字元拒絕', async () => {
    const attempt = createProviderWithOwner(h.admin, h.clock, {
      providerName: '甲', ownerEmail: 'a@example.test', ownerName: 'x', password: 'short',
    });
    await expect(attempt).rejects.toThrow('密碼');
    expect(await h.admin`SELECT id FROM providers`).toHaveLength(0);
  });
});

describe('管理指令 bun src/cli/admin.ts create-provider', () => {
  async function runAdmin(args: string[], env: Record<string, string> = {}) {
    const proc = Bun.spawn(['bun', 'src/cli/admin.ts', ...args], {
      cwd: new URL('../../../', import.meta.url).pathname,
      env: { ...process.env, DATABASE_ADMIN_URL: testAdminUrl, ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  test('以環境變數給密碼建立維保商與負責人，負責人可用該密碼登入、登出', async () => {
    const result = await runAdmin(
      ['create-provider', '--name', '冷鮮維保', '--owner-email', 'boss@example.test', '--owner-name', '王老闆'],
      { OWNER_PASSWORD: 'cli-password-123' },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('冷鮮維保');
    expect(result.stdout).toContain('boss@example.test');
    expect(result.stdout).not.toContain('cli-password-123');

    const client = h.anonymous();
    const login = await client.post('/api/auth/login', { email: 'boss@example.test', password: 'cli-password-123' });
    expect(login.status).toBe(200);
    expect((await client.get('/api/auth/me')).status).toBe(200);
    expect((await client.post('/api/auth/logout')).status).toBe(204);
    expect((await client.get('/api/auth/me')).status).toBe(401);
  });

  test('沒給密碼時產生隨機初始密碼，只印出一次，且可登入', async () => {
    const result = await runAdmin(
      ['create-provider', '--name', '甲', '--owner-email', 'gen@example.test', '--owner-name', 'x'],
    );

    expect(result.code).toBe(0);
    const match = result.stdout.match(/初始密碼：(\S+)/);
    expect(match).not.toBeNull();
    const login = await h.anonymous().post('/api/auth/login', { email: 'gen@example.test', password: match![1] });
    expect(login.status).toBe(200);
  });

  test('缺必要參數時以非 0 結束並說明用法', async () => {
    const result = await runAdmin(['create-provider', '--name', '甲']);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('--owner-email');
  });
});

describe('維保商設定：回修提示天數', () => {
  test('負責人可讀可改，預設 90 天；改動進操作紀錄，沒有變更不重複記錄', async () => {
    const s = await setupProvider(h);

    const initial = await s.ownerClient.get('/api/providers/settings');
    expect([initial.status, await initial.json()]).toEqual([200, { settings: { reworkWindowDays: 90 } }]);

    const updated = await s.ownerClient.request('PUT', '/api/providers/settings', { reworkWindowDays: 30 });
    expect([updated.status, await updated.json()]).toEqual([200, { settings: { reworkWindowDays: 30 } }]);
    await s.ownerClient.request('PUT', '/api/providers/settings', { reworkWindowDays: 30 });

    const [row] = await h.admin`SELECT rework_window_days, name FROM providers WHERE id = ${s.provider.id}`;
    expect(row).toMatchObject({ rework_window_days: 30, name: 'A 冷凍' });
    const { entries } = (await (await s.ownerClient.get('/api/operation-log')).json()) as { entries: unknown[] };
    expect(entries).toMatchObject([
      { action: 'provider.settings_updated', targetId: s.provider.id, before: { reworkWindowDays: 90 }, after: { reworkWindowDays: 30 } },
    ]);
  });

  test('只有負責人：櫃檯 403、未登入 401；天數須是 1 到 3650 的整數', async () => {
    const s = await setupProvider(h);

    expect((await s.counter.get('/api/providers/settings')).status).toBe(403);
    expect((await s.counter.request('PUT', '/api/providers/settings', { reworkWindowDays: 30 })).status).toBe(403);
    expect((await h.anonymous().get('/api/providers/settings')).status).toBe(401);
    for (const reworkWindowDays of [0, -1, 3651, 1.5, '30']) {
      expect((await s.ownerClient.request('PUT', '/api/providers/settings', { reworkWindowDays })).status).toBe(400);
    }
    expect((await s.ownerClient.request('PUT', '/api/providers/settings', { reworkWindowDays: 30, name: '改名' })).status).toBe(400);
    const [row] = await h.admin`SELECT rework_window_days FROM providers WHERE id = ${s.provider.id}`;
    expect(row.rework_window_days).toBe(90);
  });

  test('app 角色只能改自己維保商的回修天數：別家的列與其他欄位都寫不進去', async () => {
    const a = await h.createProvider('A');
    const b = await h.createProvider('B');
    const crossTenant = await h.sql.begin(async (tx) => {
      await tx`SELECT set_config('app.provider_id', ${a.provider.id}, true)`;
      return tx`UPDATE providers SET rework_window_days = 7 WHERE id = ${b.provider.id}`;
    });
    expect(crossTenant.count).toBe(0);
    await expect(
      h.sql.begin(async (tx) => {
        await tx`SELECT set_config('app.provider_id', ${a.provider.id}, true)`;
        await tx`UPDATE providers SET name = '改名' WHERE id = ${a.provider.id}`;
      }),
    ).rejects.toThrow();
    const rows = await h.admin`SELECT name, rework_window_days FROM providers ORDER BY name`;
    expect(rows.map((r: any) => [r.name, r.rework_window_days])).toEqual([['A', 90], ['B', 90]]);
  });
});
