import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';

// 每個 worktree 用自己的資料庫（名稱由 worktree 路徑決定），共用同一個 Postgres 容器。
// 可用 TEST_DB_NAME 覆寫；其餘連線資訊對應 compose.yaml 的預設值。
const repoRoot = resolve(import.meta.dir, '../../../..');
const worktreeSlug = basename(repoRoot).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 30);
const worktreeHash = createHash('sha1').update(repoRoot).digest('hex').slice(0, 8);

const host = process.env.TEST_PG_HOST ?? '127.0.0.1';
const port = process.env.TEST_PG_PORT ?? process.env.PG_PORT ?? '55432';
const adminPassword = process.env.PG_ADMIN_PASSWORD ?? 'equiplog_dev';
const appPassword = process.env.APP_DB_PASSWORD ?? 'equiplog_app_dev';

export const testDbName = process.env.TEST_DB_NAME ?? `equiplog_test_${worktreeSlug}_${worktreeHash}`;
export const maintenanceUrl = `postgres://equiplog:${adminPassword}@${host}:${port}/postgres`;
export const testAdminUrl = `postgres://equiplog:${adminPassword}@${host}:${port}/${testDbName}`;
export const testAppUrl = `postgres://equiplog_app:${appPassword}@${host}:${port}/${testDbName}`;
export const testAppPassword = appPassword;

// MinIO：所有 worktree 共用同一個桶；物件路徑以維保商 ID 開頭，測試的維保商 ID 每次都是新的，不會互撞。
const s3Endpoint = `http://127.0.0.1:${process.env.MINIO_PORT ?? '59000'}`;
export const testS3 = {
  endpoint: s3Endpoint,
  publicEndpoint: s3Endpoint,
  bucket: process.env.S3_BUCKET ?? 'equiplog',
  accessKey: process.env.MINIO_ROOT_USER ?? 'equiplog',
  secretKey: process.env.MINIO_ROOT_PASSWORD ?? 'equiplog_dev_secret',
};
