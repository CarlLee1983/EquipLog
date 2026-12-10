import { deleteLocalDatabase } from './store';

/** 網路不通時 fetch 會丟 TypeError（以請求成敗判定連線，不看 navigator.onLine）。 */
export const isNetworkError = (error: unknown): boolean => error instanceof TypeError;

/** 已加到主畫面（獨立視窗模式）；iOS Safari 另用 navigator.standalone。 */
export function isInstalled(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** 已安裝才要求持久儲存（WebKit 依是否為主畫面 web app 決定）；不保證核准，草稿仍要盡快送出。 */
export async function requestPersistentStorage(): Promise<boolean> {
  return isInstalled() && navigator.storage?.persist ? navigator.storage.persist() : false;
}

/** 登出時清掉這支手機上的本機資料：IndexedDB（草稿、待傳照片、快取）、Cache Storage、Service Worker 註冊與 Web Storage。 */
export async function clearLocalData(): Promise<void> {
  await deleteLocalDatabase();
  if ('caches' in globalThis) await Promise.all((await caches.keys()).map((name) => caches.delete(name)));
  if ('serviceWorker' in navigator) await Promise.all((await navigator.serviceWorker.getRegistrations()).map((registration) => registration.unregister()));
  localStorage.clear();
  sessionStorage.clear();
}
