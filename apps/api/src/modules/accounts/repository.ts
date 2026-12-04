import type { Sql, Tx } from '../../db/client';
import type { Role } from '../auth/roles';

export interface AccountRow {
  id: string;
  email: string;
  name: string;
  roles: Role[];
  disabledAt: Date | null;
  createdAt: Date;
}

export interface InvitationRow {
  id: string;
  email: string;
  name: string;
  roles: Role[];
  invitedBy: string;
  expiresAt: Date;
}

const toAccount = (row: Record<string, any>): AccountRow => ({
  id: row.id,
  email: row.email,
  name: row.name,
  roles: row.roles,
  disabledAt: row.disabled_at,
  createdAt: row.created_at,
});

const toInvitation = (row: Record<string, any>): InvitationRow => ({
  id: row.id,
  email: row.email,
  name: row.name,
  roles: row.roles,
  invitedBy: row.invited_by,
  expiresAt: row.expires_at,
});

export async function listAccounts(tx: Tx): Promise<AccountRow[]> {
  const rows = await tx`SELECT id, email, name, roles, disabled_at, created_at FROM accounts ORDER BY created_at, email`;
  return rows.map(toAccount);
}

/** 啟用中、具技師角色的帳號（派工的候選人）。 */
export async function listActiveTechnicians(tx: Tx): Promise<{ id: string; name: string }[]> {
  const technician: Role = 'technician';
  const rows = await tx`
    SELECT id, name FROM accounts
    WHERE ${technician} = ANY(roles) AND disabled_at IS NULL
    ORDER BY created_at, email`;
  return rows.map((row: { id: string; name: string }) => ({ id: row.id, name: row.name }));
}

/** 鎖住該列直到交易結束；RLS 之外的維保商讀不到，回 null。 */
export async function lockAccount(tx: Tx, id: string): Promise<AccountRow | null> {
  const [row] = await tx`SELECT id, email, name, roles, disabled_at, created_at FROM accounts WHERE id = ${id} FOR UPDATE`;
  return row ? toAccount(row) : null;
}

export async function emailExists(tx: Tx, email: string): Promise<boolean> {
  const [row] = await tx`SELECT 1 AS found FROM accounts WHERE email = ${email}`;
  return row !== undefined;
}

/** 鎖住所有啟用中的負責人，回傳其中不是 excludeId 的那些 id；用來保證至少留一位。 */
export async function lockOtherActiveOwners(tx: Tx, excludeId: string): Promise<string[]> {
  const rows = await tx`
    SELECT id FROM accounts
    WHERE 'owner' = ANY(roles) AND disabled_at IS NULL AND id <> ${excludeId}
    FOR UPDATE`;
  return rows.map((r: { id: string }) => r.id);
}

export async function updateRoles(tx: Tx, id: string, roles: Role[]): Promise<AccountRow> {
  const [row] = await tx`
    UPDATE accounts SET roles = ${tx.array(roles, 'TEXT')} WHERE id = ${id}
    RETURNING id, email, name, roles, disabled_at, created_at`;
  return toAccount(row);
}

export async function markDisabled(tx: Tx, id: string, now: Date): Promise<AccountRow> {
  const [row] = await tx`
    UPDATE accounts SET disabled_at = ${now} WHERE id = ${id}
    RETURNING id, email, name, roles, disabled_at, created_at`;
  return toAccount(row);
}

export async function insertAccount(
  tx: Tx,
  account: { providerId: string; email: string; name: string; passwordHash: string; roles: Role[]; createdAt: Date },
): Promise<AccountRow> {
  const [row] = await tx`
    INSERT INTO accounts (provider_id, email, name, password_hash, roles, created_at)
    VALUES (${account.providerId}, ${account.email}, ${account.name}, ${account.passwordHash},
            ${tx.array(account.roles, 'TEXT')}, ${account.createdAt})
    RETURNING id, email, name, roles, disabled_at, created_at`;
  return toAccount(row);
}

export async function insertInvitation(
  tx: Tx,
  invitation: {
    providerId: string;
    email: string;
    name: string;
    roles: Role[];
    tokenHash: string;
    invitedBy: string;
    createdAt: Date;
    expiresAt: Date;
  },
): Promise<InvitationRow> {
  const [row] = await tx`
    INSERT INTO account_invitations (provider_id, email, name, roles, token_hash, invited_by, created_at, expires_at)
    VALUES (${invitation.providerId}, ${invitation.email}, ${invitation.name}, ${tx.array(invitation.roles, 'TEXT')},
            ${invitation.tokenHash}, ${invitation.invitedBy}, ${invitation.createdAt}, ${invitation.expiresAt})
    RETURNING id, email, name, roles, invited_by, expires_at`;
  return toInvitation(row);
}

// 受邀者尚未登入、不知道維保商，只能走 SECURITY DEFINER 函式（見 t016_01_accounts_invite.sql）。
export async function findPendingInvitation(
  sql: Sql,
  tokenHash: string,
  now: Date,
): Promise<{ invitationId: string; providerId: string } | null> {
  const [row] = await sql`SELECT invitation_id, provider_id FROM app_find_invitation(${tokenHash}, ${now})`;
  return row ? { invitationId: row.invitation_id, providerId: row.provider_id } : null;
}

/** 鎖住邀請並確認仍未被接受、未過期；同一份邀請同時被接受時，後到的在這裡等前者結束後得到 null。 */
export async function lockPendingInvitation(tx: Tx, id: string, now: Date): Promise<InvitationRow | null> {
  const [row] = await tx`
    SELECT id, email, name, roles, invited_by, expires_at FROM account_invitations
    WHERE id = ${id} AND accepted_at IS NULL AND expires_at > ${now} FOR UPDATE`;
  return row ? toInvitation(row) : null;
}

export async function markInvitationAccepted(tx: Tx, id: string, now: Date): Promise<void> {
  await tx`UPDATE account_invitations SET accepted_at = ${now} WHERE id = ${id}`;
}
