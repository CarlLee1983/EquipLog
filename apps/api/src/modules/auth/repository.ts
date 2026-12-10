import type { Sql, Tx } from '../../db/client';
import type { Role } from './roles';

export interface AccountView {
  id: string;
  email: string;
  name: string;
  roles: Role[];
}

export interface ProviderView {
  id: string;
  name: string;
}

export interface LoginCandidate {
  accountId: string;
  providerId: string;
  passwordHash: string;
}

export interface ResolvedSession {
  accountId: string;
  providerId: string;
}

// 登入前不知道維保商，只能走 SECURITY DEFINER 函式（見 t015_01_core.sql）。
export async function findLoginCandidate(sql: Sql, email: string): Promise<LoginCandidate | null> {
  const [row] = await sql`SELECT account_id, provider_id, password_hash FROM app_find_login_account(${email})`;
  return row ? { accountId: row.account_id, providerId: row.provider_id, passwordHash: row.password_hash } : null;
}

export async function resolveSession(sql: Sql, tokenHash: string, now: Date): Promise<ResolvedSession | null> {
  const [row] = await sql`SELECT account_id, provider_id FROM app_resolve_session(${tokenHash}, ${now})`;
  return row ? { accountId: row.account_id, providerId: row.provider_id } : null;
}

export async function insertSession(
  tx: Tx,
  session: { tokenHash: string; accountId: string; providerId: string; createdAt: Date; expiresAt: Date },
): Promise<void> {
  await tx`
    INSERT INTO sessions (token_hash, account_id, provider_id, created_at, expires_at)
    VALUES (${session.tokenHash}, ${session.accountId}, ${session.providerId}, ${session.createdAt}, ${session.expiresAt})`;
}

export async function deleteSession(tx: Tx, tokenHash: string): Promise<void> {
  await tx`DELETE FROM sessions WHERE token_hash = ${tokenHash}`;
}

export async function deleteSessionsOfAccount(tx: Tx, accountId: string): Promise<void> {
  await tx`DELETE FROM sessions WHERE account_id = ${accountId}`;
}

/** 必須在 withProvider 交易內呼叫；帳號與維保商都由 RLS 限定為目前維保商。 */
export async function loadIdentity(
  tx: Tx,
  accountId: string,
): Promise<{ account: AccountView; provider: ProviderView } | null> {
  const [row] = await tx`
    SELECT a.id, a.email, a.name, a.roles, p.id AS provider_id, p.name AS provider_name
    FROM accounts a JOIN providers p ON p.id = a.provider_id
    WHERE a.id = ${accountId}`;
  if (!row) return null;
  return {
    account: { id: row.id, email: row.email, name: row.name, roles: row.roles },
    provider: { id: row.provider_id, name: row.provider_name },
  };
}
