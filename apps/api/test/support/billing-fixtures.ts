import { extractText, getDocumentProxy } from 'unpdf';
import type { Harness, TestClient } from './harness';
import { createEquipment, createSite, createWorkOrder, created } from './intake-fixtures';
import { recordInspection, recordLabor, recordPart, seedVisitScenario, startVisit } from './visit-fixtures';

/** 計費明細與月結測試共用：visit scenario 加上對帳人員。 */
export async function seedBilling(h: Harness) {
  const s = await seedVisitScenario(h);
  const reconcilerAccount = await h.createAccount(s.provider, { name: '對帳小姐', roles: ['reconciler'] });
  const reconciler = await h.signIn(reconcilerAccount);
  return { ...s, reconcilerAccount, reconciler };
}

export type BillingWorld = Awaited<ReturnType<typeof seedBilling>>;

/** 把時鐘撥到某時（台北時間 ISO），並讓各角色重新登入：session 只活 14 天，撥得比較遠舊的 cookie 會過期。 */
export async function moveClock(h: Harness, s: BillingWorld, at: string): Promise<void> {
  h.clock.set(new Date(at));
  const sessions: [TestClient, Parameters<Harness['signIn']>[0]][] = [
    [s.counter, s.counterAccount],
    [s.lead, s.technicianAccount],
    [s.ownerClient, s.owner],
    [s.reconciler, s.reconcilerAccount],
  ];
  for (const [client, account] of sessions) client.cookie = (await h.signIn(account)).cookie;
}

export const laborLine = (unitPrice = 600, quantity = 2) => ({ kind: 'labor', name: '冷凍技師工資', unit: '小時', quantity, unitPrice });
export const partLine = (name = '壓縮機', unitPrice = 1800, quantity = 1) => ({ kind: 'part', name, unit: '個', quantity, unitPrice });
export const visitFeeLine = (unitPrice = 500) => ({ kind: 'visit_fee', name: '到場費', unit: '次', quantity: 1, unitPrice });

export async function putQuote(counter: TestClient, workOrderId: string, baseVersion: number | null, lines: unknown[]): Promise<any> {
  const res = await counter.request('PUT', `/api/work-orders/${workOrderId}/quote`, { baseVersion, lines });
  if (res.status !== 200) throw new Error(`測試存報價失敗：${res.status} ${await res.text()}`);
  return (await json(res)).quote;
}

export async function authorize(counter: TestClient, workOrderId: string, lineId: string, decision: 'approved' | 'declined' = 'approved'): Promise<void> {
  const res = await counter.post(`/api/work-orders/${workOrderId}/quote/authorizations`, {
    lineId,
    decision,
    method: 'phone',
    authorizer: { name: '王小姐', phone: '0912-111-222', role: '店長' },
  });
  if (res.status !== 201) throw new Error(`測試記錄授權失敗：${res.status} ${await res.text()}`);
}

const SIGNER = { name: '王小姐', phone: '0912-111-222', role: '店長' };

export const json = (res: Response): Promise<any> => res.json();

/** 一張工單的計費明細（對帳人員查看）。 */
export const detailsOf = async (s: BillingWorld, workOrderId: string): Promise<any[]> =>
  (await json(await s.reconciler.get(`/api/billing/work-orders/${workOrderId}/details`))).details;

/** 產生（或重跑）月結單草稿，回月結單內容。 */
export async function draft(client: TestClient, customerId: string, month: string): Promise<any> {
  const res = await client.post('/api/billing/statements/draft', { customerId, month });
  if (res.status !== 200) throw new Error(`測試產生草稿失敗：${res.status} ${await res.text()}`);
  return (await json(res)).statement;
}

export const allLines = (statement: any): any[] => statement.sites.flatMap((site: any) => site.lines);

export async function pdfText(res: Response): Promise<string> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  return (await extractText(await getDocumentProxy(bytes), { mergePages: true })).text;
}

/** 技師凍結目前內容並由據點人員簽收，回簽收後的版本。 */
export async function freezeAndSign(tech: TestClient, workOrderId: string): Promise<any> {
  const frozen = await tech.post(`/api/work-orders/${workOrderId}/service-sheets`, {});
  if (![200, 201].includes(frozen.status)) throw new Error(`測試凍結服務單失敗：${frozen.status} ${await frozen.text()}`);
  const sheet = (await json(frozen)).serviceSheet;
  const res = await tech.post(`/api/service-sheets/${sheet.id}/sign`, { contentHash: sheet.contentHash, signer: SIGNER });
  if (res.status !== 200) throw new Error(`測試簽收失敗：${res.status} ${await res.text()}`);
  return (await json(res)).serviceSheet;
}

export interface JobVisit {
  /** YYYY-MM-DD（台北日期）。 */
  day: string;
  parts?: [name: string, quantity: number][];
  /** 檢查的觀察內容（記在工單的設備上）。 */
  inspections?: string[];
  laborHours?: number;
}

export interface Job {
  quoteLines?: unknown[];
  /** 要記授權的報價項目位置（0 起算）。 */
  authorize?: number[];
  visits: JobVisit[];
  /** 簽收服務單；預設簽收。 */
  sign?: boolean;
  /** 完工時間（台北時間 ISO）；不給就不完工。 */
  completeAt?: string;
  /** 工單的據點與設備；預設是 scenario 的清水店與大冰箱。 */
  place?: { siteId: string; equipmentId: string };
}

/** 建一張工單、報價、到場並簽收，依需要完工。回工單與報價項目。 */
export async function runJob(h: Harness, s: BillingWorld, job: Job): Promise<{ workOrder: any; quote: any }> {
  const place = job.place ?? { siteId: s.site.id, equipmentId: s.bigFridge.id };
  const workOrder = await createWorkOrder(s.counter, { siteId: place.siteId, leadTechnicianId: s.technicianAccount.id, equipmentIds: [place.equipmentId] });
  const quote = job.quoteLines ? await putQuote(s.counter, workOrder.id, null, job.quoteLines) : null;
  for (const index of job.authorize ?? []) await authorize(s.counter, workOrder.id, quote.lines[index].id);
  for (const v of job.visits) {
    const visit = await startVisit(s.lead, workOrder.id, `${v.day}T10:00:00+08:00`, `${v.day}T11:00:00+08:00`);
    for (const [name, quantity] of v.parts ?? []) await recordPart(s.lead, visit.id, place.equipmentId, name, quantity);
    for (const observation of v.inspections ?? []) await recordInspection(s.lead, visit.id, place.equipmentId, observation);
    if (v.laborHours !== undefined) await recordLabor(s.lead, visit.id, place.equipmentId, s.technicianAccount.id, v.laborHours);
  }
  if (job.sign ?? true) await freezeAndSign(s.lead, workOrder.id);
  if (job.completeAt) {
    await moveClock(h, s, job.completeAt);
    const res = await s.counter.post(`/api/work-orders/${workOrder.id}/complete`, { unsignedReason: job.sign === false ? '客戶不在' : undefined });
    if (res.status !== 200) throw new Error(`測試完工失敗：${res.status} ${await res.text()}`);
  }
  return { workOrder, quote };
}

/** 另一個沒有客戶的據點（客戶待確認）與其上的一台設備。 */
export async function pendingCustomerPlace(s: BillingWorld) {
  const site = await createSite(s.counter, { name: '新據點', address: '台中市西屯區 1 號', customerId: null });
  const equipment = await createEquipment(s.counter, site.id, s.category, { brand: '冰友', model: 'N-1' });
  return { site, equipment, place: { siteId: site.id, equipmentId: equipment.id } };
}

export async function createContract(s: BillingWorld, overrides: Record<string, unknown> = {}): Promise<any> {
  return (
    await created(
      await s.ownerClient.post('/api/contracts', {
        customerId: s.customer.id,
        equipmentIds: [s.bigFridge.id],
        startOn: '2026-01-01',
        endOn: '2026-12-31',
        coversLabor: true,
        coversParts: false,
        coversVisitFee: false,
        ...overrides,
      }),
    )
  ).contract;
}
