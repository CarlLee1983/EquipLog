import { Hono } from 'hono';
import { z } from 'zod';
import { withProvider } from '../../db/tenant';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { MAX_REWORK_WINDOW_DAYS, getProviderSettings, updateProviderSettings } from './settings';

const settingsBody = z.strictObject({ reworkWindowDays: z.number().int().min(1).max(MAX_REWORK_WINDOW_DAYS) });

export function providerRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();

  // 目前登入者所屬的維保商；同時示範「經 withProvider、不加任何 WHERE」的 RLS 讀法。
  app.get('/current', requireAuth(deps), async (c) => {
    const { providerId } = c.get('auth');
    const [row] = await withProvider(deps.sql, providerId, (tx) => tx`SELECT id, name FROM providers`);
    return c.json({ id: row.id, name: row.name });
  });

  // 維保商設定（目前只有回修提示天數），只有負責人能看與改。
  app.get('/settings', requireAuth(deps), requireRole(), async (c) =>
    c.json({ settings: await getProviderSettings(deps, c.get('auth').providerId) }),
  );

  app.put('/settings', requireAuth(deps), requireRole(), async (c) => {
    const body = settingsBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_request' }, 400);
    const { providerId, account } = c.get('auth');
    return c.json({ settings: await updateProviderSettings(deps, { providerId, accountId: account.id }, body.data) });
  });

  return app;
}
