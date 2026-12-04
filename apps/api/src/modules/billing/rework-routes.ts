import { Hono } from 'hono';
import { z } from 'zod';
import { required, uuid } from '../../validation';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { WORK_ORDER_ERROR_STATUS } from '../work-orders/routes';
import { WorkOrderError } from '../work-orders/service';
import { ReworkError, getReworkScreen, judgeRework, listPendingRework, markRework, type ReworkErrorCode } from './rework';
import { REWORK_VERDICTS } from './rework-repository';

const REWORK_ERROR_STATUS: Record<ReworkErrorCode, 404 | 409> = {
  rework_case_not_found: 404,
  original_not_found: 404,
  original_not_completed: 409,
  same_work_order: 409,
  rework_already_judged: 409,
  work_order_not_closed: 409,
  details_locked: 409,
  invalid_selection: 409,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);

const markBody = z.strictObject({ originalWorkOrderId: uuid });
const judgementBody = z
  .strictObject({ verdict: z.enum(REWORK_VERDICTS), reason: required, waivedDetailIds: z.array(uuid).min(1).max(500).optional() })
  // 只有「部分收費」要選不收費的列，其他結論不帶。
  .refine((body) => (body.verdict === 'partial') === (body.waivedDetailIds !== undefined));

/**
 * 疑似回修與回修判定，掛在 /api/rework。標記是櫃檯或被指派的技師（規格權限表）；判定、待判定清單與判定畫面只有負責人。
 */
export function reworkRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof ReworkError) return c.json({ error: error.code }, REWORK_ERROR_STATUS[error.code]);
    if (error instanceof WorkOrderError) return c.json({ error: error.code }, WORK_ORDER_ERROR_STATUS[error.code]);
    throw error;
  });

  const workOrderId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new WorkOrderError('work_order_not_found');
    return id.data;
  };

  app.put('/work-orders/:id', requireAuth(deps), requireRole('counter', 'technician'), async (c) => {
    const body = markBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { providerId, account } = c.get('auth');
    return c.json({ case: await markRework(deps, { providerId, account }, workOrderId(c.req.param('id')), body.data.originalWorkOrderId) });
  });

  app.get('/pending', requireAuth(deps), requireRole(), async (c) => c.json({ cases: await listPendingRework(deps, c.get('auth').providerId) }));

  app.get('/work-orders/:id', requireAuth(deps), requireRole(), async (c) =>
    c.json({ rework: await getReworkScreen(deps, c.get('auth').providerId, workOrderId(c.req.param('id'))) }),
  );

  app.post('/work-orders/:id/judgement', requireAuth(deps), requireRole(), async (c) => {
    const body = judgementBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { providerId, account } = c.get('auth');
    const input = { verdict: body.data.verdict, reason: body.data.reason, waivedDetailIds: body.data.waivedDetailIds ?? null };
    return c.json({ rework: await judgeRework(deps, { providerId, accountId: account.id }, workOrderId(c.req.param('id')), input) });
  });

  return app;
}
