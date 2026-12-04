import type { Sql, Tx } from './client';

/**
 * 在單一交易內以指定維保商執行（RLS 的 app.provider_id 以交易為界，結束即清除）。
 * 所有讀寫維保商資料的程式都必須經過這裡，不得直接對連線池下查詢。
 */
export function withProvider<T>(sql: Sql, providerId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.provider_id', ${providerId}, true)`;
    return fn(tx);
  });
}
