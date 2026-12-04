import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import { hasAnyRole } from '../auth/roles';
import { changeSite } from '../equipment/relocation';
import type { AuthDeps } from '../auth/service';
import {
  CustomerError,
  MONTH_END_BILLING_DAY,
  addContact,
  changeContact,
  changeCustomer,
  createCustomer,
  createSite,
  getCustomer,
  getSite,
  listProviderCustomers,
  listProviderSites,
  removeContact,
  type ContactOwner,
  type CustomerErrorCode,
} from './service';

const required = z.string().trim().min(1);
// 空字串視同沒填；null 表示清空。
const optional = z
  .string()
  .trim()
  .nullable()
  .transform((value) => (value === '' ? null : value));
const billingDay = z.number().int().min(1).max(31);

const contactBody = z.object({ name: required, phone: optional.optional(), role: optional.optional() });
const contactPatchBody = contactBody.partial();
const contactList = z.array(contactBody).default([]);

const customerFields = z.object({
  brandName: required,
  taxId: z.string().trim().regex(/^[0-9]{8}$/).nullable(),
  invoiceTitle: optional,
  billingDay,
});
const createCustomerBody = customerFields
  .partial({ taxId: true, invoiceTitle: true, billingDay: true })
  .extend({ contacts: contactList });
const patchCustomerBody = customerFields.partial();
const billingDayBody = z.object({ billingDay });

const customerRef = z.string().uuid().nullable();
const siteFields = z.object({ name: required, address: required, phone: optional, customerId: customerRef });
const createSiteBody = siteFields.partial({ phone: true, customerId: true }).extend({ contacts: contactList });
const patchSiteBody = siteFields.partial();

const STATUS: Record<CustomerErrorCode, 400 | 404> = {
  customer_not_found: 404,
  site_not_found: 404,
  contact_not_found: 404,
  invoice_identity_required: 400,
};

const invalidRequest = { error: 'invalid_request' } as const;
const forbidden = { error: 'forbidden' } as const;

const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);
const actorOf = (auth: { providerId: string; account: { id: string } }) => ({
  providerId: auth.providerId,
  accountId: auth.account.id,
});

/** 結帳日只有對帳人員（或負責人）能設定，櫃檯不行（GLOSSARY「對帳人員」、規格權限表）。 */
const canSetBillingDay = (auth: { account: { roles: Parameters<typeof hasAnyRole>[0] } }) =>
  hasAnyRole(auth.account.roles, ['reconciler']);

/** 掛在 /:id/contacts 底下，客戶與據點共用。 */
function contactRoutes(deps: AuthDeps, kind: ContactOwner['kind']) {
  const app = new Hono<AuthEnv>();
  const counterOnly = [requireAuth(deps), requireRole('counter')] as const;
  const ownerOf = (id: string): ContactOwner => ({ kind, id });

  app.post('/:id/contacts', ...counterOnly, async (c) => {
    const body = contactBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { name, phone, role } = body.data;
    const contact = await addContact(deps, actorOf(c.get('auth')), ownerOf(c.req.param('id')), {
      name,
      phone: phone ?? null,
      role: role ?? null,
    });
    return c.json({ contact }, 201);
  });

  app.patch('/:id/contacts/:contactId', ...counterOnly, async (c) => {
    const body = contactPatchBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const contact = await changeContact(deps, actorOf(c.get('auth')), ownerOf(c.req.param('id')), c.req.param('contactId'), body.data);
    return c.json({ contact });
  });

  app.delete('/:id/contacts/:contactId', ...counterOnly, async (c) => {
    await removeContact(deps, actorOf(c.get('auth')), ownerOf(c.req.param('id')), c.req.param('contactId'));
    return c.body(null, 204);
  });

  return app;
}

export function customerRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  const counterOnly = [requireAuth(deps), requireRole('counter')] as const;
  const readers = [requireAuth(deps), requireRole('counter', 'reconciler')] as const;

  app.onError((error, c) => {
    if (error instanceof CustomerError) return c.json({ error: error.code }, STATUS[error.code]);
    throw error;
  });

  app.get('/', ...readers, async (c) => c.json({ customers: await listProviderCustomers(deps, c.get('auth').providerId) }));

  app.get('/:id', ...readers, async (c) =>
    c.json({ customer: await getCustomer(deps, c.get('auth').providerId, c.req.param('id')) }),
  );

  app.post('/', ...counterOnly, async (c) => {
    const body = createCustomerBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    if (body.data.billingDay !== undefined && !canSetBillingDay(c.get('auth'))) return c.json(forbidden, 403);
    const { contacts, ...fields } = body.data;
    const customer = await createCustomer(deps, actorOf(c.get('auth')), {
      brandName: fields.brandName,
      taxId: fields.taxId ?? null,
      invoiceTitle: fields.invoiceTitle ?? null,
      billingDay: fields.billingDay ?? MONTH_END_BILLING_DAY,
      contacts: contacts.map((contact) => ({ name: contact.name, phone: contact.phone ?? null, role: contact.role ?? null })),
    });
    return c.json({ customer }, 201);
  });

  app.patch('/:id', ...counterOnly, async (c) => {
    const body = patchCustomerBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    if (body.data.billingDay !== undefined && !canSetBillingDay(c.get('auth'))) return c.json(forbidden, 403);
    return c.json({ customer: await changeCustomer(deps, actorOf(c.get('auth')), c.req.param('id'), body.data) });
  });

  // 對帳人員不能編輯客戶其他欄位，所以結帳日另有專用路由。
  app.put('/:id/billing-day', requireAuth(deps), requireRole('reconciler'), async (c) => {
    const body = billingDayBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ customer: await changeCustomer(deps, actorOf(c.get('auth')), c.req.param('id'), body.data) });
  });

  app.route('/', contactRoutes(deps, 'customer'));
  return app;
}

export function siteRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  const counterOnly = [requireAuth(deps), requireRole('counter')] as const;
  const readers = [requireAuth(deps), requireRole('counter', 'reconciler')] as const;

  app.onError((error, c) => {
    if (error instanceof CustomerError) return c.json({ error: error.code }, STATUS[error.code]);
    throw error;
  });

  // ?customerId=<id> 列該客戶的據點；?customerId=pending 列「客戶待確認」的據點。
  app.get('/', ...readers, async (c) => {
    const filter = c.req.query('customerId');
    if (filter !== undefined && filter !== 'pending' && !z.string().uuid().safeParse(filter).success) {
      return c.json(invalidRequest, 400);
    }
    const customerId = filter === undefined ? undefined : filter === 'pending' ? null : filter;
    return c.json({ sites: await listProviderSites(deps, c.get('auth').providerId, customerId) });
  });

  app.get('/:id', ...readers, async (c) =>
    c.json({ site: await getSite(deps, c.get('auth').providerId, c.req.param('id')) }),
  );

  app.post('/', ...counterOnly, async (c) => {
    const body = createSiteBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    const { contacts, ...fields } = body.data;
    const site = await createSite(deps, actorOf(c.get('auth')), {
      name: fields.name,
      address: fields.address,
      phone: fields.phone ?? null,
      customerId: fields.customerId ?? null,
      contacts: contacts.map((contact) => ({ name: contact.name, phone: contact.phone ?? null, role: contact.role ?? null })),
    });
    return c.json({ site }, 201);
  });

  app.patch('/:id', ...counterOnly, async (c) => {
    const body = patchSiteBody.safeParse(await readJson(c));
    if (!body.success) return c.json(invalidRequest, 400);
    return c.json({ site: await changeSite(deps, actorOf(c.get('auth')), c.req.param('id'), body.data) });
  });

  app.route('/', contactRoutes(deps, 'site'));
  return app;
}
