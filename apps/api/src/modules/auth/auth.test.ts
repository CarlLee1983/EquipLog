import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness } from '../../../test/support/harness';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

describe('POST /api/auth/login', () => {
  test('負責人以正確帳密登入，回傳自己的帳號與維保商，並設定 HttpOnly session cookie', async () => {
    const { provider, owner } = await h.createProvider('冷鮮維保');
    const client = h.anonymous();

    const res = await client.post('/api/auth/login', { email: owner.email, password: owner.password });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      account: { id: owner.id, email: owner.email, name: owner.name, roles: ['owner'] },
      provider: { id: provider.id, name: '冷鮮維保' },
    });
    const setCookie = res.headers.getSetCookie().join('\n');
    expect(setCookie).toContain('equiplog_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
  });

  test('email 不分大小寫、前後空白忽略', async () => {
    const { owner } = await h.createProvider();
    const res = await h.anonymous().post('/api/auth/login', {
      email: `  ${owner.email.toUpperCase()} `,
      password: owner.password,
    });
    expect(res.status).toBe(200);
  });

  test('密碼錯誤與帳號不存在都回 401 且訊息相同', async () => {
    const { owner } = await h.createProvider();
    const wrongPassword = await h.anonymous().post('/api/auth/login', { email: owner.email, password: 'wrong-password' });
    const unknownEmail = await h.anonymous().post('/api/auth/login', { email: 'nobody@example.test', password: 'whatever-1' });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({ error: 'invalid_credentials' });
    expect(await unknownEmail.json()).toEqual({ error: 'invalid_credentials' });
    expect(wrongPassword.headers.getSetCookie()).toEqual([]);
  });

  test('缺欄位回 400', async () => {
    const res = await h.anonymous().post('/api/auth/login', { email: 'a@example.test' });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/auth/me', () => {
  test('沒登入回 401', async () => {
    const res = await h.anonymous().get('/api/auth/me');
    expect(res.status).toBe(401);
  });

  test('登入後回自己的帳號與維保商', async () => {
    const { provider, owner } = await h.createProvider('冷鮮維保');
    const client = await h.signIn(owner);

    const res = await client.get('/api/auth/me');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      account: { id: owner.id, email: owner.email, name: owner.name, roles: ['owner'] },
      provider: { id: provider.id, name: '冷鮮維保' },
    });
  });

  test('同一家維保商下有多重角色的帳號，角色原樣回傳', async () => {
    const { provider } = await h.createProvider();
    const account = await h.createAccount(provider, { roles: ['counter', 'reconciler'] });
    const client = await h.signIn(account);

    const body = (await (await client.get('/api/auth/me')).json()) as { account: { roles: string[] } };
    expect(body.account.roles).toEqual(['counter', 'reconciler']);
  });

  test('時鐘可注入：超過 session 存活時間後同一個 cookie 失效', async () => {
    const { owner } = await h.createProvider();
    const client = await h.signIn(owner);
    expect((await client.get('/api/auth/me')).status).toBe(200);

    h.clock.advance(14 * 24 * 60 * 60 * 1000 - 1000);
    expect((await client.get('/api/auth/me')).status).toBe(200);

    h.clock.advance(2000);
    expect((await client.get('/api/auth/me')).status).toBe(401);
  });

  test('帶偽造的 cookie 回 401', async () => {
    const client = h.anonymous();
    client.cookie = 'equiplog_session=not-a-real-token';
    expect((await client.get('/api/auth/me')).status).toBe(401);
  });
});

describe('POST /api/auth/logout', () => {
  test('登出後同一個 cookie 不再有效，session 列也被刪除', async () => {
    const { owner } = await h.createProvider();
    const client = await h.signIn(owner);
    const stolenCookie = client.cookie!;

    const res = await client.post('/api/auth/logout');

    expect(res.status).toBe(204);
    expect(res.headers.getSetCookie().join('\n')).toContain('equiplog_session=;');
    const replay = h.anonymous();
    replay.cookie = stolenCookie;
    expect((await replay.get('/api/auth/me')).status).toBe(401);
    const [{ n }] = await h.admin`SELECT count(*)::int AS n FROM sessions`;
    expect(n).toBe(0);
  });

  test('沒登入也回 204（冪等）', async () => {
    const res = await h.anonymous().post('/api/auth/logout');
    expect(res.status).toBe(204);
  });
});

describe('維保商隔離（API 層）', () => {
  test('A 維保商的帳號登入後，me 與 providers/current 都只看到 A', async () => {
    const a = await h.createProvider('A 冷凍');
    const b = await h.createProvider('B 冷凍');
    const clientA = await h.signIn(a.owner);

    const me = (await (await clientA.get('/api/auth/me')).json()) as { provider: { id: string } };
    const current = await clientA.get('/api/providers/current');

    expect(me.provider.id).toBe(a.provider.id);
    expect(await current.json()).toEqual({ id: a.provider.id, name: 'A 冷凍' });
    expect(b.provider.id).not.toBe(a.provider.id);
  });

  test('帳號被刪除後其既有 session 立即失效', async () => {
    const { provider } = await h.createProvider();
    const account = await h.createAccount(provider);
    const client = await h.signIn(account);

    await h.admin`DELETE FROM accounts WHERE id = ${account.id}`;

    expect((await client.get('/api/auth/me')).status).toBe(401);
  });
});
