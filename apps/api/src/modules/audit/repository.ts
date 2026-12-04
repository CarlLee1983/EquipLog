import type { Tx } from '../../db/client';

export interface OperationEntry {
  id: string;
  actorAccountId: string;
  action: string;
  targetType: string;
  targetId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: Date;
}

export interface NewOperationEntry extends Omit<OperationEntry, 'id'> {
  providerId: string;
}

export async function insertOperation(tx: Tx, entry: NewOperationEntry): Promise<void> {
  await tx`
    INSERT INTO operation_log (provider_id, actor_account_id, action, target_type, target_id, before, after, created_at)
    VALUES (${entry.providerId}, ${entry.actorAccountId}, ${entry.action}, ${entry.targetType}, ${entry.targetId},
            ${entry.before}::jsonb, ${entry.after}::jsonb, ${entry.createdAt})`;
}

/** 新的在前；必須在 withProvider 交易內呼叫，範圍由 RLS 限定為目前維保商。 */
export async function listOperations(tx: Tx): Promise<OperationEntry[]> {
  const rows = await tx`
    SELECT id, actor_account_id, action, target_type, target_id, before, after, created_at
    FROM operation_log ORDER BY seq DESC`;
  return rows.map((row: Record<string, any>) => ({
    id: row.id,
    actorAccountId: row.actor_account_id,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    before: row.before,
    after: row.after,
    createdAt: row.created_at,
  }));
}
