import type { Tx } from '../../db/client';

export interface ContractRow {
  id: string;
  customerId: string;
  /** YYYY-MM-DD，起訖日皆含。 */
  startOn: string;
  endOn: string;
  coversLabor: boolean;
  coversParts: boolean;
  coversVisitFee: boolean;
  renewedFromId: string | null;
  createdAt: Date;
}

export interface ContractMember {
  equipmentId: string;
  /** 設備換到其他客戶的那一天（該日起不再涵蓋）；沒換過為 null。 */
  movedOn: string | null;
}

export type ContractTerms = Pick<ContractRow, 'startOn' | 'endOn' | 'coversLabor' | 'coversParts' | 'coversVisitFee'>;

const contractColumns = (tx: Tx) => tx`id, customer_id, to_char(start_on, 'YYYY-MM-DD') AS start_on, to_char(end_on, 'YYYY-MM-DD') AS end_on,
  covers_labor, covers_parts, covers_visit_fee, renewed_from_id, created_at`;

const toContract = (row: Record<string, any>): ContractRow => ({
  id: row.id,
  customerId: row.customer_id,
  startOn: row.start_on,
  endOn: row.end_on,
  coversLabor: row.covers_labor,
  coversParts: row.covers_parts,
  coversVisitFee: row.covers_visit_fee,
  renewedFromId: row.renewed_from_id,
  createdAt: row.created_at,
});

export async function insertContract(
  tx: Tx,
  contract: ContractTerms & { providerId: string; customerId: string; renewedFromId: string | null; createdAt: Date },
): Promise<string> {
  const [row] = await tx`
    INSERT INTO contracts (provider_id, customer_id, start_on, end_on, covers_labor, covers_parts, covers_visit_fee,
                           renewed_from_id, created_at)
    VALUES (${contract.providerId}, ${contract.customerId}, ${contract.startOn}::date, ${contract.endOn}::date,
            ${contract.coversLabor}, ${contract.coversParts}, ${contract.coversVisitFee}, ${contract.renewedFromId},
            ${contract.createdAt})
    RETURNING id`;
  return row.id;
}

export async function findContract(tx: Tx, id: string): Promise<ContractRow | null> {
  const [row] = await tx`SELECT ${contractColumns(tx)} FROM contracts WHERE id = ${id}`;
  return row ? toContract(row) : null;
}

export async function lockContract(tx: Tx, id: string): Promise<ContractRow | null> {
  const [row] = await tx`SELECT ${contractColumns(tx)} FROM contracts WHERE id = ${id} FOR UPDATE`;
  return row ? toContract(row) : null;
}

/** customerId 省略列全部。 */
export async function listContracts(tx: Tx, customerId?: string): Promise<ContractRow[]> {
  const rows = await tx`
    SELECT ${contractColumns(tx)} FROM contracts
    WHERE (${customerId ?? null}::uuid IS NULL OR customer_id = ${customerId ?? null})
    ORDER BY start_on, created_at, id`;
  return rows.map(toContract);
}

export async function updateContractTerms(tx: Tx, id: string, terms: ContractTerms): Promise<void> {
  await tx`
    UPDATE contracts
    SET start_on = ${terms.startOn}::date, end_on = ${terms.endOn}::date, covers_labor = ${terms.coversLabor},
        covers_parts = ${terms.coversParts}, covers_visit_fee = ${terms.coversVisitFee}
    WHERE id = ${id}`;
}

export async function listMembers(tx: Tx, contractId: string): Promise<ContractMember[]> {
  const rows = await tx`
    SELECT equipment_id, to_char(moved_on, 'YYYY-MM-DD') AS moved_on FROM contract_equipment
    WHERE contract_id = ${contractId} ORDER BY equipment_id`;
  return rows.map((row: { equipment_id: string; moved_on: string | null }) => ({ equipmentId: row.equipment_id, movedOn: row.moved_on }));
}

export async function listMembersByContract(tx: Tx): Promise<Map<string, ContractMember[]>> {
  const rows = await tx`
    SELECT contract_id, equipment_id, to_char(moved_on, 'YYYY-MM-DD') AS moved_on FROM contract_equipment
    ORDER BY equipment_id`;
  const byContract = new Map<string, ContractMember[]>();
  for (const row of rows) {
    const list = byContract.get(row.contract_id) ?? [];
    list.push({ equipmentId: row.equipment_id, movedOn: row.moved_on });
    byContract.set(row.contract_id, list);
  }
  return byContract;
}

/** 加入設備；有效涵蓋區間取合約期間。 */
export async function insertMembers(tx: Tx, contractId: string, equipmentIds: string[]): Promise<void> {
  if (equipmentIds.length === 0) return;
  await tx`
    INSERT INTO contract_equipment (provider_id, contract_id, equipment_id, coverage)
    SELECT c.provider_id, c.id, e.id, daterange(c.start_on, c.end_on + 1, '[)')
    FROM contracts c, unnest(${tx.array(equipmentIds, 'TEXT')}::uuid[]) AS e(id)
    WHERE c.id = ${contractId}`;
}

export async function deleteMembers(tx: Tx, contractId: string, equipmentIds: string[]): Promise<void> {
  if (equipmentIds.length === 0) return;
  await tx`DELETE FROM contract_equipment WHERE contract_id = ${contractId} AND equipment_id = ANY(${tx.array(equipmentIds, 'TEXT')}::uuid[])`;
}

/** 合約期間改了之後，重算該合約所有設備的有效涵蓋區間（仍受各自的換客戶日限制）。 */
export async function refreshCoverage(tx: Tx, contractId: string): Promise<void> {
  await tx`
    UPDATE contract_equipment ce
    SET coverage = daterange(c.start_on, GREATEST(c.start_on, LEAST(c.end_on + 1, COALESCE(ce.moved_on, c.end_on + 1))), '[)')
    FROM contracts c
    WHERE c.id = ce.contract_id AND ce.contract_id = ${contractId}`;
}

/** 這份合約裡，有效涵蓋區間與其他合約重疊的設備 id。 */
export async function findOverlappingEquipment(tx: Tx, contractId: string): Promise<string[]> {
  const rows = await tx`
    SELECT DISTINCT a.equipment_id FROM contract_equipment a
    JOIN contract_equipment b ON b.equipment_id = a.equipment_id AND b.contract_id <> a.contract_id AND b.coverage && a.coverage
    WHERE a.contract_id = ${contractId}
    ORDER BY a.equipment_id`;
  return rows.map((row: { equipment_id: string }) => row.equipment_id);
}

export interface CoverageHit extends ContractTerms {
  contractId: string;
  customerId: string;
}

export async function findCoverageOn(tx: Tx, equipmentId: string, date: string): Promise<CoverageHit | null> {
  const [row] = await tx`
    SELECT c.id, c.customer_id, to_char(c.start_on, 'YYYY-MM-DD') AS start_on, to_char(c.end_on, 'YYYY-MM-DD') AS end_on,
           c.covers_labor, c.covers_parts, c.covers_visit_fee
    FROM contract_equipment ce JOIN contracts c ON c.id = ce.contract_id
    WHERE ce.equipment_id = ${equipmentId} AND ce.coverage @> ${date}::date`;
  if (!row) return null;
  return {
    contractId: row.id,
    customerId: row.customer_id,
    startOn: row.start_on,
    endOn: row.end_on,
    coversLabor: row.covers_labor,
    coversParts: row.covers_parts,
    coversVisitFee: row.covers_visit_fee,
  };
}

/** 這些設備裡，不在這份合約內、或有效涵蓋區間沒有完整包住 [startOn, endOn]（皆含）的設備 id。 */
export async function findUncoveredEquipment(
  tx: Tx,
  contractId: string,
  equipmentIds: string[],
  startOn: string,
  endOn: string,
): Promise<string[]> {
  const rows = await tx`
    SELECT e.id FROM unnest(${tx.array(equipmentIds, 'TEXT')}::uuid[]) AS e(id)
    LEFT JOIN contract_equipment ce ON ce.contract_id = ${contractId} AND ce.equipment_id = e.id
    WHERE ce.coverage IS NULL OR NOT (ce.coverage @> daterange(${startOn}::date, ${endOn}::date + 1, '[)'))
    ORDER BY e.id`;
  return rows.map((row: { id: string }) => row.id);
}

export interface MoveTarget {
  contractId: string;
  /** 先前已記錄的換客戶日（若有）。 */
  movedOn: string | null;
}

/** 設備的哪些合約屬於「別的客戶」且在 movedOn 當天或之後仍有涵蓋（鎖住這些列）。 */
export async function lockMembersAffectedByMove(tx: Tx, equipmentId: string, newCustomerId: string | null, movedOn: string): Promise<MoveTarget[]> {
  const rows = await tx`
    SELECT ce.contract_id, to_char(ce.moved_on, 'YYYY-MM-DD') AS moved_on
    FROM contract_equipment ce JOIN contracts c ON c.id = ce.contract_id
    WHERE ce.equipment_id = ${equipmentId} AND c.customer_id IS DISTINCT FROM ${newCustomerId}::uuid
      AND c.end_on >= ${movedOn}::date AND (ce.moved_on IS NULL OR ce.moved_on > ${movedOn}::date)
    ORDER BY ce.contract_id
    FOR UPDATE OF ce`;
  return rows.map((row: { contract_id: string; moved_on: string | null }) => ({ contractId: row.contract_id, movedOn: row.moved_on }));
}

export async function markMoved(tx: Tx, contractId: string, equipmentId: string, movedOn: string): Promise<void> {
  await tx`UPDATE contract_equipment SET moved_on = ${movedOn}::date WHERE contract_id = ${contractId} AND equipment_id = ${equipmentId}`;
  await refreshCoverage(tx, contractId);
}

/**
 * 設備合併：被合併設備的合約成員改指向保留的設備（同一份合約已有保留設備的，捨棄重複的那列）；先鎖住相關合約。
 * 保留設備因此與別份合約的有效期間重疊時，排除約束在 COMMIT 擋下，由呼叫端轉成錯誤。回傳處理的列數。
 */
export async function reassignMembers(tx: Tx, fromId: string, toId: string): Promise<number> {
  await tx`
    SELECT id FROM contracts WHERE id IN (SELECT contract_id FROM contract_equipment WHERE equipment_id = ${fromId})
    ORDER BY id FOR UPDATE`;
  await tx`
    DELETE FROM contract_equipment f
    WHERE f.equipment_id = ${fromId}
      AND EXISTS (SELECT 1 FROM contract_equipment t WHERE t.contract_id = f.contract_id AND t.equipment_id = ${toId})`;
  const rows = await tx`UPDATE contract_equipment SET equipment_id = ${toId} WHERE equipment_id = ${fromId} RETURNING contract_id`;
  return rows.length;
}
