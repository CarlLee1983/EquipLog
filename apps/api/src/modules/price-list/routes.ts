import { Hono } from 'hono';
import { z } from 'zod';
import { optionalText, required, uuid } from '../../validation';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { PRICE_ITEM_KINDS } from './kinds';
import { PriceListError, changePriceItem, createPriceItem, listPriceList, removePriceItem, type PriceListErrorCode } from './service';

const STATUS: Record<PriceListErrorCode, 400 | 404> = {
  price_item_not_found: 404,
  warranty_not_applicable: 400,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({ providerId: auth.providerId, accountId: auth.account.id });

const money = z.number().int().min(0).max(100_000_000);
const warrantyDays = z.number().int().min(0).max(3650).nullish().transform((value) => value ?? null);

const createBody = z.strictObject({
  kind: z.enum(PRICE_ITEM_KINDS),
  name: required,
  unit: optionalText,
  unitPrice: money,
  warrantyDays,
});
const patchBody = z
  .strictObject({ name: required, unit: optionalText, unitPrice: money, warrantyDays })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0);

/** 價目表：櫃檯與對帳人員可讀（報價帶入預設價），只有負責人能改（規格權限表）。 */
export function priceListRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  const ownerOnly = [requireAuth(deps), requireRole()] as const;

  app.onError((error, c) => {
    if (error instanceof PriceListError) return c.json({ error: error.code }, STATUS[error.code]);
    throw error;
  });

  const itemId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new PriceListError('price_item_not_found');
    return id.data;
  };

  app.get('/', requireAuth(deps), requireRole('counter', 'reconciler'), async (c) =>
    c.json({ items: await listPriceList(deps, c.get('auth').providerId) }),
  );

  app.post('/', ...ownerOnly, async (c) => {
    const body = createBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ item: await createPriceItem(deps, actorOf(c.get('auth')), body.data) }, 201);
  });

  app.patch('/:id', ...ownerOnly, async (c) => {
    const body = patchBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ item: await changePriceItem(deps, actorOf(c.get('auth')), itemId(c.req.param('id')), body.data) });
  });

  app.delete('/:id', ...ownerOnly, async (c) => {
    await removePriceItem(deps, actorOf(c.get('auth')), itemId(c.req.param('id')));
    return c.body(null, 204);
  });

  return app;
}
