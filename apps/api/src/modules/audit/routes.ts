import { Hono } from 'hono';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { listOperationLog } from './service';

// 只有讀取：操作紀錄只增不刪，API 不提供任何修改或刪除的路由。
export function auditRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();

  app.get('/', requireAuth(deps), requireRole(), async (c) => {
    const { providerId } = c.get('auth');
    return c.json({ entries: await listOperationLog(deps.sql, providerId) });
  });

  return app;
}
