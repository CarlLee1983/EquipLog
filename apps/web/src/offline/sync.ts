import { reactive } from 'vue';
import { send } from '../api';
import { identity } from '../session';
import {
  deletePhotos,
  deleteDraft,
  getDraft,
  getPhoto,
  listDrafts,
  markPhotoUploaded,
  updateDraft,
  type Draft,
  type Step,
} from './store';

// 重送：iOS 沒有背景同步，所以只在前景的四個時機送（App 啟動、回到前景、online 事件、手動「立即重送」）。
// 連線與否以請求成敗判定；每個步驟用自己的請求識別碼，重送不會多一筆。

export type ResendOutcome = 'idle' | 'ok' | 'offline' | 'unauthorized' | 'retry';

export const resendState = reactive<{ running: boolean; outcome: ResendOutcome; lastAt: string | null }>({
  running: false,
  outcome: 'idle',
  lastAt: null,
});

type Attempt = { ok: true; body: any } | { ok: false; outcome: 'offline' | 'unauthorized' | 'retry' } | { ok: false; outcome: 'rejected'; error: string };

async function attempt(run: () => Promise<Response>): Promise<Attempt> {
  let res: Response;
  try {
    res = await run();
  } catch {
    return { ok: false, outcome: 'offline' };
  }
  if (res.ok) return { ok: true, body: await res.json().catch(() => null) };
  if (res.status === 401) return { ok: false, outcome: 'unauthorized' };
  if (res.status >= 500 || res.status === 408 || res.status === 429) return { ok: false, outcome: 'retry' };
  const body = await res.json().catch(() => null);
  return { ok: false, outcome: 'rejected', error: body?.error ?? `HTTP ${res.status}` };
}

const rejected = (error: string): Attempt => ({ ok: false, outcome: 'rejected', error });

/** 先把這個步驟的照片以檔案 ID 冪等上傳（已上傳過的略過），全部成功才回 ok。 */
async function uploadPhotos(photoIds: string[]): Promise<Attempt> {
  for (const id of photoIds) {
    const photo = await getPhoto(id);
    if (!photo) return rejected('photo_missing');
    if (photo.uploaded) continue;
    const result = await attempt(() =>
      fetch(`/api/files/${id}`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': photo.blob.type }, body: photo.blob }),
    );
    if (!result.ok) return result;
    await markPhotoUploaded(id);
  }
  return { ok: true, body: null };
}

async function sendStep(draft: Draft, step: Step): Promise<Attempt> {
  const { body } = step;
  if (body.kind === 'visit') {
    const result = await attempt(() =>
      send('POST', `/api/work-orders/${draft.workOrderId}/visits`, {
        startedAt: body.startedAt,
        assistantTechnicianIds: body.assistantTechnicianIds,
        clientRequestId: step.requestId,
      }),
    );
    // 200 但不是我們的 JSON（例如網路閘道頁）：當作還沒送到。
    return result.ok && typeof result.body?.visit?.id !== 'string' ? { ok: false, outcome: 'retry' } : result;
  }
  if (draft.visitId === null) return rejected('visit_missing');
  const visitPath = `/api/visits/${draft.visitId}`;
  switch (body.kind) {
    case 'inspection': {
      const uploaded = await uploadPhotos(body.photoIds);
      if (!uploaded.ok) return uploaded;
      return attempt(() =>
        send('POST', `${visitPath}/inspections`, {
          equipmentId: body.equipmentId,
          observation: body.observation,
          photoFileIds: body.photoIds,
          clientRequestId: step.requestId,
        }),
      );
    }
    case 'part':
      return attempt(() =>
        send('POST', `${visitPath}/parts`, {
          equipmentId: body.equipmentId,
          name: body.name,
          quantity: body.quantity,
          unit: body.unit,
          clientRequestId: step.requestId,
        }),
      );
    case 'labor':
      return attempt(() => send('PUT', `${visitPath}/labor`, { equipmentId: body.equipmentId, accountId: body.accountId, hours: body.hours }));
    case 'end':
      return attempt(() => send('PATCH', visitPath, { endedAt: body.endedAt }));
  }
}

type DraftOutcome = 'done' | 'rejected' | 'offline' | 'unauthorized' | 'retry';

/** 依序送出草稿尚未送達的步驟；每次都重讀草稿，送出期間使用者新增的步驟也會接著送。 */
async function sendDraft(id: string): Promise<DraftOutcome> {
  await updateDraft(id, (draft) => {
    draft.error = null;
  });
  for (;;) {
    const draft = await getDraft(id);
    if (!draft) return 'done';
    const step = draft.steps.find((candidate) => !candidate.done);
    if (!step) {
      await deleteDraft(id);
      return 'done';
    }
    const result = await sendStep(draft, step);
    if (!result.ok) {
      if (result.outcome !== 'rejected') return result.outcome;
      await updateDraft(id, (current) => {
        current.error = result.error;
      });
      return 'rejected';
    }
    await updateDraft(id, (current) => {
      current.steps.find((candidate) => candidate.requestId === step.requestId)!.done = true;
      if (step.body.kind === 'visit') current.visitId = result.body.visit.id;
    });
    if (step.body.kind === 'inspection') await deletePhotos(step.body.photoIds);
  }
}

let inFlight: Promise<ResendOutcome> | null = null;

/** 立即重送目前登入者的草稿；已有一輪在送就接上同一輪。 */
export function resendNow(): Promise<ResendOutcome> {
  inFlight ??= run().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function run(): Promise<ResendOutcome> {
  const accountId = identity.value?.account.id;
  if (!accountId) return 'idle';
  resendState.running = true;
  try {
    const drafts = await listDrafts(accountId);
    let outcome: ResendOutcome = drafts.length === 0 ? 'idle' : 'ok';
    for (const draft of drafts) {
      const result = await sendDraft(draft.id);
      if (result === 'offline' || result === 'unauthorized' || result === 'retry') {
        outcome = result;
        break;
      }
    }
    resendState.outcome = outcome;
    return outcome;
  } finally {
    resendState.running = false;
    resendState.lastAt = new Date().toISOString();
  }
}

/** App 啟動送一次，之後回到前景與 online 事件各送一次；回傳解除監聽的函式。 */
export function startAutoResend(): () => void {
  const trigger = () => void resendNow();
  const onVisible = () => {
    if (document.visibilityState === 'visible') trigger();
  };
  window.addEventListener('online', trigger);
  document.addEventListener('visibilitychange', onVisible);
  trigger();
  return () => {
    window.removeEventListener('online', trigger);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
