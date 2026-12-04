import { ref } from 'vue';
import { fetchMe, login as apiLogin, logout as apiLogout, type Identity } from './api';

export const identity = ref<Identity | null>(null);
let loaded = false;

export async function ensureSessionLoaded(): Promise<void> {
  if (loaded) return;
  identity.value = await fetchMe();
  loaded = true;
}

export async function signIn(email: string, password: string): Promise<boolean> {
  const result = await apiLogin(email, password);
  identity.value = result;
  loaded = true;
  return result !== null;
}

export async function signOut(): Promise<void> {
  await apiLogout();
  identity.value = null;
}
