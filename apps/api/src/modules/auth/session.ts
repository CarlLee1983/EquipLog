import { randomBytes } from 'node:crypto';

export const SESSION_COOKIE = 'equiplog_session';

export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

// 資料庫只存雜湊：資料庫外洩時，session 不能直接被拿去用。
export function hashSessionToken(token: string): string {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex');
}
