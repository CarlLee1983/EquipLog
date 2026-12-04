import { Hono } from 'hono';
import { z } from 'zod';
import { instant, optionalText, required, uuid } from '../../validation';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { WORK_ORDER_ERROR_STATUS } from '../work-orders/routes';
import { WorkOrderError, getWorkOrderFor, listAssignedWorkOrders, viewerOf } from '../work-orders/service';
import { listProviderEquipment } from '../equipment/service';
import {
  VisitError,
  addInspection,
  addPart,
  changePeriod,
  correctInspection,
  correctLabor,
  correctPartQuantity,
  createVisit,
  equipmentHistory,
  equipmentParts,
  getVisit,
  listVisits,
  recordLabor,
  type VisitErrorCode,
} from './service';

const VISIT_ERROR_STATUS: Record<VisitErrorCode, 400 | 404 | 409> = {
  visit_not_found: 404,
  equipment_not_found: 404,
  equipment_not_at_site: 400,
  photo_not_found: 404,
  part_not_found: 404,
  inspection_not_found: 404,
  labor_not_found: 404,
  invalid_period: 400,
  invalid_crew: 400,
  labor_not_in_crew: 400,
  request_reused: 409,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);

function onError(error: Error, c: { json: (body: object, status: 400 | 403 | 404 | 409) => Response }) {
  if (error instanceof VisitError) return c.json({ error: error.code }, VISIT_ERROR_STATUS[error.code]);
  if (error instanceof WorkOrderError) return c.json({ error: error.code }, WORK_ORDER_ERROR_STATUS[error.code]);
  throw error;
}

/** 路徑上的 id 不是 UUID 一律當作找不到。 */
const idParam = (raw: string, error: VisitError | WorkOrderError) => {
  const id = uuid.safeParse(raw);
  if (!id.success) throw error;
  return id.data;
};

const actorOf = (auth: { providerId: string; account: { id: string } }) => ({ providerId: auth.providerId, accountId: auth.account.id });
const viewerFrom = (auth: { account: Parameters<typeof viewerOf>[0] }) => viewerOf(auth.account);

/** 離線重送的冪等鍵（客戶端產生的 UUID）；不帶就是一般的新增。 */
const clientRequestId = uuid.nullish().transform((value) => value ?? null);

const visitBody = z
  .object({
    startedAt: instant,
    endedAt: instant.nullish().transform((value) => value ?? null),
    leadTechnicianId: uuid.nullish().transform((value) => value ?? null),
    assistantTechnicianIds: z.array(uuid).default([]),
    clientRequestId,
  })
  .refine(({ startedAt, endedAt }) => endedAt === null || endedAt >= startedAt);

const periodBody = z
  .object({ startedAt: instant.optional(), endedAt: instant.nullable().optional() })
  .refine(({ startedAt, endedAt }) => startedAt !== undefined || endedAt !== undefined);

const inspectionBody = z.object({ equipmentId: uuid, observation: required, photoFileIds: z.array(uuid).default([]), clientRequestId });
const partBody = z.object({ equipmentId: uuid, name: required, quantity: z.number().positive().max(999999.99), unit: optionalText, clientRequestId });
const inspectionCorrectionBody = z.object({ observation: required, photoFileIds: z.array(uuid).optional() });
const partQuantityBody = z.object({ quantity: partBody.shape.quantity });
// 工時以 0.5 小時為單位（規格「計費規則」）。
const laborBody = z.object({ equipmentId: uuid, accountId: uuid, hours: z.number().positive().max(24).multipleOf(0.5) });

/** 工單下的到場：櫃檯等角色與被指派的技師可讀；記錄到場只有被指派的技師。掛在 /api/work-orders。 */
export function workOrderVisitRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  const workOrderId = (raw: string) => idParam(raw, new WorkOrderError('work_order_not_found'));

  app.get('/:id/visits', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    return c.json({ visits: await listVisits(deps, auth.providerId, viewerFrom(auth), workOrderId(c.req.param('id'))) });
  });

  app.post('/:id/visits', requireAuth(deps), requireRole('technician'), async (c) => {
    const body = visitBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { record, created } = await createVisit(deps, actorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data);
    return c.json({ visit: record }, created ? 201 : 200);
  });

  return app;
}

/** 掛在 /api/visits。 */
export function visitRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  const technicianOnly = [requireAuth(deps), requireRole('technician')] as const;
  const visitId = (raw: string) => idParam(raw, new VisitError('visit_not_found'));

  app.get('/:id', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    return c.json({ visit: await getVisit(deps, auth.providerId, viewerFrom(auth), visitId(c.req.param('id'))) });
  });

  app.patch('/:id', ...technicianOnly, async (c) => {
    const body = periodBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ visit: await changePeriod(deps, actorOf(c.get('auth')), visitId(c.req.param('id')), body.data) });
  });

  app.post('/:id/inspections', ...technicianOnly, async (c) => {
    const body = inspectionBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { record, created } = await addInspection(deps, actorOf(c.get('auth')), visitId(c.req.param('id')), body.data);
    return c.json({ inspection: record }, created ? 201 : 200);
  });

  app.post('/:id/parts', ...technicianOnly, async (c) => {
    const body = partBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { record, created } = await addPart(deps, actorOf(c.get('auth')), visitId(c.req.param('id')), body.data);
    return c.json({ part: record }, created ? 201 : 200);
  });

  // 完工後（月結確認前）的用料、檢查、工時更正：櫃檯與負責人，不是技師。
  app.patch('/:id/parts/:partId', requireAuth(deps), requireRole('counter'), async (c) => {
    const body = partQuantityBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const part = await correctPartQuantity(
      deps,
      actorOf(c.get('auth')),
      visitId(c.req.param('id')),
      idParam(c.req.param('partId'), new VisitError('part_not_found')),
      body.data.quantity,
    );
    return c.json({ part });
  });

  app.patch('/:id/inspections/:inspectionId', requireAuth(deps), requireRole('counter'), async (c) => {
    const body = inspectionCorrectionBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const inspection = await correctInspection(
      deps,
      actorOf(c.get('auth')),
      visitId(c.req.param('id')),
      idParam(c.req.param('inspectionId'), new VisitError('inspection_not_found')),
      { observation: body.data.observation, photoFileIds: body.data.photoFileIds ?? null },
    );
    return c.json({ inspection });
  });

  app.patch('/:id/labor', requireAuth(deps), requireRole('counter'), async (c) => {
    const body = laborBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ labor: await correctLabor(deps, actorOf(c.get('auth')), visitId(c.req.param('id')), body.data) });
  });

  app.put('/:id/labor', ...technicianOnly, async (c) => {
    const body = laborBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ labor: await recordLabor(deps, actorOf(c.get('auth')), visitId(c.req.param('id')), body.data) });
  });

  return app;
}

/** 設備履歷與跨工單用料；掛在 /api/equipment。 */
export function equipmentHistoryRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  const equipmentId = (raw: string) => idParam(raw, new VisitError('equipment_not_found'));

  app.get('/:id/history', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    return c.json({ history: await equipmentHistory(deps, auth.providerId, viewerFrom(auth), equipmentId(c.req.param('id'))) });
  });

  app.get('/:id/parts', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    return c.json({ parts: await equipmentParts(deps, auth.providerId, viewerFrom(auth), equipmentId(c.req.param('id'))) });
  });

  return app;
}

/** 技師手機頁：今天的指派與工單詳情（含據點上全部設備與到場紀錄）。掛在 /api/technician。 */
export function technicianRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  const technicianOnly = [requireAuth(deps), requireRole('technician')] as const;

  app.get('/work-orders', ...technicianOnly, async (c) => {
    const auth = c.get('auth');
    return c.json({ workOrders: await listAssignedWorkOrders(deps, auth.providerId, auth.account.id) });
  });

  app.get('/work-orders/:id', ...technicianOnly, async (c) => {
    const auth = c.get('auth');
    const id = idParam(c.req.param('id'), new WorkOrderError('work_order_not_found'));
    const workOrder = await getWorkOrderFor(deps, auth.providerId, viewerFrom(auth), id);
    const [equipment, visits] = await Promise.all([
      listProviderEquipment(deps, auth.providerId, workOrder.siteId),
      listVisits(deps, auth.providerId, viewerFrom(auth), id),
    ]);
    return c.json({ workOrder, equipment, visits });
  });

  return app;
}
