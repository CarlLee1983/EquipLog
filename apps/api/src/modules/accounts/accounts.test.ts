import { beforeEach, describe, expect, test } from 'bun:test';
import { withProvider } from '../../db/tenant';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';

const DAY_MS = 24 * 60 * 60 * 1000;

async function jsonOf(res: Response): Promise<any> {
  return res.json();
}

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

interface Invited {
  id: string;
  token: string;
}

async function invite(
  client: TestClient,
  body: { email: string; name: string; roles: string[] } = { email: 'new@example.test', name: '新同仁', roles: ['counter'] },
): Promise<Invited> {
  const res = await client.post('/api/accounts/invitations', body);
  if (res.status !== 201) throw new Error(`測試邀請失敗：${res.status} ${await res.text()}`);
  const json = await jsonOf(res);
  return { id: json.invitation.id, token: json.token };
}

async function accept(token: string, password = 'invitee-password-1') {
  return h.anonymous().post('/api/accounts/invitations/accept', { token, password });
}

/** 等到有一個查詢正卡在 SQL 含 fragment 的鎖上；證明對手真的在等那把鎖，而不是剛好排在後面。 */
async function waitForLockWait(fragment: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const rows = await h.admin`
      SELECT 1 AS waiting FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND datname = current_database() AND query LIKE ${'%' + fragment + '%'}`;
    if (rows.length > 0) return;
    await Bun.sleep(20);
  }
  throw new Error(`沒有查詢在等待含「${fragment}」的鎖`);
}

async function logActions(): Promise<string[]> {
  const rows = await h.admin`SELECT action FROM operation_log ORDER BY seq`;
  return rows.map((r: { action: string }) => r.action);
}

describe('邀請帳號', () => {
  test('負責人邀請並指派多個角色，受邀者設定密碼後以該帳密登入，拿到被指派的全部角色', async () => {
    const a = await h.createProvider('A 冷凍');
    const owner = await h.signIn(a.owner);

    const res = await owner.post('/api/accounts/invitations', {
      email: 'Tech@Example.Test',
      name: '陳技師',
      roles: ['technician', 'reconciler'],
    });

    expect(res.status).toBe(201);
    const json = await jsonOf(res);
    expect(json.invitation).toMatchObject({ email: 'tech@example.test', name: '陳技師', roles: ['technician', 'reconciler'] });
    expect(new Date(json.invitation.expiresAt).toISOString()).toBe(new Date(h.clock.now().getTime() + 7 * DAY_MS).toISOString());
    expect(typeof json.token).toBe('string');

    const accepted = await accept(json.token, 'tech-password-123');
    expect(accepted.status).toBe(201);
    expect((await jsonOf(accepted)).account).toMatchObject({ email: 'tech@example.test', roles: ['technician', 'reconciler'] });

    const client = h.anonymous();
    const login = await client.post('/api/auth/login', { email: 'tech@example.test', password: 'tech-password-123' });
    expect(login.status).toBe(200);
    const me = await jsonOf(await client.get('/api/auth/me'));
    expect(me.account.roles).toEqual(['technician', 'reconciler']);
    expect(me.provider.id).toBe(a.provider.id);
  });

  test('邀請權杖只存雜湊；重複角色只留一個', async () => {
    const a = await h.createProvider();
    const owner = await h.signIn(a.owner);

    const { token } = await invite(owner, { email: 'x@example.test', name: 'x', roles: ['counter', 'counter'] });

    const [row] = await h.admin`SELECT token_hash, roles FROM account_invitations`;
    expect(row.token_hash).not.toContain(token);
    expect(row.roles).toEqual(['counter']);
  });

  test.each([
    ['沒有角色', { email: 'x@example.test', name: 'x', roles: [] }],
    ['不存在的角色', { email: 'x@example.test', name: 'x', roles: ['admin'] }],
    ['空白姓名', { email: 'x@example.test', name: '  ', roles: ['counter'] }],
    ['email 格式不對', { email: 'not-an-email', name: 'x', roles: ['counter'] }],
  ])('邀請內容不合法（%s）回 400，不留下邀請也不寫操作紀錄', async (_label, body) => {
    const a = await h.createProvider();
    const owner = await h.signIn(a.owner);

    const res = await owner.post('/api/accounts/invitations', body);

    expect(res.status).toBe(400);
    expect(await h.admin`SELECT id FROM account_invitations`).toHaveLength(0);
    expect(await logActions()).toEqual([]);
  });

  test('同一家維保商已有此 email 的帳號時邀請回 409', async () => {
    const a = await h.createProvider();
    const owner = await h.signIn(a.owner);
    await h.createAccount(a.provider, { email: 'taken@example.test' });

    const res = await owner.post('/api/accounts/invitations', { email: 'taken@example.test', name: 'x', roles: ['counter'] });

    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error).toBe('email_taken');
  });

  test('密碼少於 10 字元回 400，邀請仍可用較長的密碼接受', async () => {
    const a = await h.createProvider();
    const { token } = await invite(await h.signIn(a.owner));

    expect((await accept(token, 'short')).status).toBe(400);
    expect(await h.admin`SELECT id FROM accounts WHERE email = 'new@example.test'`).toHaveLength(0);
    expect((await accept(token, 'long-enough-password')).status).toBe(201);
  });

  test('邀請 7 天後失效；失效前一刻仍可接受', async () => {
    const a = await h.createProvider();
    const owner = await h.signIn(a.owner);
    const early = await invite(owner, { email: 'early@example.test', name: 'x', roles: ['counter'] });
    const late = await invite(owner, { email: 'late@example.test', name: 'x', roles: ['counter'] });

    h.clock.advance(7 * DAY_MS - 1000);
    expect((await accept(early.token)).status).toBe(201);
    h.clock.advance(1000);
    const expired = await accept(late.token);

    expect(expired.status).toBe(404);
    expect((await jsonOf(expired)).error).toBe('invalid_invitation');
  });

  test('邀請只能接受一次；未知權杖回 404', async () => {
    const a = await h.createProvider();
    const { token } = await invite(await h.signIn(a.owner));

    expect((await accept(token)).status).toBe(201);
    expect((await accept(token)).status).toBe(404);
    expect((await accept('no-such-token')).status).toBe(404);
    expect(await h.admin`SELECT id FROM accounts WHERE email = 'new@example.test'`).toHaveLength(1);
  });

  test('同一份邀請同時被接受兩次，只建立一個帳號', async () => {
    const a = await h.createProvider();
    const { token } = await invite(await h.signIn(a.owner));

    const results = await Promise.all([accept(token), accept(token)]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 404]);
    expect(await h.admin`SELECT id FROM accounts WHERE email = 'new@example.test'`).toHaveLength(1);
  });
});

describe('競爭：後到的等前者的鎖', () => {
  test('邀請列被另一個交易鎖住並接受掉時，接受邀請等它結束後得到 404，不建立帳號', async () => {
    const a = await h.createProvider();
    const { id, token } = await invite(await h.signIn(a.owner));
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = h.admin.begin(async (tx) => {
      await tx`SELECT id FROM account_invitations WHERE id = ${id} FOR UPDATE`;
      locked.resolve();
      await release.promise;
      await tx`UPDATE account_invitations SET accepted_at = ${h.clock.now()} WHERE id = ${id}`;
    });
    await locked.promise;

    const pending = accept(token);
    await waitForLockWait('account_invitations');
    release.resolve();
    await holder;
    const res = await pending;

    expect(res.status).toBe(404);
    expect((await jsonOf(res)).error).toBe('invalid_invitation');
    expect(await h.admin`SELECT id FROM accounts WHERE email = 'new@example.test'`).toHaveLength(0);
  });

  test('停用負責人時等其他負責人的鎖：另一位在同一刻被停用，這次改判 409 last_owner', async () => {
    const a = await h.createProvider();
    const second = await h.createAccount(a.provider, { roles: ['owner'] });
    const owner = await h.signIn(a.owner);
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = h.admin.begin(async (tx) => {
      await tx`SELECT id FROM accounts WHERE id = ${a.owner.id} FOR UPDATE`;
      locked.resolve();
      await release.promise;
      await tx`UPDATE accounts SET disabled_at = ${h.clock.now()} WHERE id = ${a.owner.id}`;
    });
    await locked.promise;

    const pending = owner.post(`/api/accounts/${second.id}/disable`);
    await waitForLockWait('FROM accounts');
    release.resolve();
    await holder;
    const res = await pending;

    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error).toBe('last_owner');
    const [row] = await h.admin`SELECT disabled_at FROM accounts WHERE id = ${second.id}`;
    expect(row.disabled_at).toBeNull();
  });
});

describe('非負責人無法管理帳號', () => {
  const nonOwnerRoleSets = [['counter'], ['technician'], ['reconciler'], ['counter', 'technician', 'reconciler']];

  test.each(nonOwnerRoleSets)('擁有角色 %p 的帳號對所有帳號管理 API 都回 403，資料與操作紀錄都不變', async (...roles) => {
    const a = await h.createProvider();
    const target = await h.createAccount(a.provider, { roles: ['technician'] });
    const actor = await h.createAccount(a.provider, { roles });
    const client = await h.signIn(actor);

    const responses = await Promise.all([
      client.post('/api/accounts/invitations', { email: 'x@example.test', name: 'x', roles: ['counter'] }),
      client.get('/api/accounts'),
      client.request('PATCH', `/api/accounts/${target.id}`, { roles: ['owner'] }),
      client.post(`/api/accounts/${target.id}/disable`),
      client.request('PATCH', `/api/accounts/${actor.id}`, { roles: ['owner'] }),
    ]);

    expect(responses.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    expect((await jsonOf(responses[0]!)).error).toBe('forbidden');
    const rows = await h.admin`SELECT id, roles, disabled_at FROM accounts WHERE id IN (${target.id}, ${actor.id}) ORDER BY email`;
    expect(rows.every((r: { disabled_at: Date | null }) => r.disabled_at === null)).toBe(true);
    expect(rows.flatMap((r: { roles: string[] }) => r.roles).includes('owner')).toBe(false);
    expect(await h.admin`SELECT id FROM account_invitations`).toHaveLength(0);
    expect(await logActions()).toEqual([]);
  });

  test('沒登入回 401', async () => {
    const res = await h.anonymous().post('/api/accounts/invitations', { email: 'x@example.test', name: 'x', roles: ['counter'] });
    expect(res.status).toBe(401);
    expect((await h.anonymous().get('/api/accounts')).status).toBe(401);
  });
});

describe('列出帳號', () => {
  test('負責人只看到自己維保商的帳號，含角色與停用狀態', async () => {
    const a = await h.createProvider('A');
    const b = await h.createProvider('B');
    const counter = await h.createAccount(a.provider, { email: 'a-counter@example.test', name: '甲櫃檯', roles: ['counter'] });
    await h.createAccount(b.provider, { email: 'b-counter@example.test' });
    const owner = await h.signIn(a.owner);

    const res = await owner.get('/api/accounts');

    expect(res.status).toBe(200);
    const { accounts } = await jsonOf(res);
    expect(accounts.map((x: { email: string }) => x.email).sort()).toEqual(['a-counter@example.test', a.owner.email].sort());
    expect(accounts.find((x: { id: string }) => x.id === counter.id)).toMatchObject({
      name: '甲櫃檯',
      roles: ['counter'],
      disabledAt: null,
    });
    expect(JSON.stringify(accounts)).not.toContain('password');
  });
});

describe('變更角色', () => {
  test('負責人改角色：立即生效、寫入操作紀錄（誰、何時、前後值）', async () => {
    const a = await h.createProvider();
    const target = await h.createAccount(a.provider, { roles: ['counter'] });
    const owner = await h.signIn(a.owner);
    const targetClient = await h.signIn(target);
    h.clock.advance(5 * 60 * 1000);

    const res = await owner.request('PATCH', `/api/accounts/${target.id}`, { roles: ['technician', 'reconciler'] });

    expect(res.status).toBe(200);
    expect((await jsonOf(res)).account.roles).toEqual(['technician', 'reconciler']);
    expect((await jsonOf(await targetClient.get('/api/auth/me'))).account.roles).toEqual(['technician', 'reconciler']);
    const [entry] = await h.admin`SELECT * FROM operation_log`;
    expect(entry).toMatchObject({
      provider_id: a.provider.id,
      actor_account_id: a.owner.id,
      action: 'account.roles_changed',
      target_type: 'account',
      target_id: target.id,
      before: { roles: ['counter'] },
      after: { roles: ['technician', 'reconciler'] },
    });
    expect(new Date(entry.created_at).toISOString()).toBe(h.clock.now().toISOString());
  });

  test('角色沒有變動時不寫操作紀錄', async () => {
    const a = await h.createProvider();
    const target = await h.createAccount(a.provider, { roles: ['counter', 'technician'] });
    const owner = await h.signIn(a.owner);

    const res = await owner.request('PATCH', `/api/accounts/${target.id}`, { roles: ['technician', 'counter'] });

    expect(res.status).toBe(200);
    expect(await logActions()).toEqual([]);
  });

  test('不合法的角色回 400；別家維保商的帳號回 404 且不被改動', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();
    const mine = await h.createAccount(a.provider, { roles: ['counter'] });
    const theirs = await h.createAccount(b.provider, { roles: ['counter'] });
    const owner = await h.signIn(a.owner);

    expect((await owner.request('PATCH', `/api/accounts/${mine.id}`, { roles: ['boss'] })).status).toBe(400);
    expect((await owner.request('PATCH', `/api/accounts/${mine.id}`, { roles: [] })).status).toBe(400);
    const cross = await owner.request('PATCH', `/api/accounts/${theirs.id}`, { roles: ['owner'] });

    expect(cross.status).toBe(404);
    const [row] = await h.admin`SELECT roles FROM accounts WHERE id = ${theirs.id}`;
    expect(row.roles).toEqual(['counter']);
    expect(await logActions()).toEqual([]);
  });
});

describe('停用帳號', () => {
  test('停用後既有登入立即失效、不能再登入，並寫入操作紀錄', async () => {
    const a = await h.createProvider();
    const target = await h.createAccount(a.provider, { roles: ['counter'] });
    const owner = await h.signIn(a.owner);
    const targetClient = await h.signIn(target);
    h.clock.advance(60_000);

    const res = await owner.post(`/api/accounts/${target.id}/disable`);

    expect(res.status).toBe(200);
    expect((await jsonOf(res)).account.disabledAt).toBe(h.clock.now().toISOString());
    expect((await targetClient.get('/api/auth/me')).status).toBe(401);
    const relogin = await h.anonymous().post('/api/auth/login', { email: target.email, password: target.password });
    expect(relogin.status).toBe(401);
    const [entry] = await h.admin`SELECT * FROM operation_log`;
    expect(entry).toMatchObject({
      actor_account_id: a.owner.id,
      action: 'account.disabled',
      target_id: target.id,
      before: { disabled: false },
      after: { disabled: true },
    });
    expect(await h.admin`SELECT token_hash FROM sessions WHERE account_id = ${target.id}`).toHaveLength(0);
  });

  test('重複停用是 no-op：回 200、不再寫操作紀錄、停用時間不變', async () => {
    const a = await h.createProvider();
    const target = await h.createAccount(a.provider);
    const owner = await h.signIn(a.owner);
    await owner.post(`/api/accounts/${target.id}/disable`);
    h.clock.advance(60_000);

    const again = await owner.post(`/api/accounts/${target.id}/disable`);

    expect(again.status).toBe(200);
    expect(await logActions()).toEqual(['account.disabled']);
    const [row] = await h.admin`SELECT disabled_at FROM accounts WHERE id = ${target.id}`;
    expect(new Date(row.disabled_at).getTime()).toBe(h.clock.now().getTime() - 60_000);
  });

  test('別家維保商的帳號回 404 且不被停用', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();
    const owner = await h.signIn(a.owner);

    const res = await owner.post(`/api/accounts/${b.owner.id}/disable`);

    expect(res.status).toBe(404);
    const [row] = await h.admin`SELECT disabled_at FROM accounts WHERE id = ${b.owner.id}`;
    expect(row.disabled_at).toBeNull();
  });
});

describe('不能把維保商鎖死：至少保留一位啟用中的負責人', () => {
  test('唯一的負責人不能停用自己，也不能拿掉自己的負責人角色', async () => {
    const a = await h.createProvider();
    const owner = await h.signIn(a.owner);

    const disable = await owner.post(`/api/accounts/${a.owner.id}/disable`);
    const demote = await owner.request('PATCH', `/api/accounts/${a.owner.id}`, { roles: ['counter'] });

    expect([disable.status, demote.status]).toEqual([409, 409]);
    expect((await jsonOf(disable)).error).toBe('last_owner');
    const [row] = await h.admin`SELECT roles, disabled_at FROM accounts WHERE id = ${a.owner.id}`;
    expect(row).toMatchObject({ roles: ['owner'], disabled_at: null });
    expect(await logActions()).toEqual([]);
  });

  test('還有另一位啟用中的負責人時，可以停用其中一位', async () => {
    const a = await h.createProvider();
    const second = await h.createAccount(a.provider, { roles: ['owner'] });
    const owner = await h.signIn(a.owner);

    expect((await owner.post(`/api/accounts/${second.id}/disable`)).status).toBe(200);
    const last = await owner.post(`/api/accounts/${a.owner.id}/disable`);
    expect(last.status).toBe(409);
  });
});

describe('一個帳號只屬於一家維保商', () => {
  test('A 邀請的 email 若已是 B 的帳號，接受時回 409，不建立帳號、邀請仍在', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();
    await h.createAccount(b.provider, { email: 'shared@example.test' });
    const { token } = await invite(await h.signIn(a.owner), { email: 'shared@example.test', name: 'x', roles: ['counter'] });

    const res = await accept(token);

    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error).toBe('email_taken');
    const rows = await h.admin`SELECT provider_id FROM accounts WHERE email = 'shared@example.test'`;
    expect(rows.map((r: { provider_id: string }) => r.provider_id)).toEqual([b.provider.id]);
    const [invitation] = await h.admin`SELECT accepted_at FROM account_invitations`;
    expect(invitation.accepted_at).toBeNull();
  });

  test('受邀帳號落在邀請它的維保商，而不是別家', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();
    const { token } = await invite(await h.signIn(a.owner));

    await accept(token);

    const [row] = await h.admin`SELECT provider_id FROM accounts WHERE email = 'new@example.test'`;
    expect(row.provider_id).toBe(a.provider.id);
    expect(b.provider.id).not.toBe(row.provider_id);
  });

  test('在 A 的交易裡不能把帳號改掛到 B（RLS WITH CHECK）', async () => {
    const a = await h.createProvider();
    const b = await h.createProvider();
    const move = withProvider(h.sql, a.provider.id, (tx) => tx`UPDATE accounts SET provider_id = ${b.provider.id} WHERE id = ${a.owner.id}`);

    await expect(move).rejects.toThrow();
    const [row] = await h.admin`SELECT provider_id FROM accounts WHERE id = ${a.owner.id}`;
    expect(row.provider_id).toBe(a.provider.id);
  });
});

describe('帳號變更的操作紀錄', () => {
  test('邀請與接受邀請各留一筆：邀請者、受邀者各是自己那一筆的行為人', async () => {
    const a = await h.createProvider();
    const owner = await h.signIn(a.owner);

    const { id, token } = await invite(owner, { email: 'new@example.test', name: '新同仁', roles: ['counter', 'technician'] });
    h.clock.advance(60_000);
    const accepted = await accept(token);
    const accountId = (await jsonOf(accepted)).account.id;

    const entries = await h.admin`SELECT * FROM operation_log ORDER BY seq`;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      actor_account_id: a.owner.id,
      action: 'account.invited',
      target_type: 'account_invitation',
      target_id: id,
      before: null,
      after: { email: 'new@example.test', name: '新同仁', roles: ['counter', 'technician'] },
    });
    expect(entries[1]).toMatchObject({
      actor_account_id: accountId,
      action: 'account.invitation_accepted',
      target_type: 'account',
      target_id: accountId,
      before: null,
      after: { email: 'new@example.test', name: '新同仁', roles: ['counter', 'technician'] },
    });
    expect(new Date(entries[1].created_at).toISOString()).toBe(h.clock.now().toISOString());
  });
});
