import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import { hasAnyRole, type Role } from '../auth/roles';
import type { AuthDeps } from '../auth/service';
import { findFile } from '../files/service';
import { findPriceItem } from '../price-list/service';
import {
  getWorkOrder,
  loadSiteContext,
  lockCorrectableWorkOrder,
  lockOpenWorkOrder,
  readableWorkOrder,
  resolvePerson,
  type PersonInput,
  type Viewer,
} from '../work-orders/service';
import {
  TECHNICIAN_AUTHORIZATION_METHOD,
  type AuthorizationDecision,
  type AuthorizationMethod,
  type AuthorizationStatus,
  type QuoteLineKind,
} from './kinds';
import {
  authorizationsOf,
  findLineOfWorkOrder,
  findQuoteByWorkOrder,
  insertAuthorization,
  insertLines,
  insertQuote,
  insertVersion,
  linesOf,
  listVersions,
  setCurrentVersion,
  type AuthorizationRow,
  type LineRow,
  type NewLine,
  type QuoteRow,
  type VersionRow,
} from './repository';

export type { AuthorizationRow, LineRow, VersionRow } from './repository';

export type QuoteErrorCode =
  | 'quote_not_found'
  | 'version_conflict'
  | 'line_not_found'
  | 'price_item_not_found'
  | 'evidence_not_found'
  | 'method_not_allowed';

export class QuoteError extends Error {
  constructor(
    readonly code: QuoteErrorCode,
    /** version_conflict 時別人已經存好的目前版本，讓呼叫端重新讀取後再改。 */
    readonly currentVersion?: number,
  ) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

/** 帶 priceListItemId 時，類型、名稱、單位、單價都以價目表為預設，有給的欄位覆寫預設；否則類型、名稱、單價必填。 */
export interface QuoteLineInput {
  priceListItemId: string | null;
  kind: QuoteLineKind | null;
  name: string | null;
  unit: string | null;
  quantity: number;
  unitPrice: number | null;
}

export interface ReviseQuoteInput {
  /** 你看到的目前版本；第一次建立報價時為 null。 */
  baseVersion: number | null;
  lines: QuoteLineInput[];
}

export interface QuoteLineView extends LineRow {
  /** 數量 × 單價，四捨五入到整數元。 */
  amount: number;
  authorization: AuthorizationStatus;
  /** 這個版本這個項目的授權記錄，舊的在前。 */
  authorizations: AuthorizationRow[];
}

export interface QuoteView {
  id: string;
  workOrderId: string;
  /** 目前最新的版本號（樂觀鎖用）。 */
  currentVersion: number;
  /** 這份內容是哪個版本。 */
  version: number;
  createdBy: string;
  createdAt: Date;
  lines: QuoteLineView[];
  total: number;
  versions: VersionRow[];
}

/** 授權人候選：據點與其客戶的聯絡人。 */
export interface AuthorizerCandidate {
  contactId: string;
  name: string;
  phone: string | null;
  role: string | null;
  source: 'site' | 'customer';
}

export interface AuthorizationInput {
  lineId: string;
  decision: AuthorizationDecision;
  method: AuthorizationMethod;
  authorizer: PersonInput;
  /** 省略即現在。 */
  authorizedAt?: Date;
  evidenceFileId: string | null;
}

// 數量到小數第二位，先換成整數再乘，避免浮點誤差影響四捨五入。
export const lineAmount = (quantity: number, unitPrice: number): number => Math.round((Math.round(quantity * 100) * unitPrice) / 100);

const newLineOf = (line: LineRow | NewLine) => ({
  kind: line.kind,
  name: line.name,
  unit: line.unit,
  quantity: line.quantity,
  unitPrice: line.unitPrice,
  priceListItemId: line.priceListItemId,
});

const versionSnapshot = (version: number, lines: Array<LineRow | NewLine>) => ({
  version,
  lines: lines.map(newLineOf),
  total: lines.reduce((sum, line) => sum + lineAmount(line.quantity, line.unitPrice), 0),
});

const statusOf = (authorizations: AuthorizationRow[]): AuthorizationStatus => authorizations.at(-1)?.decision ?? 'unauthorized';

async function quoteViewOf(tx: Tx, quote: QuoteRow, version: number): Promise<QuoteView> {
  const [versions, lines] = await Promise.all([listVersions(tx, quote.id), linesOf(tx, quote.id, version)]);
  const shown = versions.find((v) => v.version === version);
  if (!shown) throw new QuoteError('quote_not_found');
  const authorizations = await authorizationsOf(tx, lines.map((line) => line.id));
  const views = lines.map((line): QuoteLineView => {
    const records = authorizations.get(line.id) ?? [];
    return { ...line, amount: lineAmount(line.quantity, line.unitPrice), authorization: statusOf(records), authorizations: records };
  });
  return {
    id: quote.id,
    workOrderId: quote.workOrderId,
    currentVersion: quote.currentVersion,
    version,
    createdBy: shown.createdBy,
    createdAt: shown.createdAt,
    lines: views,
    total: views.reduce((sum, line) => sum + line.amount, 0),
    versions,
  };
}

/** 工單目前版本的報價（服務單凍結時在呼叫端的交易內讀）；還沒有報價回 null。 */
export async function currentQuoteIn(tx: Tx, workOrderId: string): Promise<QuoteView | null> {
  const quote = await findQuoteByWorkOrder(tx, workOrderId);
  return quote ? quoteViewOf(tx, quote, quote.currentVersion) : null;
}

/** 讀報價：看全部的角色一律可讀，技師只能讀被指派給自己的工單（報價唯讀）。version 省略即目前版本。 */
export function getQuote(deps: Deps, providerId: string, viewer: Viewer, workOrderId: string, version?: number): Promise<QuoteView> {
  return withProvider(deps.sql, providerId, async (tx) => {
    await readableWorkOrder(tx, viewer, workOrderId);
    const quote = await findQuoteByWorkOrder(tx, workOrderId);
    if (!quote || (version !== undefined && version > quote.currentVersion)) throw new QuoteError('quote_not_found');
    return quoteViewOf(tx, quote, version ?? quote.currentVersion);
  });
}

async function resolveLines(tx: Tx, inputs: QuoteLineInput[]): Promise<NewLine[]> {
  const lines: NewLine[] = [];
  for (const [index, input] of inputs.entries()) {
    const item = input.priceListItemId === null ? null : await findPriceItem(tx, input.priceListItemId);
    if (input.priceListItemId !== null && !item) throw new QuoteError('price_item_not_found');
    lines.push({
      position: index + 1,
      kind: item?.kind ?? input.kind!,
      name: input.name ?? item?.name ?? '',
      unit: input.unit ?? item?.unit ?? null,
      quantity: input.quantity,
      unitPrice: input.unitPrice ?? item?.unitPrice ?? 0,
      priceListItemId: input.priceListItemId,
    });
  }
  return lines;
}

/**
 * 建立或修改報價：每次產生新版本，舊版本不變。baseVersion 必須等於目前版本（第一次建立為 null），
 * 否則回 version_conflict（別人已經更新）。鎖住工單後才比對與寫入，同一張工單的並行修改排隊，後到的一定看到前者的新版本。
 * 內容與目前版本完全相同就不新增版本、不留紀錄。
 */
export function reviseQuote(deps: Deps, actor: Actor, workOrderId: string, input: ReviseQuoteInput): Promise<QuoteView> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    await lockOpenWorkOrder(tx, workOrderId);
    const existing = await findQuoteByWorkOrder(tx, workOrderId);
    if (input.baseVersion === null && existing) throw new QuoteError('version_conflict', existing.currentVersion);
    if (input.baseVersion !== null && !existing) throw new QuoteError('quote_not_found');
    if (existing && input.baseVersion !== existing.currentVersion) throw new QuoteError('version_conflict', existing.currentVersion);

    const lines = await resolveLines(tx, input.lines);
    const current = existing ? await linesOf(tx, existing.id, existing.currentVersion) : null;
    if (existing && current && JSON.stringify(current.map(newLineOf)) === JSON.stringify(lines.map(newLineOf))) {
      return quoteViewOf(tx, existing, existing.currentVersion);
    }

    const now = deps.clock.now();
    const quote = existing ?? (await insertQuote(tx, { providerId: actor.providerId, workOrderId, createdAt: now }));
    const version = existing ? existing.currentVersion + 1 : 1;
    const scope = { providerId: actor.providerId, quoteId: quote.id, version };
    await insertVersion(tx, { ...scope, createdBy: actor.accountId, createdAt: now });
    await insertLines(tx, scope, lines);
    await setCurrentVersion(tx, quote.id, version);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'quote.version_created',
      targetType: 'quote',
      targetId: quote.id,
      before: current && existing ? versionSnapshot(existing.currentVersion, current) : null,
      after: versionSnapshot(version, lines),
    });
    return quoteViewOf(tx, { ...quote, currentVersion: version }, version);
  });
}

/** 據點與其客戶的聯絡人，供挑選授權人（也可以手打）。聯絡人之後新增或異動，這份清單隨之更新。 */
export async function listAuthorizers(deps: Deps, providerId: string, viewer: Viewer, workOrderId: string): Promise<AuthorizerCandidate[]> {
  await withProvider(deps.sql, providerId, (tx) => readableWorkOrder(tx, viewer, workOrderId));
  const { siteId } = await getWorkOrder(deps, providerId, workOrderId);
  const { site, customer } = await loadSiteContext(deps, providerId, siteId);
  const candidates = (source: AuthorizerCandidate['source'], contacts: Array<{ id: string; name: string; phone: string | null; role: string | null }>) =>
    contacts.map((contact): AuthorizerCandidate => ({ contactId: contact.id, name: contact.name, phone: contact.phone, role: contact.role, source }));
  return [...candidates('site', site.contacts), ...candidates('customer', customer?.contacts ?? [])];
}

/**
 * 記錄客戶方對「報價版本 × 項目」的授權。櫃檯（含負責人）可用任何方式；只有技師角色的帳號只能記「現場簽名」，
 * 而且須被指派到這張工單。授權人存快照（從聯絡人挑選或手打），之後聯絡人異動不影響。
 * 同一項目可再記一筆，以最後一筆為準；項目屬於哪個版本由項目決定，舊版本的項目也能記（記的是當時談的那一版）。
 * 工單完工或取消後、月結單確認前仍可補記（請款前先補齊）；補記不會自動開新的服務單版本，
 * 之後由技師重新凍結簽收、或由櫃檯記未簽收理由，計費明細才會反映。已列月結的工單回 billing_locked。
 */
export async function recordAuthorization(
  deps: Deps,
  actor: { providerId: string; account: { id: string; roles: readonly Role[] } },
  workOrderId: string,
  input: AuthorizationInput,
): Promise<AuthorizationRow> {
  const mayUseAnyMethod = hasAnyRole(actor.account.roles, ['counter']);
  if (!mayUseAnyMethod && input.method !== TECHNICIAN_AUTHORIZATION_METHOD) throw new QuoteError('method_not_allowed');

  const authorizer = await resolveAuthorizer(deps, actor.providerId, workOrderId, input.authorizer);
  const now = deps.clock.now();
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    await lockCorrectableWorkOrder(tx, workOrderId, mayUseAnyMethod ? undefined : actor.account.id);
    const line = await findLineOfWorkOrder(tx, workOrderId, input.lineId);
    if (!line) throw new QuoteError('line_not_found');
    if (input.evidenceFileId !== null && !(await findFile(tx, input.evidenceFileId))) throw new QuoteError('evidence_not_found');

    const authorization = await insertAuthorization(tx, {
      providerId: actor.providerId,
      quoteLineId: line.id,
      decision: input.decision,
      method: input.method,
      authorizer,
      authorizedAt: input.authorizedAt ?? now,
      evidenceFileId: input.evidenceFileId,
      recordedBy: actor.account.id,
      createdAt: now,
    });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.account.id,
      action: 'quote.authorization_recorded',
      targetType: 'quote_authorization',
      targetId: authorization.id,
      before: null,
      after: {
        quoteId: line.quoteId,
        version: line.version,
        lineId: line.id,
        lineName: line.name,
        amount: lineAmount(line.quantity, line.unitPrice),
        decision: authorization.decision,
        method: authorization.method,
        authorizer: authorization.authorizer,
        authorizedAt: authorization.authorizedAt,
        evidenceFileId: authorization.evidenceFileId,
      },
    });
    return authorization;
  });
}

async function resolveAuthorizer(deps: Deps, providerId: string, workOrderId: string, input: PersonInput) {
  if (!('contactId' in input)) return input;
  const { siteId } = await getWorkOrder(deps, providerId, workOrderId);
  return resolvePerson(input, await loadSiteContext(deps, providerId, siteId))!;
}
