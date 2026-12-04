import type { Tx } from '../../db/client';

/** 目前連線（RLS）看得到的那一家維保商。 */
export async function findCurrentProvider(tx: Tx): Promise<{ id: string; name: string }> {
  const [row] = await tx`SELECT id, name FROM providers`;
  return { id: row.id, name: row.name };
}

export async function getReworkWindowDays(tx: Tx): Promise<number> {
  const [row] = await tx`SELECT rework_window_days FROM providers`;
  return row.rework_window_days;
}

export async function setReworkWindowDays(tx: Tx, providerId: string, days: number): Promise<void> {
  await tx`UPDATE providers SET rework_window_days = ${days} WHERE id = ${providerId}`;
}

// 以下兩個以擁有者連線（繞過 RLS）建立維保商與第一個負責人帳號。
export async function insertProvider(tx: Tx, name: string, createdAt: Date): Promise<{ id: string; name: string }> {
  const [provider] = await tx`INSERT INTO providers (name, created_at) VALUES (${name}, ${createdAt}) RETURNING id, name`;
  return provider;
}

export async function insertOwnerAccount(
  tx: Tx,
  owner: { providerId: string; email: string; name: string; passwordHash: string; createdAt: Date },
): Promise<{ id: string; email: string; name: string; roles: string[] }> {
  const [account] = await tx`
    INSERT INTO accounts (provider_id, email, name, password_hash, roles, created_at)
    VALUES (${owner.providerId}, ${owner.email}, ${owner.name}, ${owner.passwordHash}, ${tx.array(['owner'], 'TEXT')}, ${owner.createdAt})
    RETURNING id, email, name, roles`;
  return account;
}
