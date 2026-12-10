import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { ref } from 'vue';

// 技師離線草稿：每份草稿是依序送出的步驟（建立到場、檢查、用料、工時、結束），每個步驟自帶請求識別碼，
// 重送同一步驟伺服器只會寫一筆。照片（Blob）與草稿放在同一個 IndexedDB，以檔案 ID 冪等上傳。

export interface VisitStep {
  kind: 'visit';
  startedAt: string;
  assistantTechnicianIds: string[];
}
export interface InspectionStep {
  kind: 'inspection';
  equipmentId: string;
  observation: string;
  photoIds: string[];
}
export interface PartStep {
  kind: 'part';
  equipmentId: string;
  name: string;
  quantity: number;
  unit: string | null;
}
export interface LaborStep {
  kind: 'labor';
  equipmentId: string;
  accountId: string;
  hours: number;
}
export interface EndStep {
  kind: 'end';
  endedAt: string;
}
export type StepBody = VisitStep | InspectionStep | PartStep | LaborStep | EndStep;
/** 畫面送進來的紀錄；檢查的照片 ID 在寫入草稿時才產生。 */
export type Entry = Omit<InspectionStep, 'photoIds'> | PartStep | LaborStep | EndStep;

export interface Step {
  requestId: string;
  body: StepBody;
  done: boolean;
}

export interface Draft {
  id: string;
  accountId: string;
  workOrderId: string;
  workOrderNumber: number;
  siteName: string;
  /** 到場建立成功（或草稿一開始就掛在既有到場上）之後才有值。 */
  visitId: string | null;
  steps: Step[];
  createdAt: string;
  /** 伺服器拒絕（4xx）的原因；重送成功或放棄草稿才會清掉。 */
  error: string | null;
}

export interface DraftPhoto {
  id: string;
  draftId: string;
  blob: Blob;
  uploaded: boolean;
}

interface Schema extends DBSchema {
  drafts: { key: string; value: Draft; indexes: { accountId: string } };
  photos: { key: string; value: DraftPhoto; indexes: { draftId: string } };
  cache: { key: string; value: unknown };
}

export const DB_NAME = 'equiplog-offline';
let opened: Promise<IDBPDatabase<Schema>> | null = null;

function db(): Promise<IDBPDatabase<Schema>> {
  opened ??= openDB<Schema>(DB_NAME, 1, {
    upgrade(database) {
      database.createObjectStore('drafts', { keyPath: 'id' }).createIndex('accountId', 'accountId');
      database.createObjectStore('photos', { keyPath: 'id' }).createIndex('draftId', 'draftId');
      database.createObjectStore('cache');
    },
    // 登出要刪資料庫時，其他分頁的連線讓路。
    blocking() {
      void opened?.then((database) => database.close());
      opened = null;
    },
  });
  return opened;
}

/** 草稿有任何變動就加一，畫面監看它重讀。 */
export const draftsVersion = ref(0);
const changed = () => {
  draftsVersion.value += 1;
};

export async function listDrafts(accountId: string): Promise<Draft[]> {
  const drafts = await (await db()).getAllFromIndex('drafts', 'accountId', accountId);
  return drafts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function getDraft(id: string): Promise<Draft | undefined> {
  return (await db()).get('drafts', id);
}

export async function createDraft(
  accountId: string,
  workOrder: { id: string; number: number; siteName: string },
  start: { visitId: string; steps?: undefined } | { visitId?: undefined; steps: VisitStep[] },
): Promise<Draft> {
  const draft: Draft = {
    id: crypto.randomUUID(),
    accountId,
    workOrderId: workOrder.id,
    workOrderNumber: workOrder.number,
    siteName: workOrder.siteName,
    visitId: start.visitId ?? null,
    steps: (start.steps ?? []).map((body) => ({ requestId: crypto.randomUUID(), body, done: false })),
    createdAt: new Date().toISOString(),
    error: null,
  };
  await (await db()).put('drafts', draft);
  changed();
  return draft;
}

/** 在草稿尾端加一個步驟；檢查的照片與步驟在同一個交易寫入，不會有「草稿在、照片丟」。 */
export async function addStep(draftId: string, entry: Entry, files: Blob[] = []): Promise<void> {
  const tx = (await db()).transaction(['drafts', 'photos'], 'readwrite');
  const draft = await tx.objectStore('drafts').get(draftId);
  if (!draft) throw new Error('草稿已不存在');
  let body: StepBody;
  if (entry.kind === 'inspection') {
    const photoIds = files.map(() => crypto.randomUUID());
    for (const [index, blob] of files.entries()) {
      await tx.objectStore('photos').put({ id: photoIds[index]!, draftId, blob, uploaded: false });
    }
    body = { ...entry, photoIds };
  } else {
    body = entry;
  }
  draft.steps.push({ requestId: crypto.randomUUID(), body, done: false });
  await tx.objectStore('drafts').put(draft);
  await tx.done;
  changed();
}

/** 在單一交易內讀出草稿、修改、寫回；送出中使用者新增的步驟不會被覆寫。草稿已不存在就略過。 */
export async function updateDraft(id: string, change: (draft: Draft) => void): Promise<void> {
  const tx = (await db()).transaction('drafts', 'readwrite');
  const draft = await tx.store.get(id);
  if (draft) {
    change(draft);
    await tx.store.put(draft);
  }
  await tx.done;
  changed();
}

export async function deleteDraft(id: string): Promise<void> {
  const tx = (await db()).transaction(['drafts', 'photos'], 'readwrite');
  await tx.objectStore('drafts').delete(id);
  for (const key of await tx.objectStore('photos').index('draftId').getAllKeys(id)) await tx.objectStore('photos').delete(key);
  await tx.done;
  changed();
}

export async function getPhoto(id: string): Promise<DraftPhoto | undefined> {
  return (await db()).get('photos', id);
}

export async function markPhotoUploaded(id: string): Promise<void> {
  const tx = (await db()).transaction('photos', 'readwrite');
  const photo = await tx.store.get(id);
  if (photo) await tx.store.put({ ...photo, uploaded: true });
  await tx.done;
}

export async function deletePhotos(ids: string[]): Promise<void> {
  const tx = (await db()).transaction('photos', 'readwrite');
  for (const id of ids) await tx.store.delete(id);
  await tx.done;
}

export async function cachePut(key: string, value: unknown): Promise<void> {
  await (await db()).put('cache', value, key);
}

export async function cacheGet<T>(key: string): Promise<T | undefined> {
  return (await (await db()).get('cache', key)) as T | undefined;
}

/** 登出清資料用：關閉連線後刪掉整個資料庫。 */
export async function deleteLocalDatabase(): Promise<void> {
  if (opened) {
    (await opened).close();
    opened = null;
  }
  await deleteDB(DB_NAME);
  changed();
}
