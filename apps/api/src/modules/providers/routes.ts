import { Hono } from 'hono';
import { withProvider } from '../../db/tenant';
import { requireAuth, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';

export function providerRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();

  // 目前登入者所屬的維保商；同時示範「經 withProvider、不加任何 WHERE」的 RLS 讀法。
  app.get('/current', requireAuth(deps), async (c) => {
    const { providerId } = c.get('auth');
    const [row] = await withProvider(deps.sql, providerId, (tx) => tx`SELECT id, name FROM providers`);
    return c.json({ id: row.id, name: row.name });
  });

  return app;
}
