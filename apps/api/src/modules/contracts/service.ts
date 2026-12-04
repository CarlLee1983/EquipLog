import type { Clock } from '../../clock';
import { isExclusionViolation, type Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { CustomerError, getCustomer } from '../customers/service';
import { listEquipmentCustomerIds } from '../equipment/service';
import {
  deleteMembers,
  findContract,
  findCoverageOn,
  findOverlappingEquipment,
  findUncoveredEquipment,
  insertContract,
  insertMembers,
  listContracts,
  listMembers,
  listMembersByContract,
  lockContract,
  lockMembersAffectedByMove,
  markMoved,
  refreshCoverage,
  updateContractTerms,
  type ContractMember,
  type ContractRow,
  type ContractTerms,
} from './repository';

export { reassignMembers as reassignContractEquipment } from './repository';
export type { ContractMember, ContractRow, ContractTerms } from './repository';

/**
 * 鎖住合約並回傳它（不存在回 null），供其他模組在自己的交易內「讀合約期間再寫入」：
 * 合約的修改（changeContract）也鎖同一列，所以檢查與寫入之間合約不會被改。
 */
export const lockContractInTx = lockContract;

/** 在自己的交易內查：這些設備哪些沒有在整段 [startOn, endOn]（皆含）內被這份合約涵蓋。 */
export const uncoveredEquipmentInTx = findUncoveredEquipment;

export type ContractErrorCode =
  | 'contract_not_found'
  | 'customer_not_found'
  | 'equipment_not_found'
  | 'equipment_not_of_customer'
  | 'equipment_overlap'
  | 'invalid_period'
  | 'renewal_without_equipment'
  | 'schedules_outside_contract';

export class ContractError extends Error {
  constructor(
    readonly code: ContractErrorCode,
    /** 造成錯誤的設備（找不到、不屬於該客戶、期間重疊）。 */
    readonly equipmentIds: string[] = [],
    /** 修改後超出合約的保養排程（schedules_outside_contract）。 */
    readonly scheduleIds: string[] = [],
  ) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

export type ContractView = ContractRow & { equipment: ContractMember[] };

export interface ContractCoverage {
  contractId: string;
  customerId: string;
  startOn: string;
  endOn: string;
  covers: { labor: boolean; parts: boolean; visitFee: boolean };
}

export interface NewContract extends ContractTerms {
  customerId: string;
  equipmentIds: string[];
}

export type ContractPatch = Partial<ContractTerms & { equipmentIds: string[] }>;

const snapshot = (contract: ContractTerms, equipmentIds: string[]) => ({
  startOn: contract.startOn,
  endOn: contract.endOn,
  coversLabor: contract.coversLabor,
  coversParts: contract.coversParts,
  coversVisitFee: contract.coversVisitFee,
  equipmentIds: [...equipmentIds].sort(),
});

const termsOf = (c: ContractTerms): ContractTerms => ({
  startOn: c.startOn,
  endOn: c.endOn,
  coversLabor: c.coversLabor,
  coversParts: c.coversParts,
  coversVisitFee: c.coversVisitFee,
});

/** 設備必須存在，且目前所在據點屬於合約的客戶（客戶待確認的據點不算）。 */
async function assertEquipmentOfCustomer(tx: Tx, customerId: string, equipmentIds: string[]): Promise<void> {
  if (equipmentIds.length === 0) return;
  const customers = await listEquipmentCustomerIds(tx, equipmentIds);
  const missing = equipmentIds.filter((id) => !customers.has(id));
  if (missing.length > 0) throw new ContractError('equipment_not_found', missing);
  const foreign = equipmentIds.filter((id) => customers.get(id) !== customerId);
  if (foreign.length > 0) throw new ContractError('equipment_not_of_customer', foreign);
}

/** 寫完之後檢查這份合約有沒有與其他合約重疊的設備；同一個交易內檢查，重疊就整筆回滾。 */
async function assertNoOverlap(tx: Tx, contractId: string): Promise<void> {
  const overlapping = await findOverlappingEquipment(tx, contractId);
  if (overlapping.length > 0) throw new ContractError('equipment_overlap', overlapping);
}

/** 約束是 DEFERRABLE：並行交易的衝突到 COMMIT 才會被資料庫擋下。 */
const asOverlapError = (error: unknown) => (isExclusionViolation(error) ? new ContractError('equipment_overlap') : error);

const assertPeriod = (terms: Pick<ContractTerms, 'startOn' | 'endOn'>) => {
  if (terms.endOn < terms.startOn) throw new ContractError('invalid_period');
};

async function insertWithMembers(
  deps: Deps,
  tx: Tx,
  actor: Actor,
  input: NewContract & { renewedFromId: string | null },
  action: string,
): Promise<ContractView> {
  assertPeriod(input);
  await assertEquipmentOfCustomer(tx, input.customerId, input.equipmentIds);
  const id = await insertContract(tx, { ...input, providerId: actor.providerId, createdAt: deps.clock.now() });
  await insertMembers(tx, id, input.equipmentIds);
  await assertNoOverlap(tx, id);
  await recordOperation(tx, deps.clock, {
    providerId: actor.providerId,
    actorAccountId: actor.accountId,
    action,
    targetType: 'contract',
    targetId: id,
    before: null,
    after: { customerId: input.customerId, renewedFromId: input.renewedFromId, ...snapshot(input, input.equipmentIds) },
  });
  return viewOf(tx, id);
}

async function viewOf(tx: Tx, id: string): Promise<ContractView> {
  const contract = (await findContract(tx, id))!;
  return { ...contract, equipment: await listMembers(tx, id) };
}

export async function createContract(deps: Deps, actor: Actor, input: NewContract): Promise<ContractView> {
  try {
    await getCustomer(deps, actor.providerId, input.customerId);
  } catch (error) {
    throw error instanceof CustomerError ? new ContractError('customer_not_found') : error;
  }
  try {
    return await withProvider(deps.sql, actor.providerId, (tx) =>
      insertWithMembers(deps, tx, actor, { ...input, renewedFromId: null }, 'contract.created'),
    );
  } catch (error) {
    throw asOverlapError(error);
  }
}

export function listProviderContracts(deps: Deps, providerId: string, customerId?: string): Promise<ContractView[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const [contracts, members] = await Promise.all([listContracts(tx, customerId), listMembersByContract(tx)]);
    return contracts.map((contract) => ({ ...contract, equipment: members.get(contract.id) ?? [] }));
  });
}

export function getContract(deps: Deps, providerId: string, id: string): Promise<ContractView> {
  return withProvider(deps.sql, providerId, async (tx) => {
    if (!(await findContract(tx, id))) throw new ContractError('contract_not_found');
    return viewOf(tx, id);
  });
}

/**
 * 修改期間、涵蓋開關與設備清單（客戶不能改，換客戶要另開合約）。清單是整份取代；
 * 已因換客戶而結束涵蓋的設備留在清單內時保留其結束日。沒有實際變更就不寫入也不留紀錄。
 * 修改後若這份合約下有排程超出新的期間或設備清單，整筆回復並回 409 schedules_outside_contract（要先處理排程）；
 * 排程屬於 maintenance 模組、它已經 import 本模組，所以檢查由呼叫端以 schedulesOutside 傳入。
 */
export async function changeContract(
  deps: Deps,
  actor: Actor,
  id: string,
  patch: ContractPatch,
  schedulesOutside: (tx: Tx, contractId: string) => Promise<string[]>,
): Promise<ContractView> {
  try {
    return await withProvider(deps.sql, actor.providerId, async (tx) => {
      const current = await lockContract(tx, id);
      if (!current) throw new ContractError('contract_not_found');
      const members = await listMembers(tx, id);
      const currentIds = members.map((m) => m.equipmentId);
      const nextTerms: ContractTerms = { ...termsOf(current), ...withoutEquipment(patch) };
      const nextIds = patch.equipmentIds ?? currentIds;
      const before = snapshot(current, currentIds);
      const after = snapshot(nextTerms, nextIds);
      if (JSON.stringify(before) === JSON.stringify(after)) return viewOf(tx, id);
      assertPeriod(nextTerms);

      const added = nextIds.filter((equipmentId) => !currentIds.includes(equipmentId));
      const removed = currentIds.filter((equipmentId) => !nextIds.includes(equipmentId));
      await assertEquipmentOfCustomer(tx, current.customerId, added);
      await updateContractTerms(tx, id, nextTerms);
      await deleteMembers(tx, id, removed);
      await insertMembers(tx, id, added);
      await refreshCoverage(tx, id);
      await assertNoOverlap(tx, id);
      const brokenSchedules = await schedulesOutside(tx, id);
      if (brokenSchedules.length > 0) throw new ContractError('schedules_outside_contract', [], brokenSchedules);
      await recordOperation(tx, deps.clock, {
        providerId: actor.providerId,
        actorAccountId: actor.accountId,
        action: 'contract.updated',
        targetType: 'contract',
        targetId: id,
        before,
        after,
      });
      return viewOf(tx, id);
    });
  } catch (error) {
    throw asOverlapError(error);
  }
}

const withoutEquipment = ({ equipmentIds: _ignored, ...terms }: ContractPatch): Partial<ContractTerms> => terms;

/**
 * 續約：以舊合約的客戶、涵蓋條款與設備清單建立一份新合約（條款可覆寫），舊合約不變。
 * 只帶入「現在仍在該客戶據點、且沒有因換客戶結束涵蓋」的設備。
 */
export async function renewContract(
  deps: Deps,
  actor: Actor,
  id: string,
  renewal: Pick<ContractTerms, 'startOn' | 'endOn'> & Partial<Pick<ContractTerms, 'coversLabor' | 'coversParts' | 'coversVisitFee'>>,
): Promise<ContractView> {
  try {
    return await withProvider(deps.sql, actor.providerId, async (tx) => {
      const old = await lockContract(tx, id);
      if (!old) throw new ContractError('contract_not_found');
      const members = await listMembers(tx, id);
      const customers = await listEquipmentCustomerIds(tx, members.map((m) => m.equipmentId));
      const equipmentIds = members
        .filter((m) => m.movedOn === null && customers.get(m.equipmentId) === old.customerId)
        .map((m) => m.equipmentId);
      if (equipmentIds.length === 0) throw new ContractError('renewal_without_equipment');
      return insertWithMembers(
        deps,
        tx,
        actor,
        {
          customerId: old.customerId,
          startOn: renewal.startOn,
          endOn: renewal.endOn,
          coversLabor: renewal.coversLabor ?? old.coversLabor,
          coversParts: renewal.coversParts ?? old.coversParts,
          coversVisitFee: renewal.coversVisitFee ?? old.coversVisitFee,
          equipmentIds,
          renewedFromId: id,
        },
        'contract.renewed',
      );
    });
  } catch (error) {
    throw asOverlapError(error);
  }
}

/** 某設備在某日（YYYY-MM-DD）適用的合約與涵蓋；沒有有效合約回 null。供計費明細等在自己的交易內查詢。 */
export async function coverageOn(tx: Tx, equipmentId: string, date: string): Promise<ContractCoverage | null> {
  const hit = await findCoverageOn(tx, equipmentId, date);
  if (!hit) return null;
  return {
    contractId: hit.contractId,
    customerId: hit.customerId,
    startOn: hit.startOn,
    endOn: hit.endOn,
    covers: { labor: hit.coversLabor, parts: hit.coversParts, visitFee: hit.coversVisitFee },
  };
}

export function findCoverage(deps: Deps, providerId: string, equipmentId: string, date: string): Promise<ContractCoverage | null> {
  return withProvider(deps.sql, providerId, (tx) => coverageOn(tx, equipmentId, date));
}

/**
 * 設備換到其他客戶時，涵蓋在換客戶當天結束：該日起（含）不再涵蓋，之前的不變。
 * 設備搬店（#25）在自己的交易內、確認新據點的客戶後呼叫；newCustomerId 為 null 表示新據點的客戶待確認。
 * 屬於新客戶的合約不受影響。回傳被結束涵蓋的合約 id。
 */
export async function endCoverageOnMove(
  tx: Tx,
  clock: Clock,
  actor: Actor,
  move: { equipmentId: string; newCustomerId: string | null; movedOn: string },
): Promise<string[]> {
  const affected = await lockMembersAffectedByMove(tx, move.equipmentId, move.newCustomerId, move.movedOn);
  for (const { contractId, movedOn: previous } of affected) {
    await markMoved(tx, contractId, move.equipmentId, move.movedOn);
    await recordOperation(tx, clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'contract.coverage_ended',
      targetType: 'contract',
      targetId: contractId,
      before: { equipmentId: move.equipmentId, movedOn: previous },
      after: { equipmentId: move.equipmentId, movedOn: move.movedOn },
    });
  }
  return affected.map((a) => a.contractId);
}
