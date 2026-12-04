import type { Clock } from '../../clock';
import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import {
  deleteContact,
  findCustomer,
  findSite,
  insertContact,
  insertCustomer,
  insertSite,
  listContacts,
  listContactsByOwnerKind,
  listCustomers,
  listSites,
  lockContact,
  lockCustomer,
  lockSite,
  updateContact,
  updateCustomer,
  updateSite,
  type ContactOwner,
  type ContactRow,
  type CustomerRow,
  type SiteRow,
} from './repository';

export { findCustomer as findCustomerIn, findSite as findSiteIn, lockSite } from './repository';
export type { ContactOwner, ContactRow } from './repository';

/** 結帳日 31 即月底（當月沒有該日時也取月底）；客戶未指定時的預設值。 */
export const MONTH_END_BILLING_DAY = 31;

export type CustomerErrorCode = 'customer_not_found' | 'site_not_found' | 'contact_not_found' | 'invoice_identity_required';

export class CustomerError extends Error {
  constructor(readonly code: CustomerErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

export type CustomerView = CustomerRow & { contacts: ContactRow[] };
export type SiteView = SiteRow & { contacts: ContactRow[] };

export interface ContactInput {
  name: string;
  phone: string | null;
  role: string | null;
}

export interface CustomerInput {
  brandName: string;
  taxId: string | null;
  invoiceTitle: string | null;
  billingDay: number;
}

export interface SiteInput {
  name: string;
  address: string;
  phone: string | null;
  customerId: string | null;
}

const customerSnapshot = (c: CustomerInput) => ({
  brandName: c.brandName,
  taxId: c.taxId,
  invoiceTitle: c.invoiceTitle,
  billingDay: c.billingDay,
});
const siteSnapshot = (s: SiteInput) => ({ name: s.name, address: s.address, phone: s.phone, customerId: s.customerId });
const contactSnapshot = (owner: ContactOwner, c: ContactInput) => ({
  ownerType: owner.kind,
  ownerId: owner.id,
  name: c.name,
  phone: c.phone,
  role: c.role,
});

const sameFields = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

function assertInvoiceIdentity(customer: Pick<CustomerInput, 'taxId' | 'invoiceTitle'>): void {
  if (customer.taxId === null && customer.invoiceTitle === null) throw new CustomerError('invoice_identity_required');
}

const withContacts = <T extends { id: string }>(rows: T[], byOwner: Map<string, ContactRow[]>) =>
  rows.map((row) => ({ ...row, contacts: byOwner.get(row.id) ?? [] }));

async function requireCustomer(tx: Tx, id: string): Promise<CustomerRow> {
  const customer = await findCustomer(tx, id);
  if (!customer) throw new CustomerError('customer_not_found');
  return customer;
}

async function addContactIn(tx: Tx, clock: Clock, actor: Actor, owner: ContactOwner, input: ContactInput): Promise<ContactRow> {
  const contact = await insertContact(tx, { ...input, providerId: actor.providerId, owner, createdAt: clock.now() });
  await recordOperation(tx, clock, {
    providerId: actor.providerId,
    actorAccountId: actor.accountId,
    action: 'contact.created',
    targetType: 'contact',
    targetId: contact.id,
    before: null,
    after: contactSnapshot(owner, input),
  });
  return contact;
}

// ---- 客戶 ----

export function createCustomer(
  deps: Deps,
  actor: Actor,
  input: CustomerInput & { contacts: ContactInput[] },
): Promise<CustomerView> {
  assertInvoiceIdentity(input);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const customer = await insertCustomer(tx, { ...customerSnapshot(input), providerId: actor.providerId, createdAt: deps.clock.now() });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'customer.created',
      targetType: 'customer',
      targetId: customer.id,
      before: null,
      after: customerSnapshot(customer),
    });
    const owner: ContactOwner = { kind: 'customer', id: customer.id };
    const contacts: ContactRow[] = [];
    for (const contact of input.contacts) contacts.push(await addContactIn(tx, deps.clock, actor, owner, contact));
    return { ...customer, contacts };
  });
}

export function listProviderCustomers(deps: Deps, providerId: string): Promise<CustomerView[]> {
  return withProvider(deps.sql, providerId, async (tx) =>
    withContacts(await listCustomers(tx), await listContactsByOwnerKind(tx, 'customer')),
  );
}

export function getCustomer(deps: Deps, providerId: string, id: string): Promise<CustomerView> {
  return withProvider(deps.sql, providerId, async (tx) => ({
    ...(await requireCustomer(tx, id)),
    contacts: await listContacts(tx, { kind: 'customer', id }),
  }));
}

/** 只改送來的欄位（null 表示清空）；沒有實際變更就不寫入也不留紀錄。 */
export function changeCustomer(
  deps: Deps,
  actor: Actor,
  id: string,
  patch: Partial<CustomerInput>,
): Promise<CustomerView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await lockCustomer(tx, id);
    if (!current) throw new CustomerError('customer_not_found');
    const next: CustomerInput = { ...customerSnapshot(current), ...patch };
    assertInvoiceIdentity(next);
    const contacts = await listContacts(tx, { kind: 'customer', id });
    if (sameFields(customerSnapshot(current), next)) return { ...current, contacts };
    const updated = await updateCustomer(tx, id, next);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'customer.updated',
      targetType: 'customer',
      targetId: id,
      before: customerSnapshot(current),
      after: customerSnapshot(updated),
    });
    return { ...updated, contacts };
  });
}

// ---- 據點 ----

export function createSite(
  deps: Deps,
  actor: Actor,
  input: SiteInput & { contacts: ContactInput[] },
): Promise<SiteView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    if (input.customerId !== null) await requireCustomer(tx, input.customerId);
    const site = await insertSite(tx, { ...siteSnapshot(input), providerId: actor.providerId, createdAt: deps.clock.now() });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'site.created',
      targetType: 'site',
      targetId: site.id,
      before: null,
      after: siteSnapshot(site),
    });
    const owner: ContactOwner = { kind: 'site', id: site.id };
    const contacts: ContactRow[] = [];
    for (const contact of input.contacts) contacts.push(await addContactIn(tx, deps.clock, actor, owner, contact));
    return { ...site, contacts };
  });
}

/** customerId 省略列全部；null 只列「客戶待確認」；給 id 列該客戶的據點。 */
export function listProviderSites(deps: Deps, providerId: string, customerId?: string | null): Promise<SiteView[]> {
  return withProvider(deps.sql, providerId, async (tx) =>
    withContacts(await listSites(tx, customerId), await listContactsByOwnerKind(tx, 'site')),
  );
}

export function getSite(deps: Deps, providerId: string, id: string): Promise<SiteView> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const site = await findSite(tx, id);
    if (!site) throw new CustomerError('site_not_found');
    return { ...site, contacts: await listContacts(tx, { kind: 'site', id }) };
  });
}

/**
 * 在呼叫端的交易內修改據點，回修改後的據點與修改前的客戶。改掛客戶（含退回 null「客戶待確認」）時，
 * 據點上設備的合約涵蓋要在同一交易結束，由 equipment/relocation.ts 的 changeSite 接上；舊紀錄的客戶由各工單自己的快照保存，不受影響。
 */
export async function changeSiteIn(
  tx: Tx,
  clock: Clock,
  actor: Actor,
  id: string,
  patch: Partial<SiteInput>,
): Promise<{ site: SiteView; previousCustomerId: string | null }> {
  const current = await lockSite(tx, id);
  if (!current) throw new CustomerError('site_not_found');
  const next: SiteInput = { ...siteSnapshot(current), ...patch };
  if (next.customerId !== null && next.customerId !== current.customerId) await requireCustomer(tx, next.customerId);
  const contacts = await listContacts(tx, { kind: 'site', id });
  if (sameFields(siteSnapshot(current), next)) return { site: { ...current, contacts }, previousCustomerId: current.customerId };
  const updated = await updateSite(tx, id, next);
  await recordOperation(tx, clock, {
    providerId: actor.providerId,
    actorAccountId: actor.accountId,
    action: 'site.updated',
    targetType: 'site',
    targetId: id,
    before: siteSnapshot(current),
    after: siteSnapshot(updated),
  });
  return { site: { ...updated, contacts }, previousCustomerId: current.customerId };
}

// ---- 聯絡人（客戶與據點共用） ----

async function lockOwner(tx: Tx, owner: ContactOwner): Promise<void> {
  if (owner.kind === 'customer') {
    if (!(await lockCustomer(tx, owner.id))) throw new CustomerError('customer_not_found');
  } else if (!(await lockSite(tx, owner.id))) {
    throw new CustomerError('site_not_found');
  }
}

export function addContact(deps: Deps, actor: Actor, owner: ContactOwner, input: ContactInput): Promise<ContactRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    await lockOwner(tx, owner);
    return addContactIn(tx, deps.clock, actor, owner, input);
  });
}

export function changeContact(
  deps: Deps,
  actor: Actor,
  owner: ContactOwner,
  contactId: string,
  patch: Partial<ContactInput>,
): Promise<ContactRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    await lockOwner(tx, owner);
    const current = await lockContact(tx, owner, contactId);
    if (!current) throw new CustomerError('contact_not_found');
    const before: ContactInput = { name: current.name, phone: current.phone, role: current.role };
    const next: ContactInput = { ...before, ...patch };
    if (sameFields(before, next)) return current;
    const updated = await updateContact(tx, contactId, next);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'contact.updated',
      targetType: 'contact',
      targetId: contactId,
      before: contactSnapshot(owner, before),
      after: contactSnapshot(owner, next),
    });
    return updated;
  });
}

export function removeContact(deps: Deps, actor: Actor, owner: ContactOwner, contactId: string): Promise<void> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    await lockOwner(tx, owner);
    const current = await lockContact(tx, owner, contactId);
    if (!current) throw new CustomerError('contact_not_found');
    await deleteContact(tx, contactId);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'contact.deleted',
      targetType: 'contact',
      targetId: contactId,
      before: contactSnapshot(owner, current),
      after: null,
    });
  });
}
