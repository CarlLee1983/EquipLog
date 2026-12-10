import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { MAX_FILE_BYTES, SIGNED_URL_TTL_SECONDS } from './service';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
const OTHER_PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
const newId = () => crypto.randomUUID();
const json = (res: Response): Promise<any> => res.json();

async function counterOf(provider: { id: string; name: string }): Promise<TestClient> {
  return h.signIn(await h.createAccount(provider, { roles: ['counter'] }));
}

const upload = (client: TestClient, id: string, bytes = PHOTO, type = 'image/jpeg') =>
  client.upload('PUT', `/api/files/${id}`, bytes, type);

describe('檔案上傳（以檔案 ID 冪等）', () => {
  test('上傳成功回 201 與檔案資料；同一個 ID 以相同內容重送回 200，只有一筆紀錄', async () => {
    const a = await h.createProvider('A 冷凍');
    const counter = await counterOf(a.provider);
    const id = newId();

    const first = await upload(counter, id);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ file: { id, contentType: 'image/jpeg', sizeBytes: PHOTO.length } });

    const again = await upload(counter, id);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ file: { id, contentType: 'image/jpeg', sizeBytes: PHOTO.length } });
    expect(await h.admin`SELECT id FROM files`).toHaveLength(1);
  });

  test('同一個 ID 送不同內容回 409，原內容不變', async () => {
    const a = await h.createProvider();
    const counter = await counterOf(a.provider);
    const id = newId();
    await upload(counter, id);

    const res = await upload(counter, id, OTHER_PHOTO);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'file_conflict' });
    const url = (await json(await counter.get(`/api/files/${id}/url`))).url;
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(PHOTO);
  });

  test('不支援的類型回 415、空內容回 400、超過上限回 413、ID 不是 UUID 回 400、沒登入回 401', async () => {
    const a = await h.createProvider();
    const counter = await counterOf(a.provider);

    expect((await upload(counter, newId(), PHOTO, 'text/html')).status).toBe(415);
    expect((await upload(counter, newId(), new Uint8Array())).status).toBe(400);
    expect((await upload(counter, newId(), new Uint8Array(MAX_FILE_BYTES + 1))).status).toBe(413);
    expect((await upload(counter, 'not-a-uuid')).status).toBe(400);
    expect((await upload(h.anonymous(), newId())).status).toBe(401);
    expect(await h.admin`SELECT id FROM files`).toHaveLength(0);
  });

  test('對帳人員不能上傳；技師可以（現場拍照）', async () => {
    const a = await h.createProvider();
    const reconciler = await h.signIn(await h.createAccount(a.provider, { roles: ['reconciler'] }));
    const technician = await h.signIn(await h.createAccount(a.provider, { roles: ['technician'] }));

    expect((await upload(reconciler, newId())).status).toBe(403);
    expect((await upload(technician, newId())).status).toBe(201);
  });
});

describe('簽名下載網址', () => {
  test('登入者取得短效簽名網址，用網址能下載到原內容與類型；到期時間來自注入時鐘', async () => {
    const a = await h.createProvider();
    const counter = await counterOf(a.provider);
    const id = newId();
    await upload(counter, id);

    const res = await counter.get(`/api/files/${id}/url`);

    expect(res.status).toBe(200);
    const { url, expiresAt } = await json(res);
    expect(expiresAt).toBe(new Date(h.clock.now().getTime() + SIGNED_URL_TTL_SECONDS * 1000).toISOString());
    expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe(String(SIGNED_URL_TTL_SECONDS));
    const download = await fetch(url);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(PHOTO);
  });

  test('沒有簽名的物件網址讀不到（儲存桶不開放匿名讀取）', async () => {
    const a = await h.createProvider();
    const counter = await counterOf(a.provider);
    const id = newId();
    await upload(counter, id);
    const signed = new URL((await json(await counter.get(`/api/files/${id}/url`))).url);

    const bare = await fetch(`${signed.origin}${signed.pathname}`);
    expect(bare.status).toBe(403);
    const tampered = new URL(signed);
    tampered.searchParams.set('X-Amz-Signature', '0'.repeat(64));
    expect((await fetch(tampered)).status).toBe(403);
  });

  test('B 維保商的帳號拿不到 A 的照片簽名網址，與猜一個不存在的 ID 得到同樣的 404', async () => {
    const a = await h.createProvider('A 冷凍');
    const b = await h.createProvider('B 冷凍');
    const aCounter = await counterOf(a.provider);
    const bCounter = await counterOf(b.provider);
    const id = newId();
    await upload(aCounter, id);

    const stolen = await bCounter.get(`/api/files/${id}/url`);
    const guessed = await bCounter.get(`/api/files/${newId()}/url`);

    expect(stolen.status).toBe(404);
    expect(await stolen.json()).toEqual({ error: 'file_not_found' });
    expect(guessed.status).toBe(404);
    expect(await guessed.json()).toEqual({ error: 'file_not_found' });
  });

  test('B 維保商用 A 已用的檔案 ID 上傳回 409，A 的檔案不受影響', async () => {
    const a = await h.createProvider('A 冷凍');
    const b = await h.createProvider('B 冷凍');
    const aCounter = await counterOf(a.provider);
    const bCounter = await counterOf(b.provider);
    const id = newId();
    await upload(aCounter, id);

    const res = await upload(bCounter, id, OTHER_PHOTO);

    expect(res.status).toBe(409);
    const url = (await json(await aCounter.get(`/api/files/${id}/url`))).url;
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(PHOTO);
  });

  test('沒登入拿不到簽名網址', async () => {
    expect((await h.anonymous().get(`/api/files/${newId()}/url`)).status).toBe(401);
  });

  test('物件路徑以維保商 ID 開頭', async () => {
    const a = await h.createProvider();
    const counter = await counterOf(a.provider);
    const id = newId();
    await upload(counter, id);

    const { url } = await json(await counter.get(`/api/files/${id}/url`));

    expect(new URL(url).pathname.endsWith(`/${a.provider.id}/files/${id}`)).toBe(true);
  });
});
