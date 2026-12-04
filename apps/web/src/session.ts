import { ref } from 'vue';
import { fetchMe, login as apiLogin, logout as apiLogout, type Identity } from './api';
import { clearLocalData, isNetworkError } from './offline/local-data';

export const identity = ref<Identity | null>(null);
let loaded = false;

// 離線時沒辦法問伺服器「我是誰」；用最近一次連線取得的身分讓技師頁照常開啟（API 仍以 cookie 為準）。登出時隨 clearLocalData 清掉。
const IDENTITY_KEY = 'equiplog.identity';
const remember = (value: Identity | null) => {
  if (value) localStorage.setItem(IDENTITY_KEY, JSON.stringify(value));
  else localStorage.removeItem(IDENTITY_KEY);
};
const recall = (): Identity | null => {
  const raw = localStorage.getItem(IDENTITY_KEY);
  return raw ? (JSON.parse(raw) as Identity) : null;
};

export async function ensureSessionLoaded(): Promise<void> {
  if (loaded) return;
  try {
    identity.value = await fetchMe();
    remember(identity.value);
  } catch (error) {
    if (!isNetworkError(error)) throw error;
    identity.value = recall();
  }
  loaded = true;
}

export async function signIn(email: string, password: string): Promise<boolean> {
  const result = await apiLogin(email, password);
  identity.value = result;
  remember(result);
  loaded = true;
  return result !== null;
}

/** 需要連線：伺服器端的登入狀態要一併結束，離線時丟出網路錯誤、什麼都不清。成功後清掉這支手機上的本機資料。 */
export async function signOut(): Promise<void> {
  await apiLogout();
  identity.value = null;
  await clearLocalData();
}
