import type { Tx } from '../../db/client';
import { findEquipment } from '../equipment/service';
import { loadVisitViews } from '../visits/content';
import type { PersonSnapshot, WorkOrderRow } from '../work-orders/repository';
import type { AssignmentRole, WorkOrderKind } from '../work-orders/status';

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
 * 計費明細（#26）從已簽收版本的這份內容產生，所以來源紀錄（檢查、用料、工時）都帶著識別資料。
 * 報價與收費項目（#23）加進來時擴充這裡，並把 schemaVersion 加一。
 */
export interface SheetSnapshot {
  schemaVersion: 1;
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
}

const iso = (date: Date) => date.toISOString();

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
  return {
    schemaVersion: 1,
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
    visits: visits.map((v) => ({
      id: v.id,
      startedAt: iso(v.startedAt),
      endedAt: v.endedAt && iso(v.endedAt),
      technicians: v.technicians.map(({ accountId, name, role }) => ({ accountId, name, role })),
      inspections: v.inspections.map(({ id, equipmentId, observation, photoFileIds }) => ({ id, equipmentId, observation, photoFileIds })),
      parts: v.parts.map(({ id, equipmentId, name, quantity, unit }) => ({ id, equipmentId, name, quantity, unit })),
      labor: v.labor.map(({ equipmentId, accountId, hours }) => ({ equipmentId, accountId, hours })),
    })),
  };
}

export const hashSnapshot = (snapshot: SheetSnapshot): string =>
  new Bun.CryptoHasher('sha256').update(JSON.stringify(snapshot)).digest('hex');
