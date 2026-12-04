import type { Clock } from '../../clock';
import type { Sql, Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { verifyAgainstDummy, verifyPassword } from './password';
import {
  deleteSession,
  deleteSessionsOfAccount,
  findLoginCandidate,
  insertSession,
  loadIdentity,
  resolveSession,
  type AccountView,
  type ProviderView,
} from './repository';
import { hashSessionToken, newSessionToken } from './session';

export interface Identity {
  account: AccountView;
  provider: ProviderView;
}

export interface AuthDeps {
  sql: Sql;
  clock: Clock;
  sessionTtlMs: number;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** 成功回傳 session token（明文只在此刻存在，資料庫只存雜湊）與身分；帳密不符回 null。 */
export async function login(
  deps: AuthDeps,
  input: { email: string; password: string },
): Promise<{ token: string; identity: Identity } | null> {
  const candidate = await findLoginCandidate(deps.sql, normalizeEmail(input.email));
  if (!candidate) {
    await verifyAgainstDummy(input.password);
    return null;
  }
  if (!(await verifyPassword(input.password, candidate.passwordHash))) return null;

  const token = newSessionToken();
  const now = deps.clock.now();
  return withProvider(deps.sql, candidate.providerId, async (tx) => {
    await insertSession(tx, {
      tokenHash: hashSessionToken(token),
      accountId: candidate.accountId,
      providerId: candidate.providerId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + deps.sessionTtlMs),
    });
    const identity = await loadIdentity(tx, candidate.accountId);
    return identity ? { token, identity } : null;
  });
}

export async function authenticate(
  deps: AuthDeps,
  token: string,
): Promise<(Identity & { providerId: string }) | null> {
  const session = await resolveSession(deps.sql, hashSessionToken(token), deps.clock.now());
  if (!session) return null;
  const identity = await withProvider(deps.sql, session.providerId, (tx) => loadIdentity(tx, session.accountId));
  return identity ? { ...identity, providerId: session.providerId } : null;
}

/** 停用帳號時讓它所有登入立即失效；必須在 withProvider 交易內呼叫。 */
export function revokeSessionsOfAccount(tx: Tx, accountId: string): Promise<void> {
  return deleteSessionsOfAccount(tx, accountId);
}

export async function logout(deps: AuthDeps, token: string): Promise<void> {
  const session = await resolveSession(deps.sql, hashSessionToken(token), deps.clock.now());
  if (!session) return;
  await withProvider(deps.sql, session.providerId, (tx) => deleteSession(tx, hashSessionToken(token)));
}
