import { lineAmount } from '../quotes/service';
import type { PriceItemKind } from '../price-list/kinds';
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
  /** 報價沒有對應項目、以價目表標準價計價的收費項目沒有報價項目。 */
  quoteLineId: string | null;
  warrantyDays: number | null;
  authorization: AuthorizationStatus;
}

/** 價目表的標準價（報價沒有對應項目時的計價依據）。 */
export interface PriceReference {
  id: string;
  kind: PriceItemKind;
  name: string;
  unit: string | null;
  /** 新台幣整數元。 */
  unitPrice: number;
  warrantyDays: number | null;
}

const sameName = (a: string, b: string) => a.trim() === b.trim();
const round2 = (value: number) => Math.round(value * 100) / 100;

type ChargeFields = Pick<SnapshotCharge, 'kind' | 'sourceId' | 'visitId' | 'equipmentId' | 'quantity' | 'unit'>;

/**
 * 把到場紀錄對上報價項目，得到收費項目。對應規則：用料依名稱（去頭尾空白後相同）、工時取報價的第一個工資項目（單價是每小時）、
 * 到場費每次到場一筆、取報價的第一個到場費項目。
 * 報價沒有對應項目的紀錄（先做先記）仍要收費項目：以價目表的標準價計價（用料依名稱、工資與到場費取價目表的第一個同類項目），
 * 授權狀態固定為「未授權」，月結會把整張工單排除並列入待處理清單（規格故事 35、62）。價目表也查不到的用料與工資單價記 0，
 * 讓待處理清單看得到、由櫃檯補報價；到場費若報價與價目表都沒有，表示維保商沒訂到場費，不產生收費項目。
 * 實際用量（同一報價項目對到的所有紀錄加總；到場費為到場次數）超過報價的數量時，那個報價項目對到的整列都視為未授權：
 * 授權的是報價上的數量，超出的部分沒有人同意過；已被「不同意」的維持不同意。
 * 沒有任何到場（例如到場前就取消）時沒有收費項目，連「其他」項目也不收。
 */
export function deriveCharges(
  visits: SnapshotVisit[],
  lines: SnapshotQuoteLine[],
  priceList: PriceReference[],
  labelOf: (equipmentId: string) => string,
): SnapshotCharge[] {
  if (visits.length === 0) return [];
  const charges: SnapshotCharge[] = [];
  const quoted = (line: SnapshotQuoteLine, fields: ChargeFields): SnapshotCharge => ({
    name: line.name,
    ...fields,
    equipmentLabel: fields.equipmentId && labelOf(fields.equipmentId),
    unitPrice: line.unitPrice,
    amount: lineAmount(fields.quantity, line.unitPrice),
    quoteLineId: line.id,
    warrantyDays: line.warrantyDays,
    authorization: line.authorization,
  });
  const unquoted = (name: string, unit: string | null, reference: PriceReference | undefined, fields: ChargeFields): SnapshotCharge => {
    const unitPrice = reference?.unitPrice ?? 0;
    return {
      name: reference?.name ?? name,
      ...fields,
      unit: reference?.unit ?? unit,
      equipmentLabel: fields.equipmentId && labelOf(fields.equipmentId),
      unitPrice,
      amount: lineAmount(fields.quantity, unitPrice),
      quoteLineId: null,
      warrantyDays: reference?.warrantyDays ?? null,
      authorization: 'unauthorized',
    };
  };
  const labor = lines.find((line) => line.kind === 'labor');
  const visitFee = lines.find((line) => line.kind === 'visit_fee');
  const standard = (kind: PriceItemKind) => priceList.find((item) => item.kind === kind);

  for (const visit of visits) {
    for (const part of visit.parts) {
      const fields: ChargeFields = { kind: 'part', sourceId: part.id, visitId: visit.id, equipmentId: part.equipmentId, quantity: part.quantity, unit: part.unit };
      const line = lines.find((l) => l.kind === 'part' && sameName(l.name, part.name));
      charges.push(
        line
          ? quoted(line, fields)
          : unquoted(part.name, part.unit, priceList.find((item) => item.kind === 'part' && sameName(item.name, part.name)), fields),
      );
    }
    for (const entry of visit.labor) {
      const fields: ChargeFields = {
        kind: 'labor',
        sourceId: [visit.id, entry.equipmentId, entry.accountId].join(':'),
        visitId: visit.id,
        equipmentId: entry.equipmentId,
        quantity: entry.hours,
        unit: labor?.unit ?? '小時',
      };
      charges.push(labor ? quoted(labor, fields) : unquoted('工資', '小時', standard('labor'), fields));
    }
    const equipmentIds = [...visit.inspections, ...visit.parts, ...visit.labor].map((entry) => entry.equipmentId).sort();
    const feeFields: ChargeFields = { kind: 'visit_fee', sourceId: visit.id, visitId: visit.id, equipmentId: equipmentIds[0] ?? null, quantity: 1, unit: visitFee?.unit ?? null };
    if (visitFee) charges.push(quoted(visitFee, feeFields));
    else if (standard('visit_fee')) charges.push(unquoted('到場費', null, standard('visit_fee'), feeFields));
  }
  for (const line of lines.filter((l) => l.kind === 'other')) {
    charges.push(quoted(line, { kind: 'other', sourceId: line.id, visitId: null, equipmentId: null, quantity: line.quantity, unit: line.unit }));
  }
  return markOverQuoted(charges, lines);
}

/** 同一報價項目對到的實際用量加總超過報價數量時，那些列整列改為未授權（「不同意」維持不同意）。 */
function markOverQuoted(charges: SnapshotCharge[], lines: SnapshotQuoteLine[]): SnapshotCharge[] {
  const used = new Map<string, number>();
  for (const charge of charges) {
    if (charge.quoteLineId !== null && charge.kind !== 'other') used.set(charge.quoteLineId, round2((used.get(charge.quoteLineId) ?? 0) + charge.quantity));
  }
  const overQuoted = new Set(lines.filter((line) => (used.get(line.id) ?? 0) > line.quantity).map((line) => line.id));
  return charges.map((charge) =>
    charge.quoteLineId !== null && overQuoted.has(charge.quoteLineId) && charge.authorization === 'approved' ? { ...charge, authorization: 'unauthorized' } : charge,
  );
}
