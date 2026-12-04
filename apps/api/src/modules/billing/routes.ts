import { Hono } from 'hono';
import { z } from 'zod';
import { required, uuid } from '../../validation';
import type { ObjectStorage } from '../../storage/object-storage';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import { createAdjustment, listWorkOrderAdjustments } from './adjustments';
import { listWorkOrderDetails } from './details';
import { STATEMENT_STATUSES } from './repository';
import {
  BillingError,
  confirmStatement,
  getStatement,
  listPendingWorkOrders,
  listProviderStatements,
  postStatement,
  readStatementPdf,
  runStatementDraft,
  type BillingErrorCode,
} from './statements';

type RouteDeps = AuthDeps & { storage: ObjectStorage };

const BILLING_ERROR_STATUS: Record<BillingErrorCode, 404 | 409> = {
  customer_not_found: 404,
  statement_not_found: 404,
  statement_not_draft: 409,
  statement_not_confirmed: 409,
  statement_outdated: 409,
  statement_empty: 409,
  detail_not_found: 404,
  detail_not_billed: 409,
};

const invalidRequest = { error: 'invalid_request' } as const;
const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({ providerId: auth.providerId, accountId: auth.account.id });

const draftBody = z.strictObject({ customerId: uuid, month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) });
const confirmBody = z.strictObject({ contentHash: z.string().regex(/^[0-9a-f]{64}$/) });
const adjustmentBody = z.strictObject({ amount: z.number().int().refine((n) => n !== 0).refine((n) => Math.abs(n) <= 99_999_999), reason: required });
const listQuery = z.object({ customerId: uuid.optional(), status: z.enum(STATEMENT_STATUSES).optional() });

/**
 * 計費明細與月結單，掛在 /api/billing。月結（草稿、確認、入帳、待處理清單、明細）只有對帳人員與負責人能動（規格權限表）。
 */
export function billingRoutes(deps: RouteDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps), requireRole('reconciler'));

  app.onError((error, c) => {
    if (error instanceof BillingError) return c.json({ error: error.code }, BILLING_ERROR_STATUS[error.code]);
    throw error;
  });

  const statementId = (raw: string) => {
    const id = uuid.safeParse(raw);
    if (!id.success) throw new BillingError('statement_not_found');
    return id.data;
  };

  app.get('/pending', async (c) => c.json({ workOrders: await listPendingWorkOrders(deps, c.get('auth').providerId) }));

  app.get('/work-orders/:id/details', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ details: [], adjustments: [] });
    const providerId = c.get('auth').providerId;
    const [details, adjustments] = await Promise.all([listWorkOrderDetails(deps, providerId, id.data), listWorkOrderAdjustments(deps, providerId, id.data)]);
    return c.json({ details, adjustments });
  });

  // 月結單確認後才發現的錯誤：對已列月結的明細建立調整明細（列入下一期月結單）。
  app.post('/details/:id/adjustments', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) throw new BillingError('detail_not_found');
    const body = adjustmentBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ adjustment: await createAdjustment(deps, actorOf(c.get('auth')), id.data, body.data) }, 201);
  });

  app.get('/statements', async (c) => {
    const query = listQuery.safeParse(c.req.query());
    if (!query.success) return c.json(invalidRequest, 400);
    const statements = await listProviderStatements(deps, c.get('auth').providerId, {
      customerId: query.data.customerId ?? null,
      status: query.data.status ?? null,
    });
    return c.json({ statements });
  });

  app.post('/statements/draft', async (c) => {
    const body = draftBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ statement: await runStatementDraft(deps, actorOf(c.get('auth')), body.data) });
  });

  app.get('/statements/:id', async (c) => c.json({ statement: await getStatement(deps, c.get('auth').providerId, statementId(c.req.param('id'))) }));

  app.get('/statements/:id/pdf', async (c) => {
    const { bytes, number } = await readStatementPdf(deps, c.get('auth').providerId, statementId(c.req.param('id')));
    return new Response(bytes, {
      headers: { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="statement-${number}.pdf"` },
    });
  });

  app.post('/statements/:id/confirm', async (c) => {
    const body = confirmBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ statement: await confirmStatement(deps, actorOf(c.get('auth')), statementId(c.req.param('id')), body.data.contentHash) });
  });

  app.post('/statements/:id/post', async (c) =>
    c.json({ statement: await postStatement(deps, actorOf(c.get('auth')), statementId(c.req.param('id'))) }),
  );

  return app;
}
