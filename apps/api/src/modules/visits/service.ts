import { withProvider } from '../../db/tenant';
import type { Tx } from '../../db/client';
import { listProviderAccounts } from '../accounts/service';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { findEquipment } from '../equipment/service';
import { findFile } from '../files/service';
import {
  WorkOrderError,
  assignedAccountIds,
  findWorkOrderSummaries,
  lockCorrectableWorkOrder,
  lockWorkOrderForVisit,
  mayReadSite,
  readableWorkOrder,
  type Viewer,
  type WorkOrderSummary,
} from '../work-orders/service';
import { refreshAfterEdit } from '../service-sheets/service';
import { resumeOnVisit } from '../work-orders/lifecycle';
import { technicianViews, toViews, type VisitTechnician, type VisitView } from './content';
import {
  crewOf,
  findInspection,
  findInspectionByRequest,
  findLabor,
  findPart,
  findPartByRequest,
  findVisit,
  findVisitByRequest,
  insertCrew,
  insertInspection,
  insertPart,
  insertVisit,
  inspectionsOfEquipment,
  laborOfEquipment,
  listVisitsOfWorkOrder,
  partsOfEquipment,
  updateInspection,
  updateLaborHours,
  updatePartQuantity,
  updatePeriod,
  upsertLabor,
  visitsByIds,
  type CrewRow,
  type InspectionRow,
  type LaborRow,
  type PartRow,
  type VisitRow,
} from './repository';

export type VisitErrorCode =
  | 'visit_not_found'
  | 'equipment_not_found'
  | 'equipment_not_at_site'
  | 'photo_not_found'
  | 'part_not_found'
  | 'inspection_not_found'
  | 'labor_not_found'
  | 'invalid_period'
  | 'invalid_crew'
  | 'labor_not_in_crew'
  | 'request_reused';

export class VisitError extends Error {
  constructor(readonly code: VisitErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

export { reassignEquipment as reassignVisitEquipment } from './repository';
export type { InspectionRow, LaborRow, PartRow, VisitRow } from './repository';

const unique = <T>(values: T[]): T[] => [...new Set(values)];

/** 新增類寫入的結果；created 為 false 表示這個請求識別碼先前已寫入過，回的是原紀錄。 */
export interface Written<T> {
  record: T;
  created: boolean;
}

/** 請求識別碼只能對應同一個目標；拿去對別的工單或到場就是用錯，不回別人的紀錄。 */
function replayOf<T>(existing: T | null, sameTarget: (row: T) => boolean): Written<T> | null {
  if (!existing) return null;
  if (!sameTarget(existing)) throw new VisitError('request_reused');
  return { record: existing, created: false };
}

async function accountNames(deps: Deps, providerId: string): Promise<Map<string, string>> {
  return new Map((await listProviderAccounts(deps, providerId)).map((account) => [account.id, account.name]));
}

async function viewOf(tx: Tx, id: string, names: Map<string, string>): Promise<VisitView> {
  return (await toViews(tx, [(await loadVisit(tx, id))], names))[0]!;
}

async function loadVisit(tx: Tx, id: string): Promise<VisitRow> {
  const visit = await findVisit(tx, id);
  if (!visit) throw new VisitError('visit_not_found');
  return visit;
}

/** 每台設備都要存在於工單的據點（設備日後搬走不影響已記的紀錄，所以只在寫入時檢查）。 */
async function assertEquipmentAtSite(tx: Tx, siteId: string, equipmentId: string): Promise<void> {
  const equipment = await findEquipment(tx, equipmentId);
  if (!equipment || equipment.siteId !== siteId) throw new VisitError('equipment_not_at_site');
}

// ---- 寫入（只有被指派到該工單的技師；鎖工單與重新派工互斥） ----

export interface CreateVisitInput {
  startedAt: Date;
  endedAt: Date | null;
  /** 省略即記錄者本人。 */
  leadTechnicianId: string | null;
  assistantTechnicianIds: string[];
  /** 離線重送的冪等鍵：同記錄者、同識別碼只會有一筆，重送回原結果（即使工單之後已結案）。 */
  clientRequestId: string | null;
}

/** 主責與協助都必須是這張工單被指派的技師；記錄者本人須被指派（不然 not_assigned）。 */
export async function createVisit(deps: Deps, actor: Actor, workOrderId: string, input: CreateVisitInput): Promise<Written<VisitView>> {
  if (input.endedAt !== null && input.endedAt < input.startedAt) throw new VisitError('invalid_period');
  const lead = input.leadTechnicianId ?? actor.accountId;
  const assistants = unique(input.assistantTechnicianIds).filter((id) => id !== lead);
  const names = await accountNames(deps, actor.providerId);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const earlier = async (): Promise<Written<VisitView> | null> => {
      if (input.clientRequestId === null) return null;
      const hit = replayOf(await findVisitByRequest(tx, actor.accountId, input.clientRequestId), (row) => row.workOrderId === workOrderId);
      return hit && { record: await viewOf(tx, hit.record.id, names), created: false };
    };
    const replayed = await earlier();
    if (replayed) return replayed;
    const workOrder = await lockWorkOrderForVisit(tx, actor.accountId, workOrderId);
    await resumeOnVisit(tx, deps.clock, actor, workOrder);
    const assigned = new Set(await assignedAccountIds(tx, workOrderId));
    if (![lead, ...assistants].every((id) => assigned.has(id))) throw new VisitError('invalid_crew');
    const visit = await insertVisit(tx, {
      providerId: actor.providerId,
      workOrderId,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      clientRequestId: input.clientRequestId,
      createdBy: actor.accountId,
      createdAt: deps.clock.now(),
    });
    // 同一識別碼的另一個請求搶先寫入並提交：回它的結果。
    if (!visit) return (await earlier())!;
    await insertCrew(tx, actor.providerId, visit.id, [
      { accountId: lead, role: 'lead' },
      ...assistants.map((accountId): CrewRow => ({ accountId, role: 'assistant' })),
    ]);
    await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    return { record: await viewOf(tx, visit.id, names), created: true };
  });
}

/** 補填結束時間或更正時段；沒有實際變更就不寫入。 */
export async function changePeriod(
  deps: Deps,
  actor: Actor,
  visitId: string,
  patch: { startedAt?: Date; endedAt?: Date | null },
): Promise<VisitView> {
  const names = await accountNames(deps, actor.providerId);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const workOrder = await lockWorkOrderForVisit(tx, actor.accountId, visit.workOrderId);
    const next = { startedAt: patch.startedAt ?? visit.startedAt, endedAt: patch.endedAt === undefined ? visit.endedAt : patch.endedAt };
    if (next.endedAt !== null && next.endedAt < next.startedAt) throw new VisitError('invalid_period');
    if (next.startedAt.getTime() !== visit.startedAt.getTime() || next.endedAt?.getTime() !== visit.endedAt?.getTime()) {
      await updatePeriod(tx, visitId, next);
      await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    }
    return viewOf(tx, visitId, names);
  });
}

export interface InspectionInput {
  equipmentId: string;
  observation: string;
  photoFileIds: string[];
  clientRequestId: string | null;
}

export function addInspection(deps: Deps, actor: Actor, visitId: string, input: InspectionInput): Promise<Written<InspectionRow>> {
  const photoFileIds = unique(input.photoFileIds);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const earlier = async () =>
      input.clientRequestId === null
        ? null
        : replayOf(await findInspectionByRequest(tx, actor.accountId, input.clientRequestId), (row) => row.visitId === visitId);
    const replayed = await earlier();
    if (replayed) return replayed;
    const workOrder = await lockWorkOrderForVisit(tx, actor.accountId, visit.workOrderId);
    await assertEquipmentAtSite(tx, workOrder.siteId, input.equipmentId);
    for (const fileId of photoFileIds) {
      if (!(await findFile(tx, fileId))) throw new VisitError('photo_not_found');
    }
    const inspection = await insertInspection(tx, {
      providerId: actor.providerId,
      visitId,
      equipmentId: input.equipmentId,
      observation: input.observation,
      photoFileIds,
      clientRequestId: input.clientRequestId,
      createdBy: actor.accountId,
      createdAt: deps.clock.now(),
    });
    if (!inspection) return (await earlier())!;
    await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    return { record: inspection, created: true };
  });
}

export interface PartInput {
  equipmentId: string;
  name: string;
  quantity: number;
  unit: string | null;
  clientRequestId: string | null;
}

export function addPart(deps: Deps, actor: Actor, visitId: string, input: PartInput): Promise<Written<PartRow>> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const earlier = async () =>
      input.clientRequestId === null
        ? null
        : replayOf(await findPartByRequest(tx, actor.accountId, input.clientRequestId), (row) => row.visitId === visitId);
    const replayed = await earlier();
    if (replayed) return replayed;
    const workOrder = await lockWorkOrderForVisit(tx, actor.accountId, visit.workOrderId);
    await assertEquipmentAtSite(tx, workOrder.siteId, input.equipmentId);
    const part = await insertPart(tx, { providerId: actor.providerId, visitId, ...input, createdBy: actor.accountId, createdAt: deps.clock.now() });
    if (!part) return (await earlier())!;
    await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    return { record: part, created: true };
  });
}

/**
 * 櫃檯（含負責人）更正用料數量，工單完工或取消後、月結單確認前也可以（規格權限表「簽收後修改」）：
 * 更正後最新服務單版本跟著變（已簽收就開下一版未簽收的版本），重新簽收或記未簽收理由後計費明細以同一唯一鍵覆蓋。
 * 月結單確認後（明細已列月結）回 billing_locked，只能改用調整明細。數量沒變就不寫入也不留紀錄。
 */
export function correctPartQuantity(deps: Deps, actor: Actor, visitId: string, partId: string, quantity: number): Promise<PartRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const workOrder = await lockCorrectableWorkOrder(tx, visit.workOrderId);
    const part = await findPart(tx, visitId, partId);
    if (!part) throw new VisitError('part_not_found');
    if (part.quantity === quantity) return part;
    const updated = await updatePartQuantity(tx, partId, quantity);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'visit_part.corrected',
      targetType: 'visit_part',
      targetId: partId,
      before: { workOrderId: workOrder.id, name: part.name, quantity: part.quantity },
      after: { workOrderId: workOrder.id, name: part.name, quantity },
    });
    await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    return updated;
  });
}

/**
 * 櫃檯（含負責人）更正檢查內容，規則同 correctPartQuantity：完工或取消後、月結單確認前可以，之後回 billing_locked。
 * photoFileIds 給了就整組取代，不給保留原照片；內容與原來相同不寫入也不留紀錄。
 */
export function correctInspection(
  deps: Deps,
  actor: Actor,
  visitId: string,
  inspectionId: string,
  fields: { observation: string; photoFileIds: string[] | null },
): Promise<InspectionRow> {
  const photoFileIds = fields.photoFileIds && unique(fields.photoFileIds);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const workOrder = await lockCorrectableWorkOrder(tx, visit.workOrderId);
    const inspection = await findInspection(tx, visitId, inspectionId);
    if (!inspection) throw new VisitError('inspection_not_found');
    for (const fileId of photoFileIds ?? []) {
      if (!(await findFile(tx, fileId))) throw new VisitError('photo_not_found');
    }
    const after = { observation: fields.observation, photoFileIds: photoFileIds ?? inspection.photoFileIds };
    const before = { observation: inspection.observation, photoFileIds: inspection.photoFileIds };
    if (JSON.stringify(before) === JSON.stringify(after)) return inspection;
    const updated = await updateInspection(tx, actor.providerId, inspectionId, { observation: fields.observation, photoFileIds });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'visit_inspection.corrected',
      targetType: 'visit_inspection',
      targetId: inspectionId,
      before: { workOrderId: workOrder.id, equipmentId: inspection.equipmentId, ...before },
      after: { workOrderId: workOrder.id, equipmentId: inspection.equipmentId, ...after },
    });
    await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    return updated;
  });
}

export interface LaborInput {
  equipmentId: string;
  /** 工時算在哪位技師身上，須是這次到場的主責或協助。 */
  accountId: string;
  /** 0.5 小時為單位。 */
  hours: number;
}

/** 同一位技師對同一台設備重記即覆寫。 */
export function recordLabor(deps: Deps, actor: Actor, visitId: string, input: LaborInput): Promise<LaborRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const workOrder = await lockWorkOrderForVisit(tx, actor.accountId, visit.workOrderId);
    await assertEquipmentAtSite(tx, workOrder.siteId, input.equipmentId);
    const crew = (await crewOf(tx, [visitId])).get(visitId) ?? [];
    if (!crew.some((member) => member.accountId === input.accountId)) throw new VisitError('labor_not_in_crew');
    const labor = await upsertLabor(tx, { providerId: actor.providerId, visitId, ...input, createdBy: actor.accountId, createdAt: deps.clock.now() });
    await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    return labor;
  });
}

/**
 * 櫃檯（含負責人）更正某位技師在某台設備上已記的工時，規則同 correctPartQuantity（完工後、月結確認前）。
 * 沒有記過的工時不能憑空新增（回 labor_not_found）；工時沒變就不寫入也不留紀錄。
 * 操作紀錄以到場為目標（工時的主鍵是到場＋設備＋人員，不是單一 id），前後值帶設備與人員。
 */
export function correctLabor(deps: Deps, actor: Actor, visitId: string, input: LaborInput): Promise<LaborRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const workOrder = await lockCorrectableWorkOrder(tx, visit.workOrderId);
    const labor = await findLabor(tx, visitId, input.equipmentId, input.accountId);
    if (!labor) throw new VisitError('labor_not_found');
    if (labor.hours === input.hours) return labor;
    const updated = await updateLaborHours(tx, visitId, input.equipmentId, input.accountId, input.hours);
    const identity = { workOrderId: workOrder.id, equipmentId: input.equipmentId, accountId: input.accountId };
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'visit_labor.corrected',
      targetType: 'visit_labor',
      targetId: visitId,
      before: { ...identity, hours: labor.hours },
      after: { ...identity, hours: input.hours },
    });
    await refreshAfterEdit(tx, deps.clock, actor, workOrder);
    return updated;
  });
}

// ---- 讀取 ----

export async function getVisit(deps: Deps, providerId: string, viewer: Viewer, id: string): Promise<VisitView> {
  const names = await accountNames(deps, providerId);
  return withProvider(deps.sql, providerId, async (tx) => {
    const visit = await loadVisit(tx, id);
    await readableWorkOrder(tx, viewer, visit.workOrderId);
    return viewOf(tx, id, names);
  });
}

export async function listVisits(deps: Deps, providerId: string, viewer: Viewer, workOrderId: string): Promise<VisitView[]> {
  const names = await accountNames(deps, providerId);
  return withProvider(deps.sql, providerId, async (tx) => {
    await readableWorkOrder(tx, viewer, workOrderId);
    return toViews(tx, await listVisitsOfWorkOrder(tx, workOrderId), names);
  });
}

/** 讀設備履歷與用料的共同關卡：設備存在，且讀的人看得到它的據點。 */
async function assertReadableEquipment(tx: Tx, viewer: Viewer, equipmentId: string): Promise<void> {
  const equipment = await findEquipment(tx, equipmentId);
  if (!equipment) throw new VisitError('equipment_not_found');
  if (!(await mayReadSite(tx, viewer, equipment.siteId))) throw new WorkOrderError('not_assigned');
}

export interface HistoryEntry {
  visit: Pick<VisitRow, 'id' | 'startedAt' | 'endedAt'> & { technicians: VisitTechnician[] };
  workOrder: WorkOrderSummary;
  /** 只含這台設備的紀錄。 */
  inspections: InspectionRow[];
  parts: PartRow[];
  labor: LaborRow[];
}

/** 這台設備跨工單、跨技師的到場紀錄，新的在前；技師只能讀目前被指派到未結工單的據點上的設備。 */
export async function equipmentHistory(deps: Deps, providerId: string, viewer: Viewer, equipmentId: string): Promise<HistoryEntry[]> {
  const names = await accountNames(deps, providerId);
  return withProvider(deps.sql, providerId, async (tx) => {
    await assertReadableEquipment(tx, viewer, equipmentId);
    const [inspections, parts, labor] = await Promise.all([
      inspectionsOfEquipment(tx, equipmentId),
      partsOfEquipment(tx, equipmentId),
      laborOfEquipment(tx, equipmentId),
    ]);
    const visits = await visitsByIds(tx, unique([...inspections, ...parts, ...labor].map((entry) => entry.visitId)));
    const [crew, workOrders] = await Promise.all([
      crewOf(tx, visits.map((visit) => visit.id)),
      findWorkOrderSummaries(tx, unique(visits.map((visit) => visit.workOrderId))),
    ]);
    return visits.map((visit) => ({
      visit: {
        id: visit.id,
        startedAt: visit.startedAt,
        endedAt: visit.endedAt,
        technicians: technicianViews(crew.get(visit.id) ?? [], names),
      },
      workOrder: workOrders.get(visit.workOrderId)!,
      inspections: inspections.filter((entry) => entry.visitId === visit.id),
      parts: parts.filter((entry) => entry.visitId === visit.id),
      labor: labor.filter((entry) => entry.visitId === visit.id),
    }));
  });
}

export interface EquipmentPart extends PartRow {
  workOrderId: string;
  workOrderNumber: number;
  /** 該次到場的開始時間。 */
  usedAt: Date;
}

/** 同一台設備用過的料件，跨工單，新的到場在前。 */
export async function equipmentParts(deps: Deps, providerId: string, viewer: Viewer, equipmentId: string): Promise<EquipmentPart[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    await assertReadableEquipment(tx, viewer, equipmentId);
    const parts = await partsOfEquipment(tx, equipmentId);
    const visits = await visitsByIds(tx, unique(parts.map((part) => part.visitId)));
    const workOrders = await findWorkOrderSummaries(tx, unique(visits.map((visit) => visit.workOrderId)));
    return visits.flatMap((visit) =>
      parts
        .filter((part) => part.visitId === visit.id)
        .map((part) => ({
          ...part,
          workOrderId: visit.workOrderId,
          workOrderNumber: workOrders.get(visit.workOrderId)!.number,
          usedAt: visit.startedAt,
        })),
    );
  });
}
