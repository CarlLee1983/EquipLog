import type { Clock } from '../../clock';
import type { Sql, Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { insertOperation, listOperations, type NewOperationEntry, type OperationEntry } from './repository';

export type { OperationEntry } from './repository';

export type OperationRecord = Omit<NewOperationEntry, 'createdAt'>;

/**
 * 寫入一筆操作紀錄。必須與被記錄的變更在同一個 withProvider 交易內呼叫：變更成功才有紀錄，變更回滾紀錄也跟著回滾。
 * 時間取自注入的時鐘。
 */
export function recordOperation(tx: Tx, clock: Clock, record: OperationRecord): Promise<void> {
  return insertOperation(tx, { ...record, createdAt: clock.now() });
}

export function listOperationLog(sql: Sql, providerId: string): Promise<OperationEntry[]> {
  return withProvider(sql, providerId, (tx) => listOperations(tx));
}
