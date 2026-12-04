import type { Clock } from '../../clock';
import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import type { AuthDeps } from '../auth/service';
import { coverageOn } from '../contracts/service';
import { todayInTaipei } from '../maintenance/due-dates';
import type { SheetRow } from '../service-sheets/service';
import type { WorkOrderRow } from '../work-orders/repository';
import { addDays } from './period';
import { findReworkCase, isWaived, waiverOf } from './rework-repository';
import { deleteUnbilledExcept, detailsOfWorkOrder, hasLockedDetails, upsertDetail, type DetailRow } from './repository';

export type { DetailRow } from './repository';

// 合約三個涵蓋開關對應的收費項目類型；報價的「其他」項目沒有對應開關，一律不涵蓋。
const COVERAGE_SWITCH = { part: 'parts', labor: 'labor', visit_fee: 'visitFee' } as const;

/** 有未授權收費項目：沒被合約涵蓋、也沒被回修判定免收（應收不是 0 的原因），授權狀態又不是「同意」。月結會把這張工單整張排除。 */
export const isUnauthorized = (detail: Pick<DetailRow, 'covered' | 'reworkWaived' | 'authorization'>): boolean =>
  !detail.covered && !detail.reworkWaived && detail.authorization !== 'approved';

/**
 * 工單完工或取消後，從最後簽收的服務單版本重新產生計費明細（規格「計費規則」）。
 * 以「工單＋來源紀錄」為鍵覆蓋：快照裡有的列新增或更新，不在快照內的未列月結列刪除（多刪少補），所以重跑結果一致。
 * 涵蓋依來源紀錄的到場日與當天有效合約的開關判定；沒有簽收版本、到場前就取消（快照沒有收費項目）時不產生任何明細。
 * 已有列月結的明細時整張工單不再改動（確認後的錯誤只能用調整明細修正）。
 * 回修判定（rework_cases）決定哪些列不收費；重新產生時照判定標記，所以完工後修正不會讓標記掉掉。
 * 必須在呼叫端已鎖住工單的交易內呼叫，與完工、取消、簽收同一個交易。
 */
export async function regenerateBillingDetails(
  tx: Tx,
  clock: Clock,
  providerId: string,
  workOrder: WorkOrderRow,
  sheet: SheetRow | null,
): Promise<void> {
  if (await hasLockedDetails(tx, workOrder.id)) return;
  const closedAt = workOrder.completedAt ?? workOrder.cancelledAt;
  if (!sheet || !closedAt) {
    await deleteUnbilledExcept(tx, workOrder.id, []);
    return;
  }
  const { snapshot } = sheet;
  const waiver = waiverOf(await findReworkCase(tx, workOrder.id));
  const visitDates = new Map(snapshot.visits.map((visit) => [visit.id, todayInTaipei(new Date(visit.startedAt))]));
  const now = clock.now();
  const keys: string[] = [];
  for (const charge of snapshot.charges) {
    const serviceDate = charge.visitId === null ? null : (visitDates.get(charge.visitId) ?? null);
    const covers = charge.kind === 'other' ? null : COVERAGE_SWITCH[charge.kind];
    const coverage = covers && charge.equipmentId && serviceDate ? await coverageOn(tx, charge.equipmentId, serviceDate) : null;
    const covered = covers !== null && coverage?.covers[covers] === true;
    const key = `${charge.kind}:${charge.sourceId}`;
    const reworkWaived = isWaived(waiver, key);
    await upsertDetail(tx, {
      providerId,
      workOrderId: workOrder.id,
      workOrderNumber: workOrder.number,
      sourceKind: charge.kind,
      sourceId: charge.sourceId,
      sheetVersionId: sheet.id,
      sheetVersionNo: sheet.versionNo,
      siteId: workOrder.siteId,
      siteName: workOrder.site.name,
      siteAddress: workOrder.site.address,
      customerId: workOrder.customer?.id ?? null,
      billedOn: todayInTaipei(closedAt),
      visitId: charge.visitId,
      equipmentId: charge.equipmentId,
      equipmentLabel: charge.equipmentLabel,
      serviceDate,
      description: charge.name,
      quantity: charge.quantity,
      unit: charge.unit,
      unitPrice: charge.unitPrice,
      standardAmount: charge.amount,
      contractId: covered ? coverage!.contractId : null,
      covered,
      receivable: covered || reworkWaived ? 0 : charge.amount,
      reworkWaived,
      warrantyExpiresOn: serviceDate && charge.warrantyDays !== null ? addDays(serviceDate, charge.warrantyDays) : null,
      quoteLineId: charge.quoteLineId,
      authorization: charge.authorization,
      createdAt: now,
    });
    keys.push(key);
  }
  await deleteUnbilledExcept(tx, workOrder.id, keys);
}

/** 一張工單的計費明細（對帳人員查看，含已列月結的）。 */
export function listWorkOrderDetails(deps: Pick<AuthDeps, 'sql'>, providerId: string, workOrderId: string): Promise<DetailRow[]> {
  return withProvider(deps.sql, providerId, (tx) => detailsOfWorkOrder(tx, workOrderId));
}
