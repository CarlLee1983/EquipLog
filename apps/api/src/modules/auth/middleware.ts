import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { hasAnyRole, type Role } from './roles';
import { SESSION_COOKIE } from './session';
import { authenticate, type AuthDeps, type Identity } from './service';

export interface AuthContext extends Identity {
  providerId: string;
}

export type AuthEnv = { Variables: { auth: AuthContext } };

/** 沒有有效 session 就回 401；通過後 c.get('auth') 帶有目前帳號與維保商。 */
export function requireAuth(deps: AuthDeps) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE);
    const auth = token ? await authenticate(deps, token) : null;
    if (!auth) return c.json({ error: 'unauthenticated' }, 401);
    c.set('auth', auth);
    await next();
  });
}

/** 接在 requireAuth 之後：帳號沒有任一允許的角色（負責人例外，見 hasAnyRole）就回 403。不帶角色即負責人專用。 */
export function requireRole(...allowed: Role[]) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    if (!hasAnyRole(c.get('auth').account.roles, allowed)) return c.json({ error: 'forbidden' }, 403);
    await next();
  });
}
