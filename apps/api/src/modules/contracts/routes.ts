import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { calendarDate } from '../../validation';
import { schedulesOutsideContract } from '../maintenance/service';
import {
  ContractError,
  changeContract,
  createContract,
  findCoverage,
  getContract,
  listProviderContracts,
  renewContract,
  type ContractErrorCode,
} from './service';

const STATUS: Record<ContractErrorCode, 400 | 404 | 409> = {
  contract_not_found: 404,
  customer_not_found: 404,
  equipment_not_found: 404,
  equipment_not_of_customer: 409,
  equipment_overlap: 409,
  invalid_period: 400,
  renewal_without_equipment: 409,
  schedules_outside_contract: 409,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({
  providerId: auth.providerId,
  accountId: auth.account.id,
});

const uuid = z.string().uuid();
const equipmentIds = z
  .array(uuid)
  .min(1)
  .transform((list) => [...new Set(list)]);

const termsFields = z.object({
  startOn: calendarDate,
  endOn: calendarDate,
  coversLabor: z.boolean(),
  coversParts: z.boolean(),
  coversVisitFee: z.boolean(),
});
const createBody = termsFields.extend({ customerId: uuid, equipmentIds });
const patchBody = termsFields.extend({ equipmentIds }).partial();
const renewBody = termsFields.partial({ coversLabor: true, coversParts: true, coversVisitFee: true });
const coverageQuery = z.object({ equipmentId: uuid, date: calendarDate });

const withoutUndefined = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;

/** 合約只有負責人能建立與修改（GLOSSARY「負責人」）；讀取開放給櫃檯與對帳人員。 */
export function contractRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  const ownerOnly = [requireAuth(deps), requireRole()] as const;
  const readers = [requireAuth(deps), requireRole('counter', 'reconciler')] as const;

  app.onError((error, c) => {
    if (error instanceof ContractError) {
      const body = {
        error: error.code,
        ...(error.equipmentIds.length > 0 && { equipmentIds: error.equipmentIds }),
        ...(error.scheduleIds.length > 0 && { scheduleIds: error.scheduleIds }),
      };
      return c.json(body, STATUS[error.code]);
    }
    throw error;
  });

  const contractId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new ContractError('contract_not_found');
    return id.data;
  };

  app.get('/', ...readers, async (c) => {
    const customerId = c.req.query('customerId');
    if (customerId !== undefined && !uuid.safeParse(customerId).success) return c.json(invalidRequest, 400);
    return c.json({ contracts: await listProviderContracts(deps, c.get('auth').providerId, customerId) });
  });

  // 某設備在某日適用哪份合約與涵蓋；沒有有效合約時 coverage 為 null。要放在 /:id 之前。
  app.get('/coverage', ...readers, async (c) => {
    const query = coverageQuery.safeParse({ equipmentId: c.req.query('equipmentId'), date: c.req.query('date') });
    if (!query.success) return c.json(invalidRequest, 400);
    return c.json({ coverage: await findCoverage(deps, c.get('auth').providerId, query.data.equipmentId, query.data.date) });
  });

  app.get('/:id', ...readers, async (c) =>
    c.json({ contract: await getContract(deps, c.get('auth').providerId, contractId(c.req.param('id'))) }),
  );

  app.post('/', ...ownerOnly, async (c) => {
    const body = createBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ contract: await createContract(deps, actorOf(c.get('auth')), body.data) }, 201);
  });

  app.patch('/:id', ...ownerOnly, async (c) => {
    const body = patchBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const contract = await changeContract(deps, actorOf(c.get('auth')), contractId(c.req.param('id')), withoutUndefined(body.data), schedulesOutsideContract);
    return c.json({ contract });
  });

  app.post('/:id/renew', ...ownerOnly, async (c) => {
    const body = renewBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const contract = await renewContract(deps, actorOf(c.get('auth')), contractId(c.req.param('id')), withoutUndefined(body.data) as typeof body.data);
    return c.json({ contract }, 201);
  });

  return app;
}
