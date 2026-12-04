import { send } from './api';

export interface Contact {
  id: string;
  name: string;
  phone: string | null;
  role: string | null;
}

export interface Customer {
  id: string;
  brandName: string;
  taxId: string | null;
  invoiceTitle: string | null;
  /** 每月幾號結帳；31 即月底。 */
  billingDay: number;
  contacts: Contact[];
}

export interface Site {
  id: string;
  /** null 即「客戶待確認」。 */
  customerId: string | null;
  name: string;
  address: string;
  phone: string | null;
  contacts: Contact[];
}

export const MONTH_END_BILLING_DAY = 31;

/** 非 2xx 就丟出錯誤碼（API 的 error 欄位），讓畫面顯示。 */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function fetchCustomers(): Promise<Customer[]> {
  return (await (await ok(await send('GET', '/api/customers'))).json()).customers;
}

export async function fetchSites(): Promise<Site[]> {
  return (await (await ok(await send('GET', '/api/sites'))).json()).sites;
}

export async function createCustomer(body: Record<string, unknown>): Promise<void> {
  await ok(await send('POST', '/api/customers', body));
}

export async function createSite(body: Record<string, unknown>): Promise<void> {
  await ok(await send('POST', '/api/sites', body));
}

export async function patchSite(id: string, body: Record<string, unknown>): Promise<void> {
  await ok(await send('PATCH', `/api/sites/${id}`, body));
}

export async function setBillingDay(customerId: string, billingDay: number): Promise<void> {
  await ok(await send('PUT', `/api/customers/${customerId}/billing-day`, { billingDay }));
}

type ContactParent = 'customers' | 'sites';

export async function addContact(parent: ContactParent, id: string, body: Record<string, unknown>): Promise<void> {
  await ok(await send('POST', `/api/${parent}/${id}/contacts`, body));
}

export async function patchContact(parent: ContactParent, id: string, contactId: string, body: Record<string, unknown>): Promise<void> {
  await ok(await send('PATCH', `/api/${parent}/${id}/contacts/${contactId}`, body));
}

export async function deleteContact(parent: ContactParent, id: string, contactId: string): Promise<void> {
  await ok(await send('DELETE', `/api/${parent}/${id}/contacts/${contactId}`));
}
