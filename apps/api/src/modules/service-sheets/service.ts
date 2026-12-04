import type { Clock } from '../../clock';
import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { regenerateBillingDetails } from '../billing/details';
import { findFile, readFileBytes, storeGeneratedFile } from '../files/service';
import { CLOSED_STATUSES } from '../work-orders/status';
import type { WorkOrderRow } from '../work-orders/repository';
import { lockCorrectableWorkOrder, lockWorkOrderForSheet, readableWorkOrder, type Viewer } from '../work-orders/service';
import type { ObjectStorage } from '../../storage/object-storage';
import { renderServiceSheetPdf } from './pdf';
import {
  findVersion,
  insertVersion,
  latestBillableVersion,
  latestVersion,
  listVersions,
  markSigned,
  markUnsignedReason,
  updateDraft,
  type SheetRow,
  type SignedInfo,
} from './repository';
import { buildSnapshot, hashSnapshot } from './snapshot';

export type { SheetRow } from './repository';

export type ServiceSheetErrorCode =
  | 'service_sheet_not_found'
  | 'already_signed'
  | 'no_changes'
  | 'sheet_outdated'
  | 'signature_not_found'
  | 'work_order_not_closed';

export class ServiceSheetError extends Error {
  constructor(readonly code: ServiceSheetErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type SheetDeps = Deps & { storage: ObjectStorage };
type Actor = { providerId: string; accountId: string };

/**
 * 讓最新一版服務單跟上工單目前的內容。內容沒變就不動；最新版未簽收就就地更新；已簽收（或還沒有任何版本且 createIfMissing）
 * 就開下一版未簽收的版本。已簽收的版本從不被修改，簽收後的內容修改因此一定落在新版本上。
 */
async function syncLatest(
  tx: Tx,
  clock: Clock,
  actor: Actor,
  workOrder: WorkOrderRow,
  createIfMissing: boolean,
): Promise<{ sheet: SheetRow; created: boolean } | null> {
  const latest = await latestVersion(tx, workOrder.id);
  if (!latest && !createIfMissing) return null;
  const snapshot = await buildSnapshot(tx, workOrder);
  const contentHash = hashSnapshot(snapshot);
  if (latest?.contentHash === contentHash) return { sheet: latest, created: false };
  if (latest && latest.signed === null) {
    await updateDraft(tx, latest.id, snapshot, contentHash);
    return { sheet: { ...latest, snapshot, contentHash }, created: false };
  }
  const sheet = await insertVersion(tx, {
    providerId: actor.providerId,
    workOrderId: workOrder.id,
    versionNo: (latest?.versionNo ?? 0) + 1,
    snapshot,
    contentHash,
    createdBy: actor.accountId,
    createdAt: clock.now(),
  });
  await recordOperation(tx, clock, {
    providerId: actor.providerId,
    actorAccountId: actor.accountId,
    action: latest ? 'service_sheet.revised_after_signing' : 'service_sheet.created',
    targetType: 'service_sheet_version',
    targetId: sheet.id,
    before: latest ? { versionNo: latest.versionNo, contentHash: latest.contentHash } : null,
    after: { versionNo: sheet.versionNo, contentHash },
  });
  return { sheet, created: true };
}

/**
 * 到場內容被修改後呼叫（與修改同一個交易、已鎖住工單）：只要工單已有服務單版本，就讓最新版反映修改。
 * 沒有任何版本時什麼都不做，第一版由技師在到場結束時凍結。工單已結束時，修改可能讓原本記了未簽收理由的版本失效，
 * 所以計費明細一併從目前最後可計費的版本重算（內容沒變的列照舊，不會重複）。
 */
export async function refreshAfterEdit(tx: Tx, clock: Clock, actor: Actor, workOrder: WorkOrderRow): Promise<void> {
  await syncLatest(tx, clock, actor, workOrder, false);
  if (CLOSED_STATUSES.includes(workOrder.status)) {
    await regenerateBillingDetails(tx, clock, actor.providerId, workOrder, await lastBillableSheet(tx, workOrder.id));
  }
}

/** 工單最後可計費的服務單版本（已簽收、或已記未簽收理由；計費明細的來源）；沒有回 null。 */
export const lastBillableSheet = (tx: Tx, workOrderId: string): Promise<SheetRow | null> => latestBillableVersion(tx, workOrderId);

/** 工單最新一版服務單是否已簽收（沒有任何版本算未簽收）。 */
export async function isLatestSheetSigned(tx: Tx, workOrderId: string): Promise<boolean> {
  return (await latestVersion(tx, workOrderId))?.signed != null;
}

/**
 * 凍結目前內容：還沒有版本就建第一版；最新版未簽收就刷新它（回傳同一版）；最新版已簽收且內容沒變回 no_changes。
 * 只有被指派的技師。
 */
export function freezeServiceSheet(deps: Deps, actor: Actor, workOrderId: string): Promise<{ sheet: SheetRow; created: boolean }> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const workOrder = await lockWorkOrderForSheet(tx, actor.accountId, workOrderId);
    const result = (await syncLatest(tx, deps.clock, actor, workOrder, true))!;
    if (!result.created && result.sheet.signed !== null) throw new ServiceSheetError('no_changes');
    return result;
  });
}

export interface SignInput {
  /** 簽收人看到的那一版內容的雜湊；內容之後又變了就回 sheet_outdated。 */
  contentHash: string;
  signer: SignedInfo['signer'];
  signatureFileId: string | null;
}

/** 簽收：確認簽的是目前內容，凍結 PDF 並一次寫入簽收資料；與內容修改共用工單列鎖，不會交錯。 */
export function signServiceSheet(deps: SheetDeps, actor: Actor, sheetId: string, input: SignInput): Promise<SheetRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const found = await findVersion(tx, sheetId);
    if (!found) throw new ServiceSheetError('service_sheet_not_found');
    const workOrder = await lockWorkOrderForSheet(tx, actor.accountId, found.workOrderId);
    const sheet = (await findVersion(tx, sheetId))!;
    if (sheet.signed !== null) throw new ServiceSheetError('already_signed');
    if (input.contentHash !== sheet.contentHash || hashSnapshot(await buildSnapshot(tx, workOrder)) !== sheet.contentHash) {
      throw new ServiceSheetError('sheet_outdated');
    }
    if (input.signatureFileId !== null && !(await findFile(tx, input.signatureFileId))) {
      throw new ServiceSheetError('signature_not_found');
    }
    const signedAt = deps.clock.now();
    const pdf = await renderServiceSheetPdf(sheet.snapshot, {
      versionNo: sheet.versionNo,
      generatedAt: signedAt,
      signed: { signedAt, signer: input.signer },
    });
    const file = await storeGeneratedFile(tx, deps, actor.providerId, { id: crypto.randomUUID(), contentType: 'application/pdf', bytes: pdf });
    await markSigned(tx, sheetId, {
      signedAt,
      signer: input.signer,
      signatureFileId: input.signatureFileId,
      signedBy: actor.accountId,
      pdfFileId: file.id,
    });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'service_sheet.signed',
      targetType: 'service_sheet_version',
      targetId: sheetId,
      before: { signed: false },
      after: { signed: true, versionNo: sheet.versionNo, signerName: input.signer.name, pdfFileId: file.id },
    });
    const signedSheet = (await findVersion(tx, sheetId))!;
    // 工單結束後才簽收（完工時記了未簽收理由、或取消後補簽）：計費明細以這個新的最後簽收版本重新產生。
    if (CLOSED_STATUSES.includes(workOrder.status)) await regenerateBillingDetails(tx, deps.clock, actor.providerId, workOrder, signedSheet);
    return signedSheet;
  });
}

/**
 * 完工或取消後，客戶沒有簽收最新內容（完工後修正用料、補記授權之後的新版本）：櫃檯記下理由，這一版就成為計費明細的來源。
 * 先讓最新版跟上工單目前的內容（沒有版本就建第一版）；最新內容已簽收就沒有東西可記（already_signed）。
 * 月結單已確認（明細已列月結）的工單回 billing_locked；未結的工單不適用（完工時有自己的未簽收理由）。
 */
export function waiveSignature(deps: Deps, actor: Actor, workOrderId: string, reason: string): Promise<SheetRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const workOrder = await lockCorrectableWorkOrder(tx, workOrderId);
    if (!CLOSED_STATUSES.includes(workOrder.status)) throw new ServiceSheetError('work_order_not_closed');
    const { sheet } = (await syncLatest(tx, deps.clock, actor, workOrder, true))!;
    if (sheet.signed !== null) throw new ServiceSheetError('already_signed');
    await markUnsignedReason(tx, sheet.id, reason);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'service_sheet.signature_waived',
      targetType: 'service_sheet_version',
      targetId: sheet.id,
      before: { unsignedReason: sheet.unsignedReason },
      after: { versionNo: sheet.versionNo, contentHash: sheet.contentHash, unsignedReason: reason },
    });
    const waived = (await findVersion(tx, sheet.id))!;
    await regenerateBillingDetails(tx, deps.clock, actor.providerId, workOrder, waived);
    return waived;
  });
}

// ---- 讀取：櫃檯、對帳人員、負責人看全部，技師只看被指派的工單 ----

export function listServiceSheets(deps: Deps, providerId: string, viewer: Viewer, workOrderId: string): Promise<SheetRow[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    await readableWorkOrder(tx, viewer, workOrderId);
    return listVersions(tx, workOrderId);
  });
}

async function readableSheet(tx: Tx, viewer: Viewer, id: string): Promise<SheetRow> {
  const sheet = await findVersion(tx, id);
  if (!sheet) throw new ServiceSheetError('service_sheet_not_found');
  await readableWorkOrder(tx, viewer, sheet.workOrderId);
  return sheet;
}

export function getServiceSheet(deps: Deps, providerId: string, viewer: Viewer, id: string): Promise<SheetRow> {
  return withProvider(deps.sql, providerId, (tx) => readableSheet(tx, viewer, id));
}

/** 已簽收的版本回簽收當時凍結的 PDF；未簽收的版本由目前的快照即時印出（標示未簽收）。 */
export function readServiceSheetPdf(
  deps: SheetDeps,
  providerId: string,
  viewer: Viewer,
  id: string,
): Promise<{ bytes: Uint8Array; workOrderNumber: number; versionNo: number }> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const sheet = await readableSheet(tx, viewer, id);
    const bytes = sheet.signed
      ? await readFileBytes(deps, tx, providerId, sheet.signed.pdfFileId)
      : await renderServiceSheetPdf(sheet.snapshot, { versionNo: sheet.versionNo, generatedAt: sheet.createdAt, signed: null });
    return { bytes, workOrderNumber: sheet.snapshot.workOrder.number, versionNo: sheet.versionNo };
  });
}
