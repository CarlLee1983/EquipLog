import { Hono } from 'hono';
import { z } from 'zod';
import { optionalText, required, uuid } from '../../validation';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { WORK_ORDER_ERROR_STATUS } from '../work-orders/routes';
import { WorkOrderError, viewerOf } from '../work-orders/service';
import type { ObjectStorage } from '../../storage/object-storage';
import {
  ServiceSheetError,
  freezeServiceSheet,
  getServiceSheet,
  listServiceSheets,
  readServiceSheetPdf,
  signServiceSheet,
  waiveSignature,
  type ServiceSheetErrorCode,
} from './service';

type RouteDeps = AuthDeps & { storage: ObjectStorage };

const SHEET_ERROR_STATUS: Record<ServiceSheetErrorCode, 404 | 409> = {
  service_sheet_not_found: 404,
  already_signed: 409,
  no_changes: 409,
  sheet_outdated: 409,
  signature_not_found: 404,
  work_order_not_closed: 409,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);

function onError(error: Error, c: { json: (body: object, status: 403 | 404 | 409) => Response }) {
  if (error instanceof ServiceSheetError) return c.json({ error: error.code }, SHEET_ERROR_STATUS[error.code]);
  if (error instanceof WorkOrderError) return c.json({ error: error.code }, WORK_ORDER_ERROR_STATUS[error.code] as 403 | 404 | 409);
  throw error;
}

const idParam = (raw: string, error: ServiceSheetError | WorkOrderError) => {
  const id = uuid.safeParse(raw);
  if (!id.success) throw error;
  return id.data;
};

const actorOf = (auth: { providerId: string; account: { id: string } }) => ({ providerId: auth.providerId, accountId: auth.account.id });

const waiveBody = z.object({ reason: required });

const signBody = z.object({
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  signer: z.object({ name: required, phone: optionalText, role: optionalText }),
  signatureFileId: uuid.nullish().transform((value) => value ?? null),
});

/** 工單下的服務單：被指派的技師凍結內容；看得到工單的人列出版本。掛在 /api/work-orders。 */
export function workOrderSheetRoutes(deps: RouteDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  const workOrderId = (raw: string) => idParam(raw, new WorkOrderError('work_order_not_found'));

  app.get('/:id/service-sheets', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    return c.json({ serviceSheets: await listServiceSheets(deps, auth.providerId, viewerOf(auth.account), workOrderId(c.req.param('id'))) });
  });

  // 新建第一版回 201；刷新既有的未簽收版本回 200。
  app.post('/:id/service-sheets', requireAuth(deps), requireRole('technician'), async (c) => {
    const { sheet, created } = await freezeServiceSheet(deps, actorOf(c.get('auth')), workOrderId(c.req.param('id')));
    return c.json({ serviceSheet: sheet }, created ? 201 : 200);
  });

  // 完工後的修正客戶沒簽收：櫃檯（含負責人）記理由，計費明細改以最新版產生。
  app.post('/:id/service-sheets/waive-signature', requireAuth(deps), requireRole('counter'), async (c) => {
    const body = waiveBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ serviceSheet: await waiveSignature(deps, actorOf(c.get('auth')), workOrderId(c.req.param('id')), body.data.reason) });
  });

  return app;
}

/** 掛在 /api/service-sheets。 */
export function serviceSheetRoutes(deps: RouteDeps) {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  const sheetId = (raw: string) => idParam(raw, new ServiceSheetError('service_sheet_not_found'));

  app.get('/:id', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    return c.json({ serviceSheet: await getServiceSheet(deps, auth.providerId, viewerOf(auth.account), sheetId(c.req.param('id'))) });
  });

  app.get('/:id/pdf', requireAuth(deps), async (c) => {
    const auth = c.get('auth');
    const { bytes, workOrderNumber, versionNo } = await readServiceSheetPdf(deps, auth.providerId, viewerOf(auth.account), sheetId(c.req.param('id')));
    return c.body(new Uint8Array(bytes), 200, {
      'content-type': 'application/pdf',
      'content-disposition': `inline; filename="service-sheet-${workOrderNumber}-v${versionNo}.pdf"`,
    });
  });

  app.post('/:id/sign', requireAuth(deps), requireRole('technician'), async (c) => {
    const body = signBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ serviceSheet: await signServiceSheet(deps, actorOf(c.get('auth')), sheetId(c.req.param('id')), body.data) });
  });

  return app;
}
