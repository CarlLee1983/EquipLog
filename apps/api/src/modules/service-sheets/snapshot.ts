import type { Tx } from '../../db/client';
import { findEquipment } from '../equipment/service';
import { findPriceItem, listPriceItems } from '../price-list/service';
import { currentQuoteIn } from '../quotes/service';
import { loadVisitViews } from '../visits/content';
import type { PersonSnapshot, WorkOrderRow } from '../work-orders/repository';
import type { AssignmentRole, WorkOrderKind } from '../work-orders/status';
import { deriveCharges, type SnapshotCharge, type SnapshotQuote, type SnapshotQuoteLine } from './charges';

export type { SnapshotCharge, SnapshotQuote, SnapshotQuoteLine } from './charges';

export interface SnapshotEquipment {
  id: string;
  brand: string | null;
  model: string | null;
  serialNumber: string | null;
  aliases: string[];
  location: string | null;
}

export interface SnapshotVisit {
  id: string;
  startedAt: string;
  endedAt: string | null;
  technicians: { accountId: string; name: string; role: AssignmentRole }[];
  inspections: { id: string; equipmentId: string; observation: string; photoFileIds: string[] }[];
  parts: { id: string; equipmentId: string; name: string; quantity: number; unit: string | null }[];
  labor: { equipmentId: string; accountId: string; hours: number }[];
}

/**
 * 服務單凍結的內容（GLOSSARY「服務單」）：工單當時的據點與客戶快照、報修內容、所有到場及其檢查、用料、工時。
 * 計費明細（#26）從已簽收版本的這份內容產生，所以來源紀錄（檢查、用料、工時）都帶著識別資料，
 * 並帶上凍結當下的報價（目前版本與各項目的授權狀態）與由它算出的收費項目（charges）。
 * 再擴充內容時把 schemaVersion 加一。
 */
export interface SheetSnapshot {
  schemaVersion: 3;
  workOrder: {
    number: number;
    kind: WorkOrderKind;
    site: WorkOrderRow['site'];
    customer: WorkOrderRow['customer'];
    reportedText: string;
    reporter: PersonSnapshot | null;
    siteContact: PersonSnapshot | null;
    calledAt: string;
  };
  equipment: SnapshotEquipment[];
  visits: SnapshotVisit[];
  quote: SnapshotQuote | null;
  charges: SnapshotCharge[];
}

const iso = (date: Date) => date.toISOString();

/** 設備在單據上的顯示名稱：別名、品牌、型號、店內位置；都沒有時用識別碼前 8 碼。 */
export const equipmentLabel = (equipment: SnapshotEquipment | undefined, id: string) =>
  [equipment?.aliases[0], equipment?.brand, equipment?.model, equipment?.location].filter(Boolean).join(' ') || id.slice(0, 8);

async function snapshotQuote(tx: Tx, workOrderId: string): Promise<SnapshotQuote | null> {
  const quote = await currentQuoteIn(tx, workOrderId);
  if (!quote) return null;
  const lines: SnapshotQuoteLine[] = [];
  for (const line of quote.lines) {
    const item = line.priceListItemId === null ? null : await findPriceItem(tx, line.priceListItemId);
    lines.push({
      id: line.id,
      kind: line.kind,
      name: line.name,
      unit: line.unit,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      amount: line.amount,
      priceListItemId: line.priceListItemId,
      warrantyDays: item?.warrantyDays ?? null,
      authorization: line.authorization,
    });
  }
  return { version: quote.version, lines };
}

/** 讀目前的工單內容組成快照；欄位順序固定，同樣的內容一定得到同樣的雜湊。 */
export async function buildSnapshot(tx: Tx, workOrder: WorkOrderRow): Promise<SheetSnapshot> {
  const visits = await loadVisitViews(tx, workOrder.id);
  const equipmentIds = [
    ...new Set(visits.flatMap((v) => [...v.inspections, ...v.parts, ...v.labor].map((entry) => entry.equipmentId))),
  ];
  const equipment: SnapshotEquipment[] = [];
  for (const id of equipmentIds) {
    const row = await findEquipment(tx, id);
    if (row) {
      equipment.push({ id, brand: row.brand, model: row.model, serialNumber: row.serialNumber, aliases: row.aliases, location: row.location });
    }
  }
  const quote = await snapshotQuote(tx, workOrder.id);
  const visitSnapshots = visits.map(
    (v): SnapshotVisit => ({
      id: v.id,
      startedAt: iso(v.startedAt),
      endedAt: v.endedAt && iso(v.endedAt),
      technicians: v.technicians.map(({ accountId, name, role }) => ({ accountId, name, role })),
      inspections: v.inspections.map(({ id, equipmentId, observation, photoFileIds }) => ({ id, equipmentId, observation, photoFileIds })),
      parts: v.parts.map(({ id, equipmentId, name, quantity, unit }) => ({ id, equipmentId, name, quantity, unit })),
      labor: v.labor.map(({ equipmentId, accountId, hours }) => ({ equipmentId, accountId, hours })),
    }),
  );
  return {
    schemaVersion: 3,
    workOrder: {
      number: workOrder.number,
      kind: workOrder.kind,
      site: workOrder.site,
      customer: workOrder.customer,
      reportedText: workOrder.reportedText,
      reporter: workOrder.reporter,
      siteContact: workOrder.siteContact,
      calledAt: iso(workOrder.calledAt),
    },
    equipment,
    visits: visitSnapshots,
    quote,
    charges: deriveCharges(visitSnapshots, quote?.lines ?? [], await listPriceItems(tx), (id) =>
      equipmentLabel(
        equipment.find((e) => e.id === id),
        id,
      ),
    ),
  };
}

export const hashSnapshot = (snapshot: SheetSnapshot): string =>
  new Bun.CryptoHasher('sha256').update(JSON.stringify(snapshot)).digest('hex');
