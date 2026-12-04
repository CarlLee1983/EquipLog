import { send } from './api';

export interface EquipmentCategory {
  id: string;
  name: string;
}

export interface Equipment {
  id: string;
  siteId: string;
  categoryId: string;
  brand: string | null;
  model: string | null;
  serialNumber: string | null;
  aliases: string[];
  location: string | null;
  warrantyExpiresOn: string | null;
  photoFileId: string | null;
}

export interface DuplicateWarning {
  code: 'duplicate_brand_model' | 'duplicate_serial';
  equipmentIds: string[];
}

/** 非 2xx 就丟出錯誤碼（API 的 error 欄位），讓畫面顯示。 */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `HTTP ${res.status}`);
}

export async function fetchCategories(): Promise<EquipmentCategory[]> {
  return (await (await ok(await send('GET', '/api/equipment-categories'))).json()).categories;
}

export async function createCategory(name: string): Promise<void> {
  await ok(await send('POST', '/api/equipment-categories', { name }));
}

export async function renameCategory(id: string, name: string): Promise<void> {
  await ok(await send('PATCH', `/api/equipment-categories/${id}`, { name }));
}

export async function deleteCategory(id: string): Promise<void> {
  await ok(await send('DELETE', `/api/equipment-categories/${id}`));
}

export async function fetchEquipment(siteId: string): Promise<Equipment[]> {
  return (await (await ok(await send('GET', `/api/equipment?siteId=${siteId}`))).json()).equipment;
}

/** 建立後回重複提醒；提醒不阻擋建立。 */
export async function createEquipment(body: Record<string, unknown>): Promise<DuplicateWarning[]> {
  return (await (await ok(await send('POST', '/api/equipment', body))).json()).warnings;
}

export async function patchEquipment(id: string, body: Record<string, unknown>): Promise<DuplicateWarning[]> {
  return (await (await ok(await send('PATCH', `/api/equipment/${id}`, body))).json()).warnings;
}

/** 先產生檔案 ID 再上傳，重送同一個 ID 不會產生第二份。回檔案 ID。 */
export async function uploadPhoto(file: File): Promise<string> {
  const id = crypto.randomUUID();
  const res = await fetch(`/api/files/${id}`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': file.type }, body: file });
  await ok(res);
  return id;
}

export async function fetchFileUrl(id: string): Promise<string> {
  return (await (await ok(await send('GET', `/api/files/${id}/url`))).json()).url;
}

export const stickerUrl = (equipmentId: string) => `/api/equipment/${equipmentId}/qr-sticker`;
