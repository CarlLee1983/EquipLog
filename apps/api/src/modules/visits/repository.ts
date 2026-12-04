import type { Tx } from '../../db/client';
import type { AssignmentRole } from '../work-orders/status';

export interface VisitRow {
  id: string;
  workOrderId: string;
  startedAt: Date;
  endedAt: Date | null;
  createdBy: string;
  createdAt: Date;
}

export interface CrewRow {
  accountId: string;
  role: AssignmentRole;
}

export interface InspectionRow {
  id: string;
  visitId: string;
  equipmentId: string;
  observation: string;
  photoFileIds: string[];
  createdBy: string;
  createdAt: Date;
}

export interface PartRow {
  id: string;
  visitId: string;
  equipmentId: string;
  name: string;
  quantity: number;
  unit: string | null;
  createdBy: string;
  createdAt: Date;
}

export interface LaborRow {
  visitId: string;
  equipmentId: string;
  accountId: string;
  /** 0.5 小時為單位。 */
  hours: number;
}

const toVisit = (row: Record<string, any>): VisitRow => ({
  id: row.id,
  workOrderId: row.work_order_id,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

const toInspection = (row: Record<string, any>, photoFileIds: string[]): InspectionRow => ({
  id: row.id,
  visitId: row.visit_id,
  equipmentId: row.equipment_id,
  observation: row.observation,
  photoFileIds,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

const toPart = (row: Record<string, any>): PartRow => ({
  id: row.id,
  visitId: row.visit_id,
  equipmentId: row.equipment_id,
  name: row.name,
  quantity: row.quantity,
  unit: row.unit,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

const toLabor = (row: Record<string, any>): LaborRow => ({
  visitId: row.visit_id,
  equipmentId: row.equipment_id,
  accountId: row.account_id,
  hours: row.hours,
});

function groupBy<T>(rows: Record<string, any>[], key: (row: Record<string, any>) => string, value: (row: Record<string, any>) => T): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) grouped.set(key(row), [...(grouped.get(key(row)) ?? []), value(row)]);
  return grouped;
}

/** 檢查列配上各自的照片（依拍攝順序）。 */
async function withPhotos(tx: Tx, rows: Record<string, any>[]): Promise<InspectionRow[]> {
  if (rows.length === 0) return [];
  const photos = await tx`
    SELECT inspection_id, file_id FROM visit_inspection_photos
    WHERE inspection_id = ANY(${tx.array(rows.map((row) => row.id), 'UUID')}::uuid[]) ORDER BY position`;
  const byInspection = groupBy(photos, (p) => p.inspection_id, (p) => p.file_id as string);
  return rows.map((row) => toInspection(row, byInspection.get(row.id) ?? []));
}

/** 請求識別碼已用過（同記錄者）時不插入、回 null，呼叫端改讀原本那一列。 */
export async function insertVisit(
  tx: Tx,
  v: { providerId: string; workOrderId: string; startedAt: Date; endedAt: Date | null; clientRequestId: string | null; createdBy: string; createdAt: Date },
): Promise<VisitRow | null> {
  const [row] = await tx`
    INSERT INTO visits (provider_id, work_order_id, started_at, ended_at, client_request_id, created_by, created_at)
    VALUES (${v.providerId}, ${v.workOrderId}, ${v.startedAt}, ${v.endedAt}, ${v.clientRequestId}, ${v.createdBy}, ${v.createdAt})
    ON CONFLICT (provider_id, created_by, client_request_id) DO NOTHING
    RETURNING *`;
  return row ? toVisit(row) : null;
}

export async function findVisitByRequest(tx: Tx, accountId: string, clientRequestId: string): Promise<VisitRow | null> {
  const [row] = await tx`SELECT * FROM visits WHERE created_by = ${accountId} AND client_request_id = ${clientRequestId}`;
  return row ? toVisit(row) : null;
}

export async function insertCrew(tx: Tx, providerId: string, visitId: string, crew: CrewRow[]): Promise<void> {
  for (const member of crew) {
    await tx`INSERT INTO visit_technicians (provider_id, visit_id, account_id, role) VALUES (${providerId}, ${visitId}, ${member.accountId}, ${member.role})`;
  }
}

export async function findVisit(tx: Tx, id: string): Promise<VisitRow | null> {
  const [row] = await tx`SELECT * FROM visits WHERE id = ${id}`;
  return row ? toVisit(row) : null;
}

export async function updatePeriod(tx: Tx, id: string, period: { startedAt: Date; endedAt: Date | null }): Promise<void> {
  await tx`UPDATE visits SET started_at = ${period.startedAt}, ended_at = ${period.endedAt} WHERE id = ${id}`;
}

/** 一張工單的到場，依開始時間（同刻以建立順序）排列。 */
export async function listVisitsOfWorkOrder(tx: Tx, workOrderId: string): Promise<VisitRow[]> {
  const rows = await tx`SELECT * FROM visits WHERE work_order_id = ${workOrderId} ORDER BY started_at, seq`;
  return rows.map(toVisit);
}

/** 新的在前（設備履歷的順序）。 */
export async function visitsByIds(tx: Tx, ids: string[]): Promise<VisitRow[]> {
  if (ids.length === 0) return [];
  const rows = await tx`SELECT * FROM visits WHERE id = ANY(${tx.array(ids, 'UUID')}::uuid[]) ORDER BY started_at DESC, seq DESC`;
  return rows.map(toVisit);
}

export async function crewOf(tx: Tx, visitIds: string[]): Promise<Map<string, CrewRow[]>> {
  if (visitIds.length === 0) return new Map();
  const rows = await tx`
    SELECT visit_id, account_id, role FROM visit_technicians
    WHERE visit_id = ANY(${tx.array(visitIds, 'UUID')}::uuid[])
    ORDER BY role = 'lead' DESC, account_id`;
  return groupBy(rows, (r) => r.visit_id, (r) => ({ accountId: r.account_id as string, role: r.role as AssignmentRole }));
}

export async function insertInspection(
  tx: Tx,
  i: {
    providerId: string;
    visitId: string;
    equipmentId: string;
    observation: string;
    photoFileIds: string[];
    clientRequestId: string | null;
    createdBy: string;
    createdAt: Date;
  },
): Promise<InspectionRow | null> {
  const [row] = await tx`
    INSERT INTO visit_inspections (provider_id, visit_id, equipment_id, observation, client_request_id, created_by, created_at)
    VALUES (${i.providerId}, ${i.visitId}, ${i.equipmentId}, ${i.observation}, ${i.clientRequestId}, ${i.createdBy}, ${i.createdAt})
    ON CONFLICT (provider_id, created_by, client_request_id) DO NOTHING
    RETURNING id`;
  if (!row) return null;
  for (const [position, fileId] of i.photoFileIds.entries()) {
    await tx`INSERT INTO visit_inspection_photos (provider_id, inspection_id, file_id, position) VALUES (${i.providerId}, ${row.id}, ${fileId}, ${position})`;
  }
  const rows = await tx`SELECT * FROM visit_inspections WHERE id = ${row.id}`;
  return (await withPhotos(tx, rows))[0]!;
}

export async function insertPart(
  tx: Tx,
  p: {
    providerId: string;
    visitId: string;
    equipmentId: string;
    name: string;
    quantity: number;
    unit: string | null;
    clientRequestId: string | null;
    createdBy: string;
    createdAt: Date;
  },
): Promise<PartRow | null> {
  const [row] = await tx`
    INSERT INTO visit_parts (provider_id, visit_id, equipment_id, name, quantity, unit, client_request_id, created_by, created_at)
    VALUES (${p.providerId}, ${p.visitId}, ${p.equipmentId}, ${p.name}, ${p.quantity}, ${p.unit}, ${p.clientRequestId}, ${p.createdBy}, ${p.createdAt})
    ON CONFLICT (provider_id, created_by, client_request_id) DO NOTHING
    RETURNING *, quantity::float8 AS quantity`;
  return row ? toPart(row) : null;
}

export async function findPart(tx: Tx, visitId: string, partId: string): Promise<PartRow | null> {
  const [row] = await tx`SELECT *, quantity::float8 AS quantity FROM visit_parts WHERE id = ${partId} AND visit_id = ${visitId}`;
  return row ? toPart(row) : null;
}

export async function updatePartQuantity(tx: Tx, partId: string, quantity: number): Promise<PartRow> {
  const [row] = await tx`UPDATE visit_parts SET quantity = ${quantity} WHERE id = ${partId} RETURNING *, quantity::float8 AS quantity`;
  return toPart(row);
}

export async function findInspection(tx: Tx, visitId: string, inspectionId: string): Promise<InspectionRow | null> {
  const rows = await tx`SELECT * FROM visit_inspections WHERE id = ${inspectionId} AND visit_id = ${visitId}`;
  return (await withPhotos(tx, rows))[0] ?? null;
}

/** 更正檢查：觀察內容覆寫；photoFileIds 給了就整組取代（依給的順序），null 保留原照片。 */
export async function updateInspection(
  tx: Tx,
  providerId: string,
  id: string,
  fields: { observation: string; photoFileIds: string[] | null },
): Promise<InspectionRow> {
  const rows = await tx`UPDATE visit_inspections SET observation = ${fields.observation} WHERE id = ${id} RETURNING *`;
  if (fields.photoFileIds !== null) {
    await tx`DELETE FROM visit_inspection_photos WHERE inspection_id = ${id}`;
    for (const [position, fileId] of fields.photoFileIds.entries()) {
      await tx`INSERT INTO visit_inspection_photos (provider_id, inspection_id, file_id, position) VALUES (${providerId}, ${id}, ${fileId}, ${position})`;
    }
  }
  return (await withPhotos(tx, rows))[0]!;
}

export async function findInspectionByRequest(tx: Tx, accountId: string, clientRequestId: string): Promise<InspectionRow | null> {
  const rows = await tx`SELECT * FROM visit_inspections WHERE created_by = ${accountId} AND client_request_id = ${clientRequestId}`;
  return (await withPhotos(tx, rows))[0] ?? null;
}

export async function findPartByRequest(tx: Tx, accountId: string, clientRequestId: string): Promise<PartRow | null> {
  const [row] = await tx`
    SELECT *, quantity::float8 AS quantity FROM visit_parts WHERE created_by = ${accountId} AND client_request_id = ${clientRequestId}`;
  return row ? toPart(row) : null;
}

export async function findLabor(tx: Tx, visitId: string, equipmentId: string, accountId: string): Promise<LaborRow | null> {
  const [row] = await tx`
    SELECT *, hours::float8 AS hours FROM visit_labor WHERE visit_id = ${visitId} AND equipment_id = ${equipmentId} AND account_id = ${accountId}`;
  return row ? toLabor(row) : null;
}

export async function updateLaborHours(tx: Tx, visitId: string, equipmentId: string, accountId: string, hours: number): Promise<LaborRow> {
  const [row] = await tx`
    UPDATE visit_labor SET hours = ${hours} WHERE visit_id = ${visitId} AND equipment_id = ${equipmentId} AND account_id = ${accountId}
    RETURNING *, hours::float8 AS hours`;
  return toLabor(row);
}

/** 同一位技師對同一台設備重記就覆寫工時。 */
export async function upsertLabor(
  tx: Tx,
  l: { providerId: string; visitId: string; equipmentId: string; accountId: string; hours: number; createdBy: string; createdAt: Date },
): Promise<LaborRow> {
  const [row] = await tx`
    INSERT INTO visit_labor (provider_id, visit_id, equipment_id, account_id, hours, created_by, created_at)
    VALUES (${l.providerId}, ${l.visitId}, ${l.equipmentId}, ${l.accountId}, ${l.hours}, ${l.createdBy}, ${l.createdAt})
    ON CONFLICT (visit_id, equipment_id, account_id) DO UPDATE SET hours = EXCLUDED.hours
    RETURNING *, hours::float8 AS hours`;
  return toLabor(row);
}

// ---- 讀取：依到場、或依設備（設備履歷與跨工單用料） ----

export async function inspectionsOfVisits(tx: Tx, visitIds: string[]): Promise<InspectionRow[]> {
  if (visitIds.length === 0) return [];
  const rows = await tx`
    SELECT * FROM visit_inspections WHERE visit_id = ANY(${tx.array(visitIds, 'UUID')}::uuid[]) ORDER BY seq`;
  return withPhotos(tx, rows);
}

export async function inspectionsOfEquipment(tx: Tx, equipmentId: string): Promise<InspectionRow[]> {
  return withPhotos(tx, await tx`SELECT * FROM visit_inspections WHERE equipment_id = ${equipmentId} ORDER BY seq`);
}

export async function partsOfVisits(tx: Tx, visitIds: string[]): Promise<PartRow[]> {
  if (visitIds.length === 0) return [];
  const rows = await tx`
    SELECT *, quantity::float8 AS quantity FROM visit_parts
    WHERE visit_id = ANY(${tx.array(visitIds, 'UUID')}::uuid[]) ORDER BY seq`;
  return rows.map(toPart);
}

export async function partsOfEquipment(tx: Tx, equipmentId: string): Promise<PartRow[]> {
  const rows = await tx`SELECT *, quantity::float8 AS quantity FROM visit_parts WHERE equipment_id = ${equipmentId} ORDER BY seq`;
  return rows.map(toPart);
}

export async function laborOfVisits(tx: Tx, visitIds: string[]): Promise<LaborRow[]> {
  if (visitIds.length === 0) return [];
  const rows = await tx`
    SELECT *, hours::float8 AS hours FROM visit_labor
    WHERE visit_id = ANY(${tx.array(visitIds, 'UUID')}::uuid[]) ORDER BY created_at, account_id, equipment_id`;
  return rows.map(toLabor);
}

export async function laborOfEquipment(tx: Tx, equipmentId: string): Promise<LaborRow[]> {
  const rows = await tx`SELECT *, hours::float8 AS hours FROM visit_labor WHERE equipment_id = ${equipmentId} ORDER BY created_at, account_id`;
  return rows.map(toLabor);
}

export interface ReassignedVisitRecords {
  inspections: number;
  parts: number;
  labor: number;
}

/**
 * 設備合併：檢查、用料、工時改指向保留的設備。工時的主鍵含設備，同一次到場、同一位技師兩台都記過時把工時相加
 * （相加超過單列上限會違反資料表 CHECK，由呼叫端轉成錯誤）。
 */
export async function reassignEquipment(tx: Tx, fromId: string, toId: string): Promise<ReassignedVisitRecords> {
  const inspections = await tx`UPDATE visit_inspections SET equipment_id = ${toId} WHERE equipment_id = ${fromId} RETURNING id`;
  const parts = await tx`UPDATE visit_parts SET equipment_id = ${toId} WHERE equipment_id = ${fromId} RETURNING id`;
  await tx`
    INSERT INTO visit_labor (provider_id, visit_id, equipment_id, account_id, hours, created_by, created_at)
    SELECT provider_id, visit_id, ${toId}, account_id, hours, created_by, created_at FROM visit_labor WHERE equipment_id = ${fromId}
    ON CONFLICT (visit_id, equipment_id, account_id) DO UPDATE SET hours = visit_labor.hours + EXCLUDED.hours`;
  const labor = await tx`DELETE FROM visit_labor WHERE equipment_id = ${fromId} RETURNING visit_id`;
  return { inspections: inspections.length, parts: parts.length, labor: labor.length };
}
