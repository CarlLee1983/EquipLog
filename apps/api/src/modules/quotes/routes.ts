import { Hono } from 'hono';
import { z } from 'zod';
import { instant, optionalText, required, uuid } from '../../validation';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { WORK_ORDER_ERROR_STATUS } from '../work-orders/routes';
import { WorkOrderError, getWorkOrder, viewerOf } from '../work-orders/service';
import { AUTHORIZATION_DECISIONS, AUTHORIZATION_METHODS, QUOTE_LINE_KINDS } from './kinds';
import { renderQuoteSheet } from './print';
import { QuoteError, getQuote, listAuthorizers, recordAuthorization, reviseQuote, type QuoteErrorCode } from './service';

const QUOTE_ERROR_STATUS: Record<QuoteErrorCode, 403 | 404 | 409> = {
  quote_not_found: 404,
  version_conflict: 409,
  line_not_found: 404,
  price_item_not_found: 404,
  evidence_not_found: 404,
  method_not_allowed: 403,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({ providerId: auth.providerId, accountId: auth.account.id });

const nullable = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().transform((value): z.infer<T> | null => value ?? null);

const line = z
  .strictObject({
    priceListItemId: nullable(uuid),
    kind: nullable(z.enum(QUOTE_LINE_KINDS)),
    name: nullable(required),
    unit: optionalText,
    quantity: z.number().positive().max(999999.99).multipleOf(0.01),
    unitPrice: nullable(z.number().int().min(0).max(100_000_000)),
  })
  // 沒有價目表項目時，類型、名稱、單價都要自己給；帶價目表項目時類型跟著價目表（不接受覆寫），名稱、單位、單價可覆寫。
  .refine((l) => (l.priceListItemId === null ? l.kind !== null && l.name !== null && l.unitPrice !== null : l.kind === null));

const reviseBody = z.strictObject({ baseVersion: nullable(z.number().int().min(1)), lines: z.array(line).min(1).max(200) });

const person = z.union([z.strictObject({ contactId: uuid }), z.strictObject({ name: required, phone: optionalText, role: optionalText })]);
const authorizationBody = z.strictObject({
  lineId: uuid,
  decision: z.enum(AUTHORIZATION_DECISIONS),
  method: z.enum(AUTHORIZATION_METHODS),
  authorizer: person,
  authorizedAt: instant.optional(),
  evidenceFileId: nullable(uuid),
});

const versionQuery = z.object({ version: z.coerce.number().int().min(1).optional() });

/**
 * 工單下的報價與授權，掛在 /api/work-orders。建立與修改報價是櫃檯（含負責人）；技師只讀報價，並可記錄「現場簽名」授權
 * （方式的限制在 service，規格權限表）。
 */
export function quoteRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof QuoteError) {
      const body = error.currentVersion === undefined ? { error: error.code } : { error: error.code, currentVersion: error.currentVersion };
      return c.json(body, QUOTE_ERROR_STATUS[error.code]);
    }
    if (error instanceof WorkOrderError) return c.json({ error: error.code }, WORK_ORDER_ERROR_STATUS[error.code]);
    throw error;
  });

  const workOrderId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new WorkOrderError('work_order_not_found');
    return id.data;
  };

  app.get('/:id/quote', requireAuth(deps), async (c) => {
    const query = versionQuery.safeParse(c.req.query());
    if (!query.success) return c.json(invalidRequest, 400);
    const auth = c.get('auth');
    return c.json({ quote: await getQuote(deps, auth.providerId, viewerOf(auth.account), workOrderId(c.req.param('id')), query.data.version) });
  });

  app.get('/:id/quote/print', requireAuth(deps), requireRole('counter', 'reconciler'), async (c) => {
    const query = versionQuery.safeParse(c.req.query());
    if (!query.success) return c.json(invalidRequest, 400);
    const auth = c.get('auth');
    const id = workOrderId(c.req.param('id'));
    const quote = await getQuote(deps, auth.providerId, viewerOf(auth.account), id, query.data.version);
    return c.html(renderQuoteSheet(await getWorkOrder(deps, auth.providerId, id), quote));
  });

  app.put('/:id/quote', requireAuth(deps), requireRole('counter'), async (c) => {
    const body = reviseBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ quote: await reviseQuote(deps, actorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data) });
  });

  app.get('/:id/authorizers', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    return c.json({ authorizers: await listAuthorizers(deps, auth.providerId, viewerOf(auth.account), workOrderId(c.req.param('id'))) });
  });

  app.post('/:id/quote/authorizations', requireAuth(deps), requireRole('counter', 'technician'), async (c) => {
    const body = authorizationBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { providerId, account } = c.get('auth');
    const authorization = await recordAuthorization(deps, { providerId, account }, workOrderId(c.req.param('id')), body.data);
    return c.json({ authorization }, 201);
  });

  return app;
}
