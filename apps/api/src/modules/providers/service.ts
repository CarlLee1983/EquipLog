import type { Clock } from '../../clock';
import type { Sql } from '../../db/client';
import { isUniqueViolation } from '../../db/client';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../auth/password';
import { normalizeEmail } from '../auth/service';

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
      const [provider] = await tx`
        INSERT INTO providers (name, created_at) VALUES (${input.providerName}, ${now}) RETURNING id, name`;
      const [owner] = await tx`
        INSERT INTO accounts (provider_id, email, name, password_hash, roles, created_at)
        VALUES (${provider.id}, ${email}, ${input.ownerName}, ${passwordHash}, ${tx.array(['owner'], 'TEXT')}, ${now})
        RETURNING id, email, name, roles`;
      return { provider, owner };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new EmailTakenError(email);
    throw error;
  }
}
