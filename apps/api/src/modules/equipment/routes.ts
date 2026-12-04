import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import {
  EquipmentError,
  changeEquipment,
  createCategory,
  createEquipment,
  getEquipment,
  listProviderCategories,
  listProviderEquipment,
  removeCategory,
  renameCategory,
  renderStickerSheet,
  type EquipmentErrorCode,
} from './service';

const STATUS: Record<EquipmentErrorCode, 404 | 409> = {
  equipment_not_found: 404,
  site_not_found: 404,
  category_not_found: 404,
  photo_not_found: 404,
  category_name_taken: 409,
  category_in_use: 409,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({
  providerId: auth.providerId,
  accountId: auth.account.id,
});

const uuid = z.string().uuid();
const required = z.string().trim().min(1);
// 空字串視同沒填；null 表示清空。
const optional = z
  .string()
  .trim()
  .nullable()
  .transform((value) => (value === '' ? null : value))
  .optional();
const isRealDate = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDate).nullable().optional();
// 別名去前後空白、去重、保留輸入順序。
const aliases = z
  .array(required)
  .transform((list) => [...new Set(list)])
  .optional();

const equipmentFields = z.object({
  categoryId: uuid,
  brand: optional,
  model: optional,
  serialNumber: optional,
  aliases,
  location: optional,
  warrantyExpiresOn: dateOnly,
  photoFileId: uuid.nullable().optional(),
});
const createBody = equipmentFields.extend({ siteId: uuid });
const patchBody = equipmentFields.partial();
const categoryBody = z.object({ name: required });

const withoutUndefined = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;

function onError(error: Error, c: { json: (body: object, status: 404 | 409) => Response }) {
  if (error instanceof EquipmentError) return c.json({ error: error.code }, STATUS[error.code]);
  throw error;
}

export function categoryRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  // 種類清單只有負責人能改（requireRole() 不帶角色即負責人專用）。
  const ownerOnly = [requireAuth(deps), requireRole()] as const;

  app.get('/', requireAuth(deps), async (c) => c.json({ categories: await listProviderCategories(deps, c.get('auth').providerId) }));

  app.post('/', ...ownerOnly, async (c) => {
    const body = categoryBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ category: await createCategory(deps, actorOf(c.get('auth')), body.data.name) }, 201);
  });

  app.patch('/:id', ...ownerOnly, async (c) => {
    const body = categoryBody.safeParse(await readJson(c));
    const id = uuid.safeParse(c.req.param('id'));
    if (!body.success) return c.json(invalidRequest, 400);
    if (!id.success) throw new EquipmentError('category_not_found');
    return c.json({ category: await renameCategory(deps, actorOf(c.get('auth')), id.data, body.data.name) });
  });

  app.delete('/:id', ...ownerOnly, async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) throw new EquipmentError('category_not_found');
    await removeCategory(deps, actorOf(c.get('auth')), id.data);
    return c.body(null, 204);
  });

  return app;
}

export function equipmentRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  const counterOnly = [requireAuth(deps), requireRole('counter')] as const;
  const equipmentId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new EquipmentError('equipment_not_found');
    return id.data;
  };

  // 讀取不分角色（技師要讀履歷、對帳人員要看計費明細上的設備）；細分到被指派據點留給工單相關的票。
  app.get('/', requireAuth(deps), async (c) => {
    const siteId = c.req.query('siteId');
    if (siteId !== undefined && !uuid.safeParse(siteId).success) return c.json(invalidRequest, 400);
    return c.json({ equipment: await listProviderEquipment(deps, c.get('auth').providerId, siteId) });
  });

  app.get('/:id', requireAuth(deps), async (c) =>
    c.json({ equipment: await getEquipment(deps, c.get('auth').providerId, equipmentId(c.req.param('id'))) }),
  );

  app.get('/:id/qr-sticker', requireAuth(deps), async (c) => {
    const equipment = await getEquipment(deps, c.get('auth').providerId, equipmentId(c.req.param('id')));
    return c.html(await renderStickerSheet(equipment.id));
  });

  app.post('/', ...counterOnly, async (c) => {
    const body = createBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { siteId, ...fields } = body.data;
    const result = await createEquipment(deps, actorOf(c.get('auth')), {
      siteId,
      categoryId: fields.categoryId,
      brand: fields.brand ?? null,
      model: fields.model ?? null,
      serialNumber: fields.serialNumber ?? null,
      aliases: fields.aliases ?? [],
      location: fields.location ?? null,
      warrantyExpiresOn: fields.warrantyExpiresOn ?? null,
      photoFileId: fields.photoFileId ?? null,
    });
    return c.json(result, 201);
  });

  app.patch('/:id', ...counterOnly, async (c) => {
    const body = patchBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json(await changeEquipment(deps, actorOf(c.get('auth')), equipmentId(c.req.param('id')), withoutUndefined(body.data)));
  });

  return app;
}
