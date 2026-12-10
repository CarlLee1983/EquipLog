import { Hono } from 'hono';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { searchIntake } from './service';

/** 櫃檯接單搜尋：GET /api/search?q=清水 冰箱 */
export function searchRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();

  app.get('/', requireAuth(deps), requireRole('counter'), async (c) =>
    c.json({ sites: await searchIntake(deps, c.get('auth').providerId, c.req.query('q') ?? '') }),
  );

  return app;
}
