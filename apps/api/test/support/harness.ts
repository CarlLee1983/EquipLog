import type { Hono } from 'hono';
import { createApp } from '../../src/app';
import { createSql, type Sql } from '../../src/db/client';
import { hashPassword } from '../../src/modules/auth/password';
import { createProviderWithOwner } from '../../src/modules/providers/service';
import { createS3Storage } from '../../src/storage/object-storage';
import { createTestClock, type TestClock } from './clock';
import { testAdminUrl, testAppUrl, testS3 } from './env';

// 全程序共用兩個連線池：admin（擁有者，建資料與清庫）與 app（非擁有者、受 RLS 約束，API 用的那個）。
let adminSql: Sql | undefined;
let appSql: Sql | undefined;

export function getAdminSql(): Sql {
  return (adminSql ??= createSql(testAdminUrl, { max: 4 }));
}

export function getAppSql(): Sql {
  return (appSql ??= createSql(testAppUrl, { max: 8 }));
}

export interface TestProvider {
  id: string;
  name: string;
}

export interface TestAccount {
  id: string;
  providerId: string;
  email: string;
  name: string;
  password: string;
  roles: string[];
}

export interface TestClient {
  cookie: string | null;
  request(method: string, path: string, body?: unknown): Promise<Response>;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
  /** 以原始位元組送出（檔案上傳）。 */
  upload(method: string, path: string, bytes: Uint8Array, contentType: string): Promise<Response>;
}

export interface Harness {
  app: Hono;
  clock: TestClock;
  /** 擁有者連線（繞過 RLS），只給測試建資料、查驗用。 */
  admin: Sql;
  /** app 角色連線（受 RLS 約束），與 API 實際使用的相同。 */
  sql: Sql;
  /** 建立維保商，連同其負責人帳號（走與管理指令相同的服務）。 */
  createProvider(name?: string): Promise<{ provider: TestProvider; owner: TestAccount }>;
  /** 在既有維保商下加一個帳號。 */
  createAccount(
    provider: TestProvider,
    overrides?: Partial<Pick<TestAccount, 'email' | 'name' | 'password' | 'roles'>>,
  ): Promise<TestAccount>;
  /** 無身分的請求端。 */
  anonymous(): TestClient;
  /** 以帳號的帳密走一次真實登入，之後的請求都帶著登入得到的 cookie。 */
  signIn(account: TestAccount): Promise<TestClient>;
}

const COOKIE_NAME = 'equiplog_session';

function createClient(app: Hono): TestClient {
  const client: TestClient = {
    cookie: null,
    async upload(method, path, bytes, contentType) {
      return send(method, path, bytes, contentType);
    },
    async request(method, path, body) {
      return send(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : 'application/json');
    },
    get: (path) => client.request('GET', path),
    post: (path, body) => client.request('POST', path, body),
  };
  async function send(method: string, path: string, body: string | Uint8Array | undefined, contentType: string | undefined) {
    const headers = new Headers();
    if (client.cookie) headers.set('cookie', client.cookie);
    if (contentType) headers.set('content-type', contentType);
    const res = await app.request(path, { method, headers, body });
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE_NAME}=`));
    if (setCookie) {
      const pair = setCookie.split(';')[0]!;
      client.cookie = pair === `${COOKIE_NAME}=` ? null : pair;
    }
    return res;
  }
  return client;
}

let counter = 0;

export async function createHarness(): Promise<Harness> {
  const admin = getAdminSql();
  const sql = getAppSql();
  const tables = await admin`
    SELECT quote_ident(tablename) AS name FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`;
  if (tables.length > 0) {
    await admin.unsafe(`TRUNCATE ${tables.map((t: { name: string }) => t.name).join(', ')} RESTART IDENTITY CASCADE`);
  }

  const clock = createTestClock();
  const app = createApp({
    sql,
    clock,
    storage: createS3Storage(testS3),
    config: { secureCookie: false, sessionTtlMs: 14 * 24 * 60 * 60 * 1000 },
  });

  const harness: Harness = {
    app,
    clock,
    admin,
    sql,
    async createProvider(name) {
      const n = ++counter;
      name ??= `測試維保商 ${n}`;
      const password = 'owner-password-1';
      const email = `owner${n}@example.test`;
      const { provider, owner } = await createProviderWithOwner(admin, clock, {
        providerName: name,
        ownerEmail: email,
        ownerName: `${name} 負責人`,
        password,
      });
      return {
        provider: { id: provider.id, name: provider.name },
        owner: { id: owner.id, providerId: provider.id, email, name: owner.name, password, roles: owner.roles },
      };
    },
    async createAccount(provider, overrides = {}) {
      const n = ++counter;
      const account: Omit<TestAccount, 'id'> = {
        providerId: provider.id,
        email: overrides.email ?? `user${n}@example.test`,
        name: overrides.name ?? `使用者 ${n}`,
        password: overrides.password ?? 'user-password-1',
        roles: overrides.roles ?? ['counter'],
      };
      const hash = await hashPassword(account.password);
      const [row] = await admin`
        INSERT INTO accounts (provider_id, email, name, password_hash, roles, created_at)
        VALUES (${provider.id}, ${account.email}, ${account.name}, ${hash}, ${admin.array(account.roles, 'TEXT')}, ${clock.now()})
        RETURNING id`;
      return { id: row.id as string, ...account };
    },
    anonymous: () => createClient(app),
    async signIn(account) {
      const client = createClient(app);
      const res = await client.post('/api/auth/login', { email: account.email, password: account.password });
      if (res.status !== 200) throw new Error(`測試登入失敗：${res.status} ${await res.text()}`);
      return client;
    },
  };
  return harness;
}
