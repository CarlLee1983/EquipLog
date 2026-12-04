import type { Clock } from '../../clock';
import type { Sql } from '../../db/client';
import { isUniqueViolation } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../auth/password';
import { normalizeEmail, type AuthDeps } from '../auth/service';
import { findCurrentProvider, insertOwnerAccount, insertProvider } from './repository';

export { getReworkWindowDays } from './repository';

export class EmailTakenError extends Error {
  constructor(email: string) {
    super(`email 已被使用：${email}`);
  }
}

export interface CreateProviderInput {
  providerName: string;
  ownerEmail: string;
  ownerName: string;
  password: string;
}

/** 目前登入者所屬的維保商；同時示範「經 withProvider、不加任何 WHERE」的 RLS 讀法。 */
export function getCurrentProvider(deps: Pick<AuthDeps, 'sql'>, providerId: string): Promise<{ id: string; name: string }> {
  return withProvider(deps.sql, providerId, (tx) => findCurrentProvider(tx));
}

/** 以擁有者連線（繞過 RLS）建立維保商與其第一個負責人帳號；管理指令與測試輔助共用。 */
export async function createProviderWithOwner(
  admin: Sql,
  clock: Clock,
  input: CreateProviderInput,
): Promise<{
  provider: { id: string; name: string };
  owner: { id: string; email: string; name: string; roles: string[] };
}> {
  if (input.password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`密碼至少 ${MIN_PASSWORD_LENGTH} 個字元`);
  }
  const email = normalizeEmail(input.ownerEmail);
  const passwordHash = await hashPassword(input.password);
  const now = clock.now();
  try {
    return await admin.begin(async (tx) => {
      const provider = await insertProvider(tx, input.providerName, now);
      const owner = await insertOwnerAccount(tx, { providerId: provider.id, email, name: input.ownerName, passwordHash, createdAt: now });
      return { provider, owner };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new EmailTakenError(email);
    throw error;
  }
}
