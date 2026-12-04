import { beforeEach, describe, expect, test } from 'bun:test';
import { withProvider } from '../../db/tenant';
import { createHarness, type Harness } from '../../../test/support/harness';

async function jsonOf(res: Response): Promise<any> {
  return res.json();
}

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

async function seedChanges() {
  const a = await h.createProvider('A');
  const target = await h.createAccount(a.provider, { roles: ['counter'] });
  const owner = await h.signIn(a.owner);
  await owner.request('PATCH', `/api/accounts/${target.id}`, { roles: ['technician'] });
  h.clock.advance(1000);
  await owner.post(`/api/accounts/${target.id}/disable`);
  return { a, target, owner };
}

describe('讀取操作紀錄', () => {
  test('負責人看得到自己維保商的紀錄，新的在前，含誰、何時、前後值', async () => {
    const { a, target, owner } = await seedChanges();

    const res = await owner.get('/api/operation-log');

    expect(res.status).toBe(200);
    const { entries } = await jsonOf(res);
    expect(entries.map((e: { action: string }) => e.action)).toEqual(['account.disabled', 'account.roles_changed']);
    expect(entries[1]).toMatchObject({
      actorAccountId: a.owner.id,
      targetType: 'account',
      targetId: target.id,
      before: { roles: ['counter'] },
      after: { roles: ['technician'] },
    });
    expect(entries[0].createdAt).toBe(h.clock.now().toISOString());
  });

  test('別家維保商的負責人看不到這些紀錄', async () => {
    await seedChanges();
    const b = await h.createProvider('B');

    const res = await (await h.signIn(b.owner)).get('/api/operation-log');

    expect((await jsonOf(res)).entries).toEqual([]);
  });

  test('非負責人回 403，沒登入回 401', async () => {
    const a = await h.createProvider();
    const reconciler = await h.createAccount(a.provider, { roles: ['reconciler'] });

    expect((await (await h.signIn(reconciler)).get('/api/operation-log')).status).toBe(403);
    expect((await h.anonymous().get('/api/operation-log')).status).toBe(401);
  });
});

describe('只增不刪', () => {
  test('API 沒有任何修改或刪除操作紀錄的路由，連負責人都一樣', async () => {
    const { owner } = await seedChanges();
    const [{ id }] = await h.admin`SELECT id FROM operation_log LIMIT 1`;

    const attempts = await Promise.all([
      owner.request('DELETE', `/api/operation-log/${id}`),
      owner.request('DELETE', '/api/operation-log'),
      owner.request('PATCH', `/api/operation-log/${id}`, { action: 'x' }),
      owner.request('PUT', `/api/operation-log/${id}`, { action: 'x' }),
    ]);

    expect(attempts.map((r) => r.status)).toEqual([404, 404, 404, 404]);
    expect(await h.admin`SELECT id FROM operation_log`).toHaveLength(2);
  });

  test('app 連線角色對 operation_log 沒有 UPDATE、DELETE 權限', async () => {
    const { a } = await seedChanges();

    const del = withProvider(h.sql, a.provider.id, (tx) => tx`DELETE FROM operation_log`);
    const update = withProvider(h.sql, a.provider.id, (tx) => tx`UPDATE operation_log SET action = 'x'`);

    await expect(del).rejects.toThrow('permission denied');
    await expect(update).rejects.toThrow('permission denied');
    expect(await h.admin`SELECT id FROM operation_log`).toHaveLength(2);
  });

  test('連資料表擁有者也不能修改或刪除既有紀錄（trigger）', async () => {
    await seedChanges();

    await expect(h.admin`DELETE FROM operation_log`).rejects.toThrow('只增不刪');
    await expect(h.admin`UPDATE operation_log SET action = 'x'`).rejects.toThrow('只增不刪');
    const rows = await h.admin`SELECT action FROM operation_log ORDER BY seq`;
    expect(rows.map((r: { action: string }) => r.action)).toEqual(['account.roles_changed', 'account.disabled']);
  });

  test('操作紀錄的寫入受 RLS 約束：不能替別家維保商寫入', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();

    const forged = withProvider(
      h.sql,
      a.provider.id,
      (tx) => tx`
        INSERT INTO operation_log (provider_id, actor_account_id, action, target_type, target_id, created_at)
        VALUES (${b.provider.id}, ${a.owner.id}, 'account.disabled', 'account', ${a.owner.id}, ${h.clock.now()})`,
    );

    await expect(forged).rejects.toThrow();
    expect(await h.admin`SELECT id FROM operation_log`).toHaveLength(0);
  });
});
