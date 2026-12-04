import { lineAmount } from '../quotes/service';
import type { AuthorizationStatus, QuoteLineKind } from '../quotes/kinds';
import type { SnapshotVisit } from './snapshot';

/** 快照裡的報價項目（凍結當下的目前版本）：帶授權狀態與價目表上的保固天數。 */
export interface SnapshotQuoteLine {
  id: string;
  kind: QuoteLineKind;
  name: string;
  unit: string | null;
  quantity: number;
  /** 新台幣整數元。 */
  unitPrice: number;
  amount: number;
  priceListItemId: string | null;
  /** 價目表項目當時的保固天數；沒有價目表項目或無保固為 null。 */
  warrantyDays: number | null;
  authorization: AuthorizationStatus;
}

export interface SnapshotQuote {
  version: number;
  lines: SnapshotQuoteLine[];
}

/**
 * 一筆收費項目：計費明細（#26）的來源。用料、工時、到場費各對應一筆到場紀錄，價格取自報價裡的項目；
 * 報價的「其他」項目本身就是收費項目。sourceId 與 kind 合起來是計費明細「工單＋來源紀錄」唯一鍵的來源紀錄。
 */
export interface SnapshotCharge {
  kind: QuoteLineKind;
  sourceId: string;
  visitId: string | null;
  equipmentId: string | null;
  /** 設備在單據上的顯示名稱（凍結當下）。 */
  equipmentLabel: string | null;
  name: string;
  /** 用料數量、工時小時數、到場費為 1。 */
  quantity: number;
  unit: string | null;
  unitPrice: number;
  amount: number;
  quoteLineId: string;
  warrantyDays: number | null;
  authorization: AuthorizationStatus;
}

const sameName = (a: string, b: string) => a.trim() === b.trim();

/**
 * 把到場紀錄對上報價項目，得到收費項目。對應規則：用料依名稱（去頭尾空白後相同）、工時取報價的第一個工資項目（單價是每小時）、
 * 到場費每次到場一筆、取報價的第一個到場費項目；報價裡找不到對應項目的紀錄沒有價格，不列為收費項目。
 * 沒有任何到場（例如到場前就取消）時沒有收費項目，連「其他」項目也不收。
 */
export function deriveCharges(
  visits: SnapshotVisit[],
  lines: SnapshotQuoteLine[],
  labelOf: (equipmentId: string) => string,
): SnapshotCharge[] {
  if (visits.length === 0) return [];
  const charges: SnapshotCharge[] = [];
  const priced = (line: SnapshotQuoteLine, fields: Pick<SnapshotCharge, 'kind' | 'sourceId' | 'visitId' | 'equipmentId' | 'quantity' | 'unit'>): SnapshotCharge => ({
    name: line.name,
    ...fields,
    equipmentLabel: fields.equipmentId && labelOf(fields.equipmentId),
    unitPrice: line.unitPrice,
    amount: lineAmount(fields.quantity, line.unitPrice),
    quoteLineId: line.id,
    warrantyDays: line.warrantyDays,
    authorization: line.authorization,
  });
  const labor = lines.find((line) => line.kind === 'labor');
  const visitFee = lines.find((line) => line.kind === 'visit_fee');

  for (const visit of visits) {
    for (const part of visit.parts) {
      const line = lines.find((l) => l.kind === 'part' && sameName(l.name, part.name));
      if (line) charges.push(priced(line, { kind: 'part', sourceId: part.id, visitId: visit.id, equipmentId: part.equipmentId, quantity: part.quantity, unit: part.unit }));
    }
    if (labor) {
      for (const entry of visit.labor) {
        const sourceId = [visit.id, entry.equipmentId, entry.accountId].join(':');
        charges.push(priced(labor, { kind: 'labor', sourceId, visitId: visit.id, equipmentId: entry.equipmentId, quantity: entry.hours, unit: labor.unit }));
      }
    }
    if (visitFee) {
      const equipmentIds = [...visit.inspections, ...visit.parts, ...visit.labor].map((entry) => entry.equipmentId).sort();
      charges.push(priced(visitFee, { kind: 'visit_fee', sourceId: visit.id, visitId: visit.id, equipmentId: equipmentIds[0] ?? null, quantity: 1, unit: visitFee.unit }));
    }
  }
  for (const line of lines.filter((l) => l.kind === 'other')) {
    charges.push(priced(line, { kind: 'other', sourceId: line.id, visitId: null, equipmentId: null, quantity: line.quantity, unit: line.unit }));
  }
  return charges;
}
