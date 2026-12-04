import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { calendarDate } from '../../validation';
import { generateMaintenanceTasks } from './generation';
import {
  MaintenanceError,
  createSchedule,
  createTemplate,
  getSchedule,
  getTemplate,
  listProviderSchedules,
  listTemplates,
  reviseTemplate,
  scheduleDueDates,
  type MaintenanceErrorCode,
} from './service';

const STATUS: Record<MaintenanceErrorCode, 400 | 404 | 409> = {
  template_not_found: 404,
  schedule_not_found: 404,
  contract_not_found: 404,
  equipment_not_in_contract: 409,
  period_outside_contract: 409,
  invalid_period: 400,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({
  providerId: auth.providerId,
  accountId: auth.account.id,
});

const uuid = z.string().uuid();
const text = z.string().trim().min(1);

const commonItem = { name: text, required: z.boolean() };
const item = z.discriminatedUnion('type', [
  z.strictObject({ ...commonItem, type: z.literal('check') }),
  z.strictObject({ ...commonItem, type: z.literal('text') }),
  z.strictObject({ ...commonItem, type: z.literal('photo') }),
  // 數值項目一定要有單位與合理範圍，之後填寫時才能判斷離譜的數字。
  z.strictObject({ ...commonItem, type: z.literal('number'), unit: text, min: z.number().finite(), max: z.number().finite() }),
]);
const items = z
  .array(item)
  .min(1)
  .refine((list) => list.every((i) => i.type !== 'number' || i.min <= i.max));

const createTemplateBody = z.strictObject({ name: text, items });
const patchTemplateBody = createTemplateBody.partial();
const createScheduleBody = z.strictObject({
  contractId: uuid,
  templateId: uuid,
  equipmentIds: z
    .array(uuid)
    .min(1)
    .transform((list) => [...new Set(list)]),
  intervalMonths: z.number().int().min(1).max(120),
  startOn: calendarDate,
  endOn: calendarDate,
});
const dueDatesQuery = z.object({ from: calendarDate.optional(), to: calendarDate.optional() });

/** 保養範本與排程只有負責人能看與改（GLOSSARY「負責人」）。 */
export function maintenanceRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  const ownerOnly = [requireAuth(deps), requireRole()] as const;

  app.onError((error, c) => {
    if (error instanceof MaintenanceError) {
      const body = error.equipmentIds.length > 0 ? { error: error.code, equipmentIds: error.equipmentIds } : { error: error.code };
      return c.json(body, STATUS[error.code]);
    }
    throw error;
  });

  const idParam = (raw: string, notFound: MaintenanceErrorCode) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new MaintenanceError(notFound);
    return id.data;
  };

  app.get('/templates', ...ownerOnly, async (c) => c.json({ templates: await listTemplates(deps, c.get('auth').providerId) }));

  app.post('/templates', ...ownerOnly, async (c) => {
    const body = createTemplateBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ template: await createTemplate(deps, actorOf(c.get('auth')), body.data) }, 201);
  });

  app.get('/templates/:id', ...ownerOnly, async (c) =>
    c.json({ template: await getTemplate(deps, c.get('auth').providerId, idParam(c.req.param('id'), 'template_not_found')) }),
  );

  app.patch('/templates/:id', ...ownerOnly, async (c) => {
    const body = patchTemplateBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const template = await reviseTemplate(deps, actorOf(c.get('auth')), idParam(c.req.param('id'), 'template_not_found'), body.data);
    return c.json({ template });
  });

  app.get('/schedules', ...ownerOnly, async (c) => {
    const contractId = c.req.query('contractId');
    if (contractId !== undefined && !uuid.safeParse(contractId).success) return c.json(invalidRequest, 400);
    return c.json({ schedules: await listProviderSchedules(deps, c.get('auth').providerId, contractId) });
  });

  app.post('/schedules', ...ownerOnly, async (c) => {
    const body = createScheduleBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ schedule: await createSchedule(deps, actorOf(c.get('auth')), body.data) }, 201);
  });

  app.get('/schedules/:id', ...ownerOnly, async (c) =>
    c.json({ schedule: await getSchedule(deps, c.get('auth').providerId, idParam(c.req.param('id'), 'schedule_not_found')) }),
  );

  // 到期日（固定日曆：起始日 + k × 週期）；from 預設為今天（台北），to 預設為排程結束日。
  app.get('/schedules/:id/due-dates', ...ownerOnly, async (c) => {
    const query = dueDatesQuery.safeParse({ from: c.req.query('from'), to: c.req.query('to') });
    if (!query.success) return c.json(invalidRequest, 400);
    const dates = await scheduleDueDates(deps, c.get('auth').providerId, idParam(c.req.param('id'), 'schedule_not_found'), query.data);
    return c.json({ dueDates: dates });
  });

  // 手動觸發每日產生作業（只動自己的維保商）；定時執行走管理指令 generate-maintenance。結果可重跑，不會重複產生。
  app.post('/generation', ...ownerOnly, async (c) => c.json({ generation: await generateMaintenanceTasks(deps, c.get('auth').providerId) }));

  return app;
}
