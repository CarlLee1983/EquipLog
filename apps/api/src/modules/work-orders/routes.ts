import { Hono } from 'hono';
import { z } from 'zod';
import { listProviderTechnicians } from '../accounts/service';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import { hasAnyRole } from '../auth/roles';
import type { AuthDeps } from '../auth/service';
import { calendarDate, instant, optionalText, required, uuid } from '../../validation';
import {
  WorkOrderError,
  addCall,
  createWorkOrder,
  dispatchWorkOrder,
  getWorkOrder,
  listProviderWorkOrders,
  type PersonInput,
  type WorkOrderErrorCode,
} from './service';
import { WORK_ORDER_KINDS, HOLD_REASONS } from './status';
import { cancelWorkOrder, completeWorkOrder, holdWorkOrder, listHeldWorkOrders, resumeWorkOrder, type AfterClose, type LifecycleActor } from './lifecycle';

export const WORK_ORDER_ERROR_STATUS: Record<WorkOrderErrorCode, 400 | 403 | 404 | 409> = {
  site_not_found: 404,
  work_order_not_found: 404,
  contact_not_found: 404,
  equipment_not_at_site: 400,
  invalid_technician: 400,
  lead_required: 400,
  work_order_closed: 409,
  billing_locked: 409,
  not_assigned: 403,
  invalid_transition: 409,
  service_sheet_unsigned: 409,
  responsible_not_found: 400,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({
  providerId: auth.providerId,
  accountId: auth.account.id,
});

const person = z
  .union([
    z.object({ contactId: uuid }),
    z.object({ name: required, phone: optionalText, role: optionalText }),
  ])
  .nullish()
  .transform((value): PersonInput | null => value ?? null);

const scheduleWindow = z
  .object({ start: instant, end: instant })
  .refine(({ start, end }) => end > start);

const technicians = {
  leadTechnicianId: uuid.nullish().transform((value) => value ?? null),
  assistantTechnicianIds: z.array(uuid).default([]),
};

const createBody = z
  .object({
    kind: z.enum(WORK_ORDER_KINDS),
    siteId: uuid,
    equipmentIds: z.array(uuid).default([]),
    reportedText: required,
    reporter: person,
    siteContact: person,
    impact: optionalText,
    calledAt: instant.optional(),
    scheduledStart: instant.nullish(),
    scheduledEnd: instant.nullish(),
    ...technicians,
  })
  .refine(
    ({ scheduledStart, scheduledEnd }) =>
      (scheduledStart == null) === (scheduledEnd == null) && (scheduledStart == null || scheduledEnd! > scheduledStart),
  );

const dispatchBody = z.object({ ...technicians, scheduled: scheduleWindow.nullable().optional() });
const callBody = z.object({ content: required, caller: person, calledAt: instant.optional() });
const holdBody = z.object({ reason: z.enum(HOLD_REASONS), responsibleId: uuid, followUpOn: calendarDate, note: optionalText });
const completeBody = z.object({ unsignedReason: optionalText });
const cancelBody = z.object({ reason: required });

const lifecycleActorOf = (auth: { providerId: string; account: { id: string; roles: Parameters<typeof hasAnyRole>[0] } }): LifecycleActor => ({
  ...actorOf(auth),
  canManage: hasAnyRole(auth.account.roles, ['counter']),
});

export function workOrderRoutes(deps: AuthDeps, afterClose: AfterClose) {
  const app = new Hono<AuthEnv>();
  const counterOnly = [requireAuth(deps), requireRole('counter')] as const;
  const workOrderId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new WorkOrderError('work_order_not_found');
    return id.data;
  };

  app.onError((error, c) => {
    if (error instanceof WorkOrderError) return c.json({ error: error.code }, WORK_ORDER_ERROR_STATUS[error.code]);
    throw error;
  });

  // 派工的候選人（啟用中的技師）。
  app.get('/technicians', ...counterOnly, async (c) =>
    c.json({ technicians: await listProviderTechnicians(deps, c.get('auth').providerId) }),
  );

  // 待料／待回訪清單：暫停中的工單依追蹤日排序；要在 /:id 之前註冊。
  app.get('/holds', ...counterOnly, async (c) => {
    const query = z.object({ reason: z.enum(HOLD_REASONS).optional() }).safeParse(c.req.query());
    if (!query.success) return c.json(invalidRequest, 400);
    return c.json({ workOrders: await listHeldWorkOrders(deps, c.get('auth').providerId, query.data.reason ?? null) });
  });

  // ?siteId、?equipmentId（該設備的履歷）、?open=true（只列未結）可組合。
  app.get('/', ...counterOnly, async (c) => {
    const query = z
      .object({ siteId: uuid.optional(), equipmentId: uuid.optional(), open: z.enum(['true', 'false']).optional() })
      .safeParse(c.req.query());
    if (!query.success) return c.json(invalidRequest, 400);
    const { siteId, equipmentId, open } = query.data;
    return c.json({
      workOrders: await listProviderWorkOrders(deps, c.get('auth').providerId, { siteId, equipmentId, openOnly: open === 'true' }),
    });
  });

  app.get('/:id', ...counterOnly, async (c) =>
    c.json({ workOrder: await getWorkOrder(deps, c.get('auth').providerId, workOrderId(c.req.param('id'))) }),
  );

  app.post('/', ...counterOnly, async (c) => {
    const body = createBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { leadTechnicianId, assistantTechnicianIds, scheduledStart, scheduledEnd, ...fields } = body.data;
    const workOrder = await createWorkOrder(deps, actorOf(c.get('auth')), {
      ...fields,
      scheduledStart: scheduledStart ?? null,
      scheduledEnd: scheduledEnd ?? null,
      assignment: { leadTechnicianId, assistantTechnicianIds },
    });
    return c.json({ workOrder }, 201);
  });

  app.put('/:id/assignment', ...counterOnly, async (c) => {
    const body = dispatchBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ workOrder: await dispatchWorkOrder(deps, actorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data) });
  });

  // 暫停與恢復：櫃檯、或被指派的技師。
  const holdAndResume = [requireAuth(deps), requireRole('counter', 'technician')] as const;

  app.post('/:id/hold', ...holdAndResume, async (c) => {
    const body = holdBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ workOrder: await holdWorkOrder(deps, lifecycleActorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data) });
  });

  app.post('/:id/resume', ...holdAndResume, async (c) =>
    c.json({ workOrder: await resumeWorkOrder(deps, lifecycleActorOf(c.get('auth')), workOrderId(c.req.param('id'))) }),
  );

  app.post('/:id/complete', ...counterOnly, async (c) => {
    const body = completeBody.safeParse((await readJson(c)) ?? {});
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({
      workOrder: await completeWorkOrder(deps, lifecycleActorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data.unsignedReason, afterClose),
    });
  });

  app.post('/:id/cancel', ...counterOnly, async (c) => {
    const body = cancelBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ workOrder: await cancelWorkOrder(deps, lifecycleActorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data.reason, afterClose) });
  });

  app.post('/:id/calls', ...counterOnly, async (c) => {
    const body = callBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ call: await addCall(deps, actorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data) }, 201);
  });

  return app;
}
