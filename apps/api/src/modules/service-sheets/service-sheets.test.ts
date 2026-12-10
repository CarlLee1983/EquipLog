import { beforeEach, describe, expect, test } from 'bun:test';
import { extractText, getDocumentProxy } from 'unpdf';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { authorize, laborLine, partLine, putQuote } from '../../../test/support/billing-fixtures';
import { recordInspection, recordLabor, recordPart, seedVisitScenario, startVisit } from '../../../test/support/visit-fixtures';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const jsonOf = (res: Response): Promise<any> => res.json();

// 1x1 透明 PNG：簽名圖檔只需要是 files 模組接受的圖片。
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==')
    .split('')
    .map((c) => c.charCodeAt(0)),
);

const signer = { name: '王小姐', phone: '0912-111-222', role: '店長' };

async function freeze(tech: TestClient, workOrderId: string): Promise<any> {
  const res = await tech.post(`/api/work-orders/${workOrderId}/service-sheets`, {});
  expect([200, 201]).toContain(res.status);
  return (await jsonOf(res)).serviceSheet;
}

async function sign(tech: TestClient, sheet: { id: string; contentHash: string }, extra: Record<string, unknown> = {}): Promise<any> {
  const res = await tech.post(`/api/service-sheets/${sheet.id}/sign`, { contentHash: sheet.contentHash, signer, ...extra });
  if (res.status !== 200) throw new Error(`測試簽收失敗：${res.status} ${await res.text()}`);
  return (await jsonOf(res)).serviceSheet;
}

async function pdfBytes(client: TestClient, sheetId: string): Promise<Uint8Array> {
  const res = await client.get(`/api/service-sheets/${sheetId}/pdf`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/pdf');
  return new Uint8Array(await res.arrayBuffer());
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const { text } = await extractText(await getDocumentProxy(bytes.slice()), { mergePages: true });
  return text;
}

describe('兩次到場留下兩個簽收版本', () => {
  test('第一次待料、第二次完修：各簽一版，PDF 內容各自對應當時，補印舊版不變', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    const firstVisit = await startVisit(s.lead, wo.id);
    await recordInspection(s.lead, firstVisit.id, s.bigFridge.id, '壓縮機異音需更換');
    await recordLabor(s.lead, firstVisit.id, s.bigFridge.id, s.technicianAccount.id, 1.5);

    const v1Draft = await freeze(s.lead, wo.id);
    expect(v1Draft).toMatchObject({ versionNo: 1, signed: null });
    const v1 = await sign(s.lead, v1Draft);
    expect(v1.signed).toMatchObject({ signer, signatureFileId: null, signedBy: s.technicianAccount.id });
    expect(v1.signed.signedAt).toBe(h.clock.now().toISOString());

    h.clock.advance(7 * 24 * 60 * 60 * 1000);
    const secondVisit = await startVisit(s.lead, wo.id, '2026-01-12T10:00:00+08:00', '2026-01-12T12:00:00+08:00');
    await recordPart(s.lead, secondVisit.id, s.bigFridge.id, '壓縮機 RC-200', 1);
    await recordLabor(s.lead, secondVisit.id, s.bigFridge.id, s.technicianAccount.id, 2);
    const v2Draft = await freeze(s.lead, wo.id);
    expect(v2Draft.versionNo).toBe(2);
    const v2 = await sign(s.lead, v2Draft);

    const { serviceSheets } = await jsonOf(await s.counter.get(`/api/work-orders/${wo.id}/service-sheets`));
    expect(serviceSheets.map((sheet: any) => [sheet.versionNo, sheet.signed !== null])).toEqual([[1, true], [2, true]]);
    expect(serviceSheets[0].snapshot.visits).toHaveLength(1);
    expect(serviceSheets[1].snapshot.visits).toHaveLength(2);

    const firstPdf = await pdfBytes(s.counter, v1.id);
    const firstText = await pdfText(firstPdf);
    expect(firstText).toContain('壓縮機異音需更換');
    expect(firstText).toContain('王小姐');
    expect(firstText).not.toContain('壓縮機 RC-200');
    const secondText = await pdfText(await pdfBytes(s.counter, v2.id));
    expect(secondText).toContain('壓縮機異音需更換');
    expect(secondText).toContain('壓縮機 RC-200');

    // 補印舊版：與簽收當時逐位元組相同。
    expect(await pdfBytes(s.counter, v1.id)).toEqual(firstPdf);
  });

  test('PDF 帶工單編號、據點、客戶、版本與簽收人', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched({ reportedText: '冰箱又不冷了' });
    await startVisit(s.lead, wo.id);
    const draft = await freeze(s.lead, wo.id);
    const unsignedText = await pdfText(await pdfBytes(s.counter, draft.id));
    expect(unsignedText).toContain('未簽收');
    const signed = await sign(s.lead, draft);

    const text = await pdfText(await pdfBytes(s.counter, signed.id));

    for (const expected of ['服務單', `#${wo.number}`, '第 1 版', '好食堂 清水店', '台中市清水區中山路 100 號', '好食堂', '冰箱又不冷了', '簽收人：王小姐', '2026-01-05 09:00']) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain('未簽收');
  });
});

describe('已簽版本不可變', () => {
  async function signedFirstVersion() {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    const visit = await startVisit(s.lead, wo.id);
    await recordInspection(s.lead, visit.id, s.bigFridge.id, '壓縮機異音');
    const v1 = await sign(s.lead, await freeze(s.lead, wo.id));
    return { s, wo, visit, v1 };
  }

  test('簽收後再簽、沒有新內容時再凍結都被擋；資料庫連擁有者也改不動、刪不掉已簽版本', async () => {
    const { s, wo, v1 } = await signedFirstVersion();

    const again = await s.lead.post(`/api/service-sheets/${v1.id}/sign`, { contentHash: v1.contentHash, signer });
    expect(again.status).toBe(409);
    expect(await jsonOf(again)).toEqual({ error: 'already_signed' });
    const nothingNew = await s.lead.post(`/api/work-orders/${wo.id}/service-sheets`, {});
    expect(nothingNew.status).toBe(409);
    expect(await jsonOf(nothingNew)).toEqual({ error: 'no_changes' });

    await expect(h.admin`UPDATE service_sheet_versions SET snapshot = '{}'::jsonb WHERE id = ${v1.id}`).rejects.toThrow();
    await expect(h.admin`UPDATE service_sheet_versions SET signer_name = '別人' WHERE id = ${v1.id}`).rejects.toThrow();
    await expect(h.admin`DELETE FROM service_sheet_versions WHERE id = ${v1.id}`).rejects.toThrow();
    const { serviceSheet } = await jsonOf(await s.lead.get(`/api/service-sheets/${v1.id}`));
    expect(serviceSheet).toEqual(v1);
  });

  test('簽收後內容被修改：已簽版本原封不動，出現新的未簽版本，並留下「簽收後修改」操作紀錄', async () => {
    const { s, wo, visit, v1 } = await signedFirstVersion();

    await recordPart(s.lead, visit.id, s.bigFridge.id, '冷凍油', 2);

    const { serviceSheets } = await jsonOf(await s.counter.get(`/api/work-orders/${wo.id}/service-sheets`));
    expect(serviceSheets.map((sheet: any) => [sheet.versionNo, sheet.signed !== null])).toEqual([[1, true], [2, false]]);
    expect(serviceSheets[0]).toEqual(v1);
    expect(serviceSheets[0].snapshot.visits[0].parts).toEqual([]);
    expect(serviceSheets[1].snapshot.visits[0].parts).toMatchObject([{ name: '冷凍油', quantity: 2, unit: '個' }]);
    expect(serviceSheets[1].contentHash).not.toBe(v1.contentHash);

    const { entries } = await jsonOf(await s.ownerClient.get('/api/operation-log'));
    const revised = entries.filter((e: any) => e.action === 'service_sheet.revised_after_signing');
    expect(revised).toHaveLength(1);
    expect(revised[0]).toMatchObject({ targetId: serviceSheets[1].id, actorAccountId: s.technicianAccount.id, after: { versionNo: 2 } });
  });

  test('未簽版本隨後續修改就地更新（不另生版本）；用舊內容的雜湊簽收被擋下（簽的就是看到的那一版）', async () => {
    const { s, wo, visit } = await signedFirstVersion();
    await recordPart(s.lead, visit.id, s.bigFridge.id, '冷凍油', 2);
    const seen = (await jsonOf(await s.lead.get(`/api/work-orders/${wo.id}/service-sheets`))).serviceSheets[1];

    await recordPart(s.lead, visit.id, s.bigFridge.id, '風扇馬達', 1);

    const { serviceSheets } = await jsonOf(await s.lead.get(`/api/work-orders/${wo.id}/service-sheets`));
    expect(serviceSheets.map((sheet: any) => sheet.versionNo)).toEqual([1, 2]);
    expect(serviceSheets[1].id).toBe(seen.id);
    expect(serviceSheets[1].snapshot.visits[0].parts.map((p: any) => p.name)).toEqual(['冷凍油', '風扇馬達']);
    const stale = await s.lead.post(`/api/service-sheets/${seen.id}/sign`, { contentHash: seen.contentHash, signer });
    expect(stale.status).toBe(409);
    expect(await jsonOf(stale)).toEqual({ error: 'sheet_outdated' });
    const signed = await sign(s.lead, serviceSheets[1]);
    expect(signed.signed).not.toBeNull();
  });

  test('兩個簽收請求同時送出：只有一個成功，另一個收到 already_signed', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    await startVisit(s.lead, wo.id);
    const draft = await freeze(s.lead, wo.id);

    const results = await Promise.all(
      [1, 2].map(() => s.lead.post(`/api/service-sheets/${draft.id}/sign`, { contentHash: draft.contentHash, signer })),
    );

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(await jsonOf(loser)).toEqual({ error: 'already_signed' });
  });
});

describe('簽收內容與權限', () => {
  test('簽名圖檔：帶已上傳的圖檔 id 就記下；不存在的檔案回 404；簽收人姓名必填', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    await startVisit(s.lead, wo.id);
    const draft = await freeze(s.lead, wo.id);
    const fileId = crypto.randomUUID();
    expect((await s.lead.upload('PUT', `/api/files/${fileId}`, PNG, 'image/png')).status).toBe(201);

    const missing = await s.lead.post(`/api/service-sheets/${draft.id}/sign`, { contentHash: draft.contentHash, signer, signatureFileId: crypto.randomUUID() });
    expect(missing.status).toBe(404);
    expect(await jsonOf(missing)).toEqual({ error: 'signature_not_found' });
    const nameless = await s.lead.post(`/api/service-sheets/${draft.id}/sign`, { contentHash: draft.contentHash, signer: { name: ' ' } });
    expect(nameless.status).toBe(400);

    const signed = await sign(s.lead, draft, { signatureFileId: fileId });
    expect(signed.signed.signatureFileId).toBe(fileId);
    const url = await jsonOf(await s.lead.get(`/api/files/${signed.signed.pdfFileId}/url`));
    expect(url.url).toContain(signed.signed.pdfFileId);
  });

  test('凍結與簽收只有被指派的技師；櫃檯與沒被指派的技師被擋，讀取則櫃檯可、沒被指派的技師不可、未登入 401', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    await startVisit(s.lead, wo.id);
    const draft = await freeze(s.lead, wo.id);

    const strangerFreeze = await s.stranger.post(`/api/work-orders/${wo.id}/service-sheets`, {});
    expect([strangerFreeze.status, await jsonOf(strangerFreeze)]).toEqual([403, { error: 'not_assigned' }]);
    const strangerSign = await s.stranger.post(`/api/service-sheets/${draft.id}/sign`, { contentHash: draft.contentHash, signer });
    expect([strangerSign.status, await jsonOf(strangerSign)]).toEqual([403, { error: 'not_assigned' }]);
    for (const res of [
      await s.counter.post(`/api/work-orders/${wo.id}/service-sheets`, {}),
      await s.counter.post(`/api/service-sheets/${draft.id}/sign`, { contentHash: draft.contentHash, signer }),
    ]) {
      expect([res.status, await jsonOf(res)]).toEqual([403, { error: 'forbidden' }]);
    }
    for (const res of [
      await s.stranger.get(`/api/work-orders/${wo.id}/service-sheets`),
      await s.stranger.get(`/api/service-sheets/${draft.id}`),
      await s.stranger.get(`/api/service-sheets/${draft.id}/pdf`),
    ]) {
      expect([res.status, await jsonOf(res)]).toEqual([403, { error: 'not_assigned' }]);
    }
    expect((await s.counter.get(`/api/service-sheets/${draft.id}`)).status).toBe(200);
    expect((await s.lead.get(`/api/service-sheets/${draft.id}`)).status).toBe(200);
    expect((await h.anonymous().get(`/api/service-sheets/${draft.id}`)).status).toBe(401);
    expect((await s.lead.get('/api/service-sheets/not-a-uuid')).status).toBe(404);
  });

  test('別家維保商看不到、也簽不了：回 404', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    await startVisit(s.lead, wo.id);
    const draft = await freeze(s.lead, wo.id);
    const other = await h.createProvider('B 冷凍');
    const otherOwner = await h.signIn(other.owner);

    for (const res of [
      await otherOwner.get(`/api/service-sheets/${draft.id}`),
      await otherOwner.get(`/api/service-sheets/${draft.id}/pdf`),
      await otherOwner.post(`/api/service-sheets/${draft.id}/sign`, { contentHash: draft.contentHash, signer }),
    ]) {
      expect([res.status, await jsonOf(res)]).toEqual([404, { error: 'service_sheet_not_found' }]);
    }
    const missingWorkOrder = await otherOwner.get(`/api/work-orders/${wo.id}/service-sheets`);
    expect(missingWorkOrder.status).toBe(404);
  });
});

describe('快照帶著報價與收費項目', () => {
  test('凍結當下的報價、授權狀態與收費項目都在快照裡；授權之後變了，舊雜湊不能簽收，重新凍結才反映', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    const quote = await putQuote(s.counter, wo.id, null, [partLine('壓縮機', 1800, 1), laborLine(600, 2)]);
    const visit = await startVisit(s.lead, wo.id);
    await recordPart(s.lead, visit.id, s.bigFridge.id, '壓縮機', 1);
    await recordLabor(s.lead, visit.id, s.bigFridge.id, s.technicianAccount.id, 1.5);

    const frozen = await freeze(s.lead, wo.id);
    expect(frozen.snapshot.schemaVersion).toBe(3);
    expect(frozen.snapshot.quote).toMatchObject({
      version: 1,
      lines: [
        { id: quote.lines[0].id, kind: 'part', name: '壓縮機', unitPrice: 1800, amount: 1800, authorization: 'unauthorized' },
        { id: quote.lines[1].id, kind: 'labor', name: '冷凍技師工資', unitPrice: 600, amount: 1200, authorization: 'unauthorized' },
      ],
    });
    expect(frozen.snapshot.charges.map((c: any) => [c.kind, c.name, c.quantity, c.unitPrice, c.amount, c.authorization, c.equipmentLabel])).toEqual([
      ['part', '壓縮機', 1, 1800, 1800, 'unauthorized', '大冰箱 冰友 BF-200 後場'],
      ['labor', '冷凍技師工資', 1.5, 600, 900, 'unauthorized', '大冰箱 冰友 BF-200 後場'],
    ]);

    await authorize(s.counter, wo.id, quote.lines[0].id);
    const stale = await s.lead.post(`/api/service-sheets/${frozen.id}/sign`, { contentHash: frozen.contentHash, signer });
    expect(stale.status).toBe(409);
    expect(await jsonOf(stale)).toEqual({ error: 'sheet_outdated' });

    const refreshed = await freeze(s.lead, wo.id);
    expect(refreshed.id).toBe(frozen.id);
    expect(refreshed.contentHash).not.toBe(frozen.contentHash);
    expect(refreshed.snapshot.charges.map((c: any) => c.authorization)).toEqual(['approved', 'unauthorized']);
    const signed = await sign(s.lead, refreshed);
    expect(signed.snapshot.charges[0]).toMatchObject({ authorization: 'approved', quoteLineId: quote.lines[0].id });
  });

  test('沒有報價：快照的 quote 是 null，先做先記的用料以單價 0 列為未授權收費項目', async () => {
    const s = await seedVisitScenario(h);
    const wo = await s.dispatched();
    const visit = await startVisit(s.lead, wo.id);
    await recordPart(s.lead, visit.id, s.bigFridge.id, '壓縮機', 1);

    const frozen = await freeze(s.lead, wo.id);
    expect(frozen.snapshot).toMatchObject({ schemaVersion: 3, quote: null });
    expect(frozen.snapshot.charges.map((c: any) => [c.kind, c.name, c.unitPrice, c.quoteLineId, c.authorization])).toEqual([['part', '壓縮機', 0, null, 'unauthorized']]);
  });
});
