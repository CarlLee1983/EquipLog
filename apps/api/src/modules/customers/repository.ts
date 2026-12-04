import type { Tx } from '../../db/client';

export interface ContactRow {
  id: string;
  name: string;
  phone: string | null;
  role: string | null;
  createdAt: Date;
}

export interface CustomerRow {
  id: string;
  brandName: string;
  taxId: string | null;
  invoiceTitle: string | null;
  billingDay: number;
  createdAt: Date;
}

export interface SiteRow {
  id: string;
  customerId: string | null;
  name: string;
  address: string;
  phone: string | null;
  createdAt: Date;
}

/** 聯絡人屬於客戶或據點其一（資料表 CHECK 保證恰好一個）。 */
export type ContactOwner = { kind: 'customer'; id: string } | { kind: 'site'; id: string };

const toContact = (row: Record<string, any>): ContactRow => ({
  id: row.id,
  name: row.name,
  phone: row.phone,
  role: row.role,
  createdAt: row.created_at,
});

const toCustomer = (row: Record<string, any>): CustomerRow => ({
  id: row.id,
  brandName: row.brand_name,
  taxId: row.tax_id,
  invoiceTitle: row.invoice_title,
  billingDay: row.billing_day,
  createdAt: row.created_at,
});

const toSite = (row: Record<string, any>): SiteRow => ({
  id: row.id,
  customerId: row.customer_id,
  name: row.name,
  address: row.address,
  phone: row.phone,
  createdAt: row.created_at,
});

export async function insertCustomer(
  tx: Tx,
  customer: Omit<CustomerRow, 'id'> & { providerId: string },
): Promise<CustomerRow> {
  const [row] = await tx`
    INSERT INTO customers (provider_id, brand_name, tax_id, invoice_title, billing_day, created_at)
    VALUES (${customer.providerId}, ${customer.brandName}, ${customer.taxId}, ${customer.invoiceTitle},
            ${customer.billingDay}, ${customer.createdAt})
    RETURNING id, brand_name, tax_id, invoice_title, billing_day, created_at`;
  return toCustomer(row);
}

export async function listCustomers(tx: Tx): Promise<CustomerRow[]> {
  const rows = await tx`SELECT id, brand_name, tax_id, invoice_title, billing_day, created_at FROM customers ORDER BY created_at, id`;
  return rows.map(toCustomer);
}

export async function findCustomer(tx: Tx, id: string): Promise<CustomerRow | null> {
  const [row] = await tx`SELECT id, brand_name, tax_id, invoice_title, billing_day, created_at FROM customers WHERE id = ${id}`;
  return row ? toCustomer(row) : null;
}

/** 鎖住該列直到交易結束；RLS 之外的維保商讀不到，回 null。 */
export async function lockCustomer(tx: Tx, id: string): Promise<CustomerRow | null> {
  const [row] = await tx`SELECT id, brand_name, tax_id, invoice_title, billing_day, created_at FROM customers WHERE id = ${id} FOR UPDATE`;
  return row ? toCustomer(row) : null;
}

export async function updateCustomer(
  tx: Tx,
  id: string,
  values: Pick<CustomerRow, 'brandName' | 'taxId' | 'invoiceTitle' | 'billingDay'>,
): Promise<CustomerRow> {
  const [row] = await tx`
    UPDATE customers
    SET brand_name = ${values.brandName}, tax_id = ${values.taxId}, invoice_title = ${values.invoiceTitle},
        billing_day = ${values.billingDay}
    WHERE id = ${id}
    RETURNING id, brand_name, tax_id, invoice_title, billing_day, created_at`;
  return toCustomer(row);
}

export async function insertSite(
  tx: Tx,
  site: Omit<SiteRow, 'id'> & { providerId: string },
): Promise<SiteRow> {
  const [row] = await tx`
    INSERT INTO sites (provider_id, customer_id, name, address, phone, created_at)
    VALUES (${site.providerId}, ${site.customerId}, ${site.name}, ${site.address}, ${site.phone}, ${site.createdAt})
    RETURNING id, customer_id, name, address, phone, created_at`;
  return toSite(row);
}

/** customerId 為 undefined 列全部；為 null 只列「客戶待確認」的據點。 */
export async function listSites(tx: Tx, customerId?: string | null): Promise<SiteRow[]> {
  const rows =
    customerId === undefined
      ? await tx`SELECT id, customer_id, name, address, phone, created_at FROM sites ORDER BY created_at, id`
      : customerId === null
        ? await tx`SELECT id, customer_id, name, address, phone, created_at FROM sites WHERE customer_id IS NULL ORDER BY created_at, id`
        : await tx`SELECT id, customer_id, name, address, phone, created_at FROM sites WHERE customer_id = ${customerId} ORDER BY created_at, id`;
  return rows.map(toSite);
}

export async function findSite(tx: Tx, id: string): Promise<SiteRow | null> {
  const [row] = await tx`SELECT id, customer_id, name, address, phone, created_at FROM sites WHERE id = ${id}`;
  return row ? toSite(row) : null;
}

export async function lockSite(tx: Tx, id: string): Promise<SiteRow | null> {
  const [row] = await tx`SELECT id, customer_id, name, address, phone, created_at FROM sites WHERE id = ${id} FOR UPDATE`;
  return row ? toSite(row) : null;
}

export async function updateSite(
  tx: Tx,
  id: string,
  values: Pick<SiteRow, 'customerId' | 'name' | 'address' | 'phone'>,
): Promise<SiteRow> {
  const [row] = await tx`
    UPDATE sites
    SET customer_id = ${values.customerId}, name = ${values.name}, address = ${values.address}, phone = ${values.phone}
    WHERE id = ${id}
    RETURNING id, customer_id, name, address, phone, created_at`;
  return toSite(row);
}

const ownerColumns = (owner: ContactOwner) => ({
  customerId: owner.kind === 'customer' ? owner.id : null,
  siteId: owner.kind === 'site' ? owner.id : null,
});

export async function insertContact(
  tx: Tx,
  contact: Omit<ContactRow, 'id'> & { providerId: string; owner: ContactOwner },
): Promise<ContactRow> {
  const { customerId, siteId } = ownerColumns(contact.owner);
  const [row] = await tx`
    INSERT INTO contacts (provider_id, customer_id, site_id, name, phone, role, created_at)
    VALUES (${contact.providerId}, ${customerId}, ${siteId}, ${contact.name}, ${contact.phone}, ${contact.role}, ${contact.createdAt})
    RETURNING id, name, phone, role, created_at`;
  return toContact(row);
}

export async function listContacts(tx: Tx, owner: ContactOwner): Promise<ContactRow[]> {
  const rows =
    owner.kind === 'customer'
      ? await tx`SELECT id, name, phone, role, created_at FROM contacts WHERE customer_id = ${owner.id} ORDER BY created_at, id`
      : await tx`SELECT id, name, phone, role, created_at FROM contacts WHERE site_id = ${owner.id} ORDER BY created_at, id`;
  return rows.map(toContact);
}

/** 一次取出全部客戶（或全部據點）的聯絡人，依擁有者 id 分組。 */
export async function listContactsByOwnerKind(tx: Tx, kind: ContactOwner['kind']): Promise<Map<string, ContactRow[]>> {
  const rows =
    kind === 'customer'
      ? await tx`SELECT customer_id AS owner_id, id, name, phone, role, created_at FROM contacts WHERE customer_id IS NOT NULL ORDER BY created_at, id`
      : await tx`SELECT site_id AS owner_id, id, name, phone, role, created_at FROM contacts WHERE site_id IS NOT NULL ORDER BY created_at, id`;
  const byOwner = new Map<string, ContactRow[]>();
  for (const row of rows) {
    const list = byOwner.get(row.owner_id) ?? [];
    list.push(toContact(row));
    byOwner.set(row.owner_id, list);
  }
  return byOwner;
}

/** 鎖住該聯絡人且確認它屬於 owner；不屬於或不存在回 null。 */
export async function lockContact(tx: Tx, owner: ContactOwner, id: string): Promise<ContactRow | null> {
  const [row] =
    owner.kind === 'customer'
      ? await tx`SELECT id, name, phone, role, created_at FROM contacts WHERE id = ${id} AND customer_id = ${owner.id} FOR UPDATE`
      : await tx`SELECT id, name, phone, role, created_at FROM contacts WHERE id = ${id} AND site_id = ${owner.id} FOR UPDATE`;
  return row ? toContact(row) : null;
}

export async function updateContact(
  tx: Tx,
  id: string,
  values: Pick<ContactRow, 'name' | 'phone' | 'role'>,
): Promise<ContactRow> {
  const [row] = await tx`
    UPDATE contacts SET name = ${values.name}, phone = ${values.phone}, role = ${values.role}
    WHERE id = ${id}
    RETURNING id, name, phone, role, created_at`;
  return toContact(row);
}

export async function deleteContact(tx: Tx, id: string): Promise<void> {
  await tx`DELETE FROM contacts WHERE id = ${id}`;
}
