import type { S3Config } from './storage/object-storage';

export interface AppConfig {
  port: number;
  /** app 角色連線（非擁有者、受 RLS 約束），API 執行期使用。 */
  databaseUrl: string;
  /** 擁有者連線，只給 migration 與管理指令使用。 */
  databaseAdminUrl: string;
  appDbPassword: string;
  secureCookie: boolean;
  sessionTtlMs: number;
  s3: S3Config;
}

// 開發預設值對應 compose.yaml（埠 55432）；production 沒給就直接失敗，不退回預設密碼。
const DEV_DEFAULTS = {
  DATABASE_URL: 'postgres://equiplog_app:equiplog_app_dev@127.0.0.1:55432/equiplog',
  DATABASE_ADMIN_URL: 'postgres://equiplog:equiplog_dev@127.0.0.1:55432/equiplog',
  APP_DB_PASSWORD: 'equiplog_app_dev',
  S3_ENDPOINT: 'http://127.0.0.1:59000',
  S3_BUCKET: 'equiplog',
  S3_ACCESS_KEY: 'equiplog',
  S3_SECRET_KEY: 'equiplog_dev_secret',
} as const;

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const production = env.NODE_ENV === 'production';
  const read = (key: keyof typeof DEV_DEFAULTS): string => {
    const value = env[key];
    if (value) return value;
    if (production) throw new Error(`production 必須設定環境變數 ${key}`);
    return DEV_DEFAULTS[key];
  };
  const s3Endpoint = read('S3_ENDPOINT');
  return {
    port: Number(env.PORT ?? 58080),
    databaseUrl: read('DATABASE_URL'),
    databaseAdminUrl: read('DATABASE_ADMIN_URL'),
    appDbPassword: read('APP_DB_PASSWORD'),
    secureCookie: production,
    sessionTtlMs: 14 * 24 * 60 * 60 * 1000,
    s3: {
      endpoint: s3Endpoint,
      // 簽名網址給瀏覽器用，內部端點（容器名稱）它連不到；沒另外設定時兩者相同。
      publicEndpoint: env.S3_PUBLIC_ENDPOINT || s3Endpoint,
      bucket: read('S3_BUCKET'),
      accessKey: read('S3_ACCESS_KEY'),
      secretKey: read('S3_SECRET_KEY'),
    },
  };
}
