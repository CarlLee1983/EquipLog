import type { Clock } from '../../clock';
import { isUniqueViolation, type Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import { hashPassword } from '../auth/password';
import type { Role } from '../auth/roles';
import { newSessionToken as newInvitationToken, hashSessionToken as hashInvitationToken } from '../auth/session';
import { normalizeEmail, revokeSessionsOfAccount, type AuthDeps } from '../auth/service';
import {
  emailExists,
  findPendingInvitation,
  insertAccount,
  insertInvitation,
  listAccounts,
  listActiveTechnicians,
  lockAccount,
  lockOtherActiveOwners,
  lockPendingInvitation,
  markDisabled,
  markInvitationAccepted,
  updateRoles,
  type AccountRow,
  type InvitationRow,
} from './repository';

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type AccountErrorCode = 'email_taken' | 'invalid_invitation' | 'account_not_found' | 'last_owner';

export class AccountError extends Error {
  constructor(readonly code: AccountErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;

const sameRoles = (a: readonly Role[], b: readonly Role[]) => [...a].sort().join() === [...b].sort().join();

export function listProviderAccounts(deps: Deps, providerId: string): Promise<AccountRow[]> {
  return withProvider(deps.sql, providerId, (tx) => listAccounts(tx));
}

/** 交易內讀全部帳號（含已停用）：快照與清單要顯示人員名稱時用，已停用的人仍要有名字。 */
export const listAccountsIn = (tx: Tx): Promise<AccountRow[]> => listAccounts(tx);

/** 派工候選人：啟用中且具技師角色的帳號（登入權限與負責人身分無關，所以不含只有負責人角色的帳號）。 */
export function listProviderTechnicians(deps: Deps, providerId: string): Promise<{ id: string; name: string }[]> {
  return withProvider(deps.sql, providerId, (tx) => listActiveTechnicians(tx));
}

export interface InviteInput {
  email: string;
  name: string;
  roles: Role[];
}

/** 回傳邀請與權杖明文；權杖只在此刻存在，資料庫只存雜湊。 */
export function inviteAccount(
  deps: Deps,
  actor: { providerId: string; accountId: string },
  input: InviteInput,
): Promise<{ invitation: InvitationRow; token: string }> {
  const email = normalizeEmail(input.email);
  const token = newInvitationToken();
  const now = deps.clock.now();
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    if (await emailExists(tx, email)) throw new AccountError('email_taken');
    const invitation = await insertInvitation(tx, {
      providerId: actor.providerId,
      email,
      name: input.name,
      roles: input.roles,
      tokenHash: hashInvitationToken(token),
      invitedBy: actor.accountId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
    });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'account.invited',
      targetType: 'account_invitation',
      targetId: invitation.id,
      before: null,
      after: { email, name: input.name, roles: input.roles },
    });
    return { invitation, token };
  });
}

/** 受邀者以權杖設定密碼並建立帳號；帳號落在邀請它的維保商。email 已被任何維保商使用則整筆回滾。 */
export async function acceptInvitation(deps: Deps, input: { token: string; password: string }): Promise<AccountRow> {
  const found = await findPendingInvitation(deps.sql, hashInvitationToken(input.token), deps.clock.now());
  if (!found) throw new AccountError('invalid_invitation');
  const passwordHash = await hashPassword(input.password);
  const now = deps.clock.now();
  try {
    return await withProvider(deps.sql, found.providerId, async (tx) => {
      const invitation = await lockPendingInvitation(tx, found.invitationId, now);
      if (!invitation) throw new AccountError('invalid_invitation');
      const account = await insertAccount(tx, {
        providerId: found.providerId,
        email: invitation.email,
        name: invitation.name,
        passwordHash,
        roles: invitation.roles,
        createdAt: now,
      });
      await markInvitationAccepted(tx, invitation.id, now);
      await recordOperation(tx, deps.clock, {
        providerId: found.providerId,
        actorAccountId: account.id,
        action: 'account.invitation_accepted',
        targetType: 'account',
        targetId: account.id,
        before: null,
        after: { email: account.email, name: account.name, roles: account.roles },
      });
      return account;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AccountError('email_taken');
    throw error;
  }
}

export function changeRoles(
  deps: Deps,
  actor: { providerId: string; accountId: string },
  targetId: string,
  roles: Role[],
): Promise<AccountRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const target = await lockAccount(tx, targetId);
    if (!target) throw new AccountError('account_not_found');
    if (sameRoles(target.roles, roles)) return target;
    if (isActiveOwner(target) && !roles.includes('owner')) await assertAnotherOwner(tx, target.id);
    const updated = await updateRoles(tx, target.id, roles);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'account.roles_changed',
      targetType: 'account',
      targetId: target.id,
      before: { roles: target.roles },
      after: { roles: updated.roles },
    });
    return updated;
  });
}

/** 停用並讓該帳號所有登入立即失效；已停用則不動作、不重複記錄。 */
export function disableAccount(
  deps: Deps,
  actor: { providerId: string; accountId: string },
  targetId: string,
): Promise<AccountRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const target = await lockAccount(tx, targetId);
    if (!target) throw new AccountError('account_not_found');
    if (target.disabledAt) return target;
    if (isActiveOwner(target)) await assertAnotherOwner(tx, target.id);
    const updated = await markDisabled(tx, target.id, deps.clock.now());
    await revokeSessionsOfAccount(tx, target.id);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'account.disabled',
      targetType: 'account',
      targetId: target.id,
      before: { disabled: false },
      after: { disabled: true },
    });
    return updated;
  });
}

const isActiveOwner = (account: AccountRow) => account.disabledAt === null && account.roles.includes('owner');

// 先鎖住所有啟用中的負責人再數：兩個負責人同時互相停用時，後到的會看到前者的結果而被擋下。
async function assertAnotherOwner(tx: Parameters<typeof lockOtherActiveOwners>[0], targetId: string): Promise<void> {
  if ((await lockOtherActiveOwners(tx, targetId)).length === 0) throw new AccountError('last_owner');
}
