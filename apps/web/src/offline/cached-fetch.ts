import { identity } from '../session';
import { isNetworkError } from './local-data';
import { cacheGet, cachePut } from './store';

/** 連得上就取最新並存起來；連不上（請求失敗）才用上次存的，沒有存過就把原錯誤丟出去。 */
export async function cachedFetch<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const cacheKey = `${identity.value?.account.id ?? ''}:${key}`;
  try {
    const fresh = await fetcher();
    await cachePut(cacheKey, fresh);
    return fresh;
  } catch (error) {
    if (!isNetworkError(error)) throw error;
    const cached = await cacheGet<T>(cacheKey);
    if (cached === undefined) throw error;
    return cached;
  }
}
