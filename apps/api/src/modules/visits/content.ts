import type { Tx } from '../../db/client';
import { listAccountsIn } from '../accounts/service';
import {
  crewOf,
  inspectionsOfVisits,
  laborOfVisits,
  listVisitsOfWorkOrder,
  partsOfVisits,
  type CrewRow,
  type InspectionRow,
  type LaborRow,
  type PartRow,
  type VisitRow,
} from './repository';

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

export const technicianViews = (crew: CrewRow[], names: Map<string, string>): VisitTechnician[] =>
  crew.map((member) => ({ ...member, name: names.get(member.accountId) ?? '' }));

export async function toViews(tx: Tx, visits: VisitRow[], names: Map<string, string>): Promise<VisitView[]> {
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

/** 一張工單的全部到場與其內容（服務單凍結時讀的就是這個）；人員名稱取交易內的帳號，已停用的帳號仍保留名稱。 */
export async function loadVisitViews(tx: Tx, workOrderId: string): Promise<VisitView[]> {
  const names = new Map((await listAccountsIn(tx)).map((account) => [account.id, account.name]));
  return toViews(tx, await listVisitsOfWorkOrder(tx, workOrderId), names);
}
