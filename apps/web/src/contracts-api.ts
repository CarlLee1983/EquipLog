import { send } from './api';

export interface ContractMember {
  equipmentId: string;
  /** 設備換到其他客戶的那一天；該日起不再涵蓋。 */
  movedOn: string | null;
}

export interface Contract {
  id: string;
  customerId: string;
  startOn: string;
  endOn: string;
  coversLabor: boolean;
  coversParts: boolean;
  coversVisitFee: boolean;
  renewedFromId: string | null;
  equipment: ContractMember[];
}

export interface Coverage {
  contractId: string;
  customerId: string;
  startOn: string;
  endOn: string;
  covers: { labor: boolean; parts: boolean; visitFee: boolean };
}

/** 非 2xx 就丟出錯誤碼（API 的 error 欄位），讓畫面顯示。 */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function fetchContracts(): Promise<Contract[]> {
  return (await (await ok(await send('GET', '/api/contracts'))).json()).contracts;
}

export async function createContract(body: Record<string, unknown>): Promise<void> {
  await ok(await send('POST', '/api/contracts', body));
}

export async function renewContract(id: string, body: Record<string, unknown>): Promise<void> {
  await ok(await send('POST', `/api/contracts/${id}/renew`, body));
}

export async function fetchCoverage(equipmentId: string, date: string): Promise<Coverage | null> {
  const res = await ok(await send('GET', `/api/contracts/coverage?equipmentId=${equipmentId}&date=${date}`));
  return (await res.json()).coverage;
}
