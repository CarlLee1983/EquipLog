import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { requireAuth, type AuthEnv } from './middleware';
import { login, logout, type AuthDeps } from './service';
import { SESSION_COOKIE } from './session';
import { readJson } from '../../http';

const loginBody = z.object({ email: z.string().min(1), password: z.string().min(1) });

export interface AuthRouteDeps extends AuthDeps {
  secureCookie: boolean;
}

export function authRoutes(deps: AuthRouteDeps) {
  const cookieOptions = { httpOnly: true, sameSite: 'Lax', path: '/', secure: deps.secureCookie } as const;
  const app = new Hono<AuthEnv>();

  app.post('/login', async (c) => {
    const body = loginBody.safeParse(await readJson(c));
    if (!body.success) return c.json({ error: 'invalid_request' }, 400);

    const result = await login(deps, body.data);
    if (!result) return c.json({ error: 'invalid_credentials' }, 401);

    setCookie(c, SESSION_COOKIE, result.token, { ...cookieOptions, maxAge: Math.floor(deps.sessionTtlMs / 1000) });
    return c.json(result.identity);
  });

  app.post('/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await logout(deps, token);
    deleteCookie(c, SESSION_COOKIE, cookieOptions);
    return c.body(null, 204);
  });

  app.get('/me', requireAuth(deps), (c) => {
    const { account, provider } = c.get('auth');
    return c.json({ account, provider });
  });

  return app;
}
