import { SQL } from 'bun';

export type Sql = SQL;
export type Tx = Bun.TransactionSQL;

export function createSql(url: string, options: { max?: number } = {}): Sql {
  return new SQL(url, { max: options.max ?? 10 });
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof SQL.PostgresError && error.errno === '23505';
}

export function isExclusionViolation(error: unknown): boolean {
  return error instanceof SQL.PostgresError && error.errno === '23P01';
}

export function isCheckViolation(error: unknown): boolean {
  return error instanceof SQL.PostgresError && error.errno === '23514';
}

export function isForeignKeyViolation(error: unknown): boolean {
  return error instanceof SQL.PostgresError && error.errno === '23503';
}
