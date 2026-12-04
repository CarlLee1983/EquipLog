import { Hono } from 'hono';
import { z } from 'zod';
import { optionalText, uuid } from '../../validation';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { WORK_ORDER_ERROR_STATUS } from '../work-orders/routes';
import { WorkOrderError, viewerOf } from '../work-orders/service';
import { TaskError, listTaskWarnings, listWorkOrderTasks, openEmergencyFromTask, recordTaskResults, type TaskErrorCode } from './tasks';

const TASK_ERROR_STATUS: Record<TaskErrorCode, 400 | 404 | 409> = {
  task_not_found: 404,
  invalid_result: 400,
  photo_not_found: 404,
  no_abnormal_result: 409,
  follow_up_exists: 409,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({ providerId: auth.providerId, accountId: auth.account.id });

// value 的型別要對照任務複製的項目才知道，由 service 檢查；這裡只擋形狀。
const resultsBody = z
  .object({ results: z.array(z.object({ index: z.number().int().min(0), value: z.unknown() })).min(1) })
  .refine(({ results }) => new Set(results.map((r) => r.index)).size === results.length);
const emergencyBody = z.object({ reportedText: optionalText });

/** 定保任務：掛在 /api/maintenance-tasks。讀取同工單的權限；填寫限被指派的技師；另開急修與看警示限櫃檯（含負責人）。 */
export function maintenanceTaskRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof TaskError) return c.json({ error: error.code, ...error.detail }, TASK_ERROR_STATUS[error.code]);
    if (error instanceof WorkOrderError) return c.json({ error: error.code }, WORK_ORDER_ERROR_STATUS[error.code]);
    throw error;
  });

  const taskId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new TaskError('task_not_found');
    return id.data;
  };

  app.get('/', requireAuth(deps), async (c) => {
    const workOrderId = uuid.safeParse(c.req.query('workOrderId'));
    if (!workOrderId.success) return c.json(invalidRequest, 400);
    const auth = c.get('auth');
    return c.json({ tasks: await listWorkOrderTasks(deps, auth.providerId, viewerOf(auth.account), workOrderId.data) });
  });

  app.get('/warnings', requireAuth(deps), requireRole('counter'), async (c) =>
    c.json({ warnings: await listTaskWarnings(deps, c.get('auth').providerId) }),
  );

  app.put('/:id/results', requireAuth(deps), requireRole('technician'), async (c) => {
    const body = resultsBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ task: await recordTaskResults(deps, actorOf(c.get('auth')), taskId(c.req.param('id')), body.data.results) });
  });

  app.post('/:id/emergency-work-order', requireAuth(deps), requireRole('counter'), async (c) => {
    const body = emergencyBody.safeParse((await readJson(c)) ?? {});
    if (!body.success) return c.json(invalidRequest, 400);
    const workOrder = await openEmergencyFromTask(deps, actorOf(c.get('auth')), taskId(c.req.param('id')), body.data.reportedText);
    return c.json({ workOrder }, 201);
  });

  return app;
}
