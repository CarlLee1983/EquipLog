import { withProvider } from '../../db/tenant';
import type { Tx } from '../../db/client';
import { listProviderAccounts } from '../accounts/service';
import type { AuthDeps } from '../auth/service';
import { findEquipment } from '../equipment/service';
import { findFile } from '../files/service';
import {
  WorkOrderError,
  assignedAccountIds,
  findWorkOrderSummaries,
  lockWorkOrderForVisit,
  mayReadSite,
  readableWorkOrder,
  type Viewer,
  type WorkOrderSummary,
} from '../work-orders/service';
import {
  crewOf,
  findVisit,
  insertCrew,
  insertInspection,
  insertPart,
  insertVisit,
  inspectionsOfEquipment,
  inspectionsOfVisits,
  laborOfEquipment,
  laborOfVisits,
  listVisitsOfWorkOrder,
  partsOfEquipment,
  partsOfVisits,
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
  | 'invalid_period'
  | 'invalid_crew'
  | 'labor_not_in_crew';

export class VisitError extends Error {
  constructor(readonly code: VisitErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

export { reassignEquipment as reassignVisitEquipment } from './repository';
export type { InspectionRow, LaborRow, PartRow, VisitRow } from './repository';

export interface VisitTechnician {
  accountId: string;
  name: string;
  role: CrewRow['role'];
}

export interface VisitView extends VisitRow {
  technicians: VisitTechnician[];
  inspections: InspectionRow[];
  parts: PartRow[];
  labor: LaborRow[];
}

const unique = <T>(values: T[]): T[] => [...new Set(values)];

async function accountNames(deps: Deps, providerId: string): Promise<Map<string, string>> {
  return new Map((await listProviderAccounts(deps, providerId)).map((account) => [account.id, account.name]));
}

const technicianViews = (crew: CrewRow[], names: Map<string, string>): VisitTechnician[] =>
  crew.map((member) => ({ ...member, name: names.get(member.accountId) ?? '' }));

async function toViews(tx: Tx, visits: VisitRow[], names: Map<string, string>): Promise<VisitView[]> {
  const ids = visits.map((visit) => visit.id);
  const [crew, inspections, parts, labor] = await Promise.all([
    crewOf(tx, ids),
    inspectionsOfVisits(tx, ids),
    partsOfVisits(tx, ids),
    laborOfVisits(tx, ids),
  ]);
  return visits.map((visit) => ({
    ...visit,
    technicians: technicianViews(crew.get(visit.id) ?? [], names),
    inspections: inspections.filter((entry) => entry.visitId === visit.id),
    parts: parts.filter((entry) => entry.visitId === visit.id),
    labor: labor.filter((entry) => entry.visitId === visit.id),
  }));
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
}

/** 主責與協助都必須是這張工單被指派的技師；記錄者本人須被指派（不然 not_assigned）。 */
export async function createVisit(deps: Deps, actor: Actor, workOrderId: string, input: CreateVisitInput): Promise<VisitView> {
  if (input.endedAt !== null && input.endedAt < input.startedAt) throw new VisitError('invalid_period');
  const lead = input.leadTechnicianId ?? actor.accountId;
  const assistants = unique(input.assistantTechnicianIds).filter((id) => id !== lead);
  const names = await accountNames(deps, actor.providerId);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    await lockWorkOrderForVisit(tx, actor.accountId, workOrderId);
    const assigned = new Set(await assignedAccountIds(tx, workOrderId));
    if (![lead, ...assistants].every((id) => assigned.has(id))) throw new VisitError('invalid_crew');
    const visit = await insertVisit(tx, {
      providerId: actor.providerId,
      workOrderId,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      createdBy: actor.accountId,
      createdAt: deps.clock.now(),
    });
    await insertCrew(tx, actor.providerId, visit.id, [
      { accountId: lead, role: 'lead' },
      ...assistants.map((accountId): CrewRow => ({ accountId, role: 'assistant' })),
    ]);
    return viewOf(tx, visit.id, names);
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
    await lockWorkOrderForVisit(tx, actor.accountId, visit.workOrderId);
    const next = { startedAt: patch.startedAt ?? visit.startedAt, endedAt: patch.endedAt === undefined ? visit.endedAt : patch.endedAt };
    if (next.endedAt !== null && next.endedAt < next.startedAt) throw new VisitError('invalid_period');
    if (next.startedAt.getTime() !== visit.startedAt.getTime() || next.endedAt?.getTime() !== visit.endedAt?.getTime()) {
      await updatePeriod(tx, visitId, next);
    }
    return viewOf(tx, visitId, names);
  });
}

export interface InspectionInput {
  equipmentId: string;
  observation: string;
  photoFileIds: string[];
}

export function addInspection(deps: Deps, actor: Actor, visitId: string, input: InspectionInput): Promise<InspectionRow> {
  const photoFileIds = unique(input.photoFileIds);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const workOrder = await lockWorkOrderForVisit(tx, actor.accountId, visit.workOrderId);
    await assertEquipmentAtSite(tx, workOrder.siteId, input.equipmentId);
    for (const fileId of photoFileIds) {
      if (!(await findFile(tx, fileId))) throw new VisitError('photo_not_found');
    }
    return insertInspection(tx, {
      providerId: actor.providerId,
      visitId,
      equipmentId: input.equipmentId,
      observation: input.observation,
      photoFileIds,
      createdBy: actor.accountId,
      createdAt: deps.clock.now(),
    });
  });
}

export interface PartInput {
  equipmentId: string;
  name: string;
  quantity: number;
  unit: string | null;
}

export function addPart(deps: Deps, actor: Actor, visitId: string, input: PartInput): Promise<PartRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const visit = await loadVisit(tx, visitId);
    const workOrder = await lockWorkOrderForVisit(tx, actor.accountId, visit.workOrderId);
    await assertEquipmentAtSite(tx, workOrder.siteId, input.equipmentId);
    return insertPart(tx, { providerId: actor.providerId, visitId, ...input, createdBy: actor.accountId, createdAt: deps.clock.now() });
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
    return upsertLabor(tx, { providerId: actor.providerId, visitId, ...input, createdBy: actor.accountId, createdAt: deps.clock.now() });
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

/** 這台設備跨工單、跨技師的到場紀錄，新的在前；技師只能讀被指派過的據點上的設備。 */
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
