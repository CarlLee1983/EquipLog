import { beforeEach, describe, expect, test } from 'bun:test';
import { createHarness, type Harness } from '../../../test/support/harness';
import { setupProvider } from '../../../test/support/intake-fixtures';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();

const part = { kind: 'part', name: '壓縮機啟動電容', unit: '個', unitPrice: 450, warrantyDays: 90 };
const labor = { kind: 'labor', name: '冷凍技師工資', unit: '小時', unitPrice: 800, warrantyDays: 30 };
const visitFee = { kind: 'visit_fee', name: '到場費', unit: '次', unitPrice: 500 };

describe('價目表', () => {
  test('負責人建立料件、工資與到場費；櫃檯與對帳人員可讀，依建立順序列出', async () => {
    const a = await setupProvider(h);
    const reconciler = await h.signIn(await h.createAccount(a.provider, { roles: ['reconciler'] }));

    const created: Response[] = [];
    for (const body of [part, labor, visitFee]) created.push(await a.ownerClient.post('/api/price-list', body));
    expect(created.map((res) => res.status)).toEqual([201, 201, 201]);
    expect((await json(created[2]!)).item).toMatchObject({ kind: 'visit_fee', name: '到場費', unit: '次', unitPrice: 500, warrantyDays: null });

    const asCounter = (await json(await a.counter.get('/api/price-list'))).items;
    expect(asCounter.map((i: any) => [i.kind, i.name, i.unitPrice, i.warrantyDays])).toEqual([
      ['part', '壓縮機啟動電容', 450, 90],
      ['labor', '冷凍技師工資', 800, 30],
      ['visit_fee', '到場費', 500, null],
    ]);
    expect((await reconciler.get('/api/price-list')).status).toBe(200);
  });

  test('只有負責人能新增、修改、刪除；櫃檯與技師被拒，未登入 401，技師連讀都不行', async () => {
    const a = await setupProvider(h);
    const tech = await h.signIn(a.technicianAccount);
    const item = (await json(await a.ownerClient.post('/api/price-list', part))).item;

    for (const client of [a.counter, tech]) {
      expect((await client.post('/api/price-list', part)).status).toBe(403);
      expect((await client.request('PATCH', `/api/price-list/${item.id}`, { unitPrice: 1 })).status).toBe(403);
      expect((await client.request('DELETE', `/api/price-list/${item.id}`)).status).toBe(403);
    }
    expect((await tech.get('/api/price-list')).status).toBe(403);
    expect((await h.anonymous().get('/api/price-list')).status).toBe(401);
    expect((await json(await a.counter.get('/api/price-list'))).items).toHaveLength(1);
    expect((await json(await a.counter.get('/api/price-list'))).items[0].unitPrice).toBe(450);
  });

  test('新增、修改、刪除都進操作紀錄，前後值完整；沒有實際變更的修改不留紀錄', async () => {
    const a = await setupProvider(h);
    const item = (await json(await a.ownerClient.post('/api/price-list', part))).item;

    const patched = await a.ownerClient.request('PATCH', `/api/price-list/${item.id}`, { unitPrice: 480, warrantyDays: 120 });
    expect((await json(patched)).item).toMatchObject({ unitPrice: 480, warrantyDays: 120, name: '壓縮機啟動電容' });
    await a.ownerClient.request('PATCH', `/api/price-list/${item.id}`, { unitPrice: 480 });
    expect((await a.ownerClient.request('DELETE', `/api/price-list/${item.id}`)).status).toBe(204);

    const entries = (await json(await a.ownerClient.get('/api/operation-log'))).entries;
    expect(entries.map((e: any) => [e.action, e.targetType, e.targetId, e.actorAccountId])).toEqual([
      ['price_list_item.deleted', 'price_list_item', item.id, a.owner.id],
      ['price_list_item.updated', 'price_list_item', item.id, a.owner.id],
      ['price_list_item.created', 'price_list_item', item.id, a.owner.id],
    ]);
    expect(entries[2].before).toBeNull();
    expect(entries[2].after).toEqual({ kind: 'part', name: '壓縮機啟動電容', unit: '個', unitPrice: 450, warrantyDays: 90 });
    expect(entries[1].before).toMatchObject({ unitPrice: 450, warrantyDays: 90 });
    expect(entries[1].after).toMatchObject({ unitPrice: 480, warrantyDays: 120 });
    expect(entries[0].before).toMatchObject({ unitPrice: 480 });
    expect(entries[0].after).toBeNull();
  });

  test('到場費不能設保固天數、金額與天數不能是負數或小數、類型不能改', async () => {
    const a = await setupProvider(h);
    const fee = (await json(await a.ownerClient.post('/api/price-list', visitFee))).item;

    const withWarranty = await a.ownerClient.post('/api/price-list', { ...visitFee, warrantyDays: 30 });
    expect(withWarranty.status).toBe(400);
    expect(await json(withWarranty)).toEqual({ error: 'warranty_not_applicable' });
    const patchWarranty = await a.ownerClient.request('PATCH', `/api/price-list/${fee.id}`, { warrantyDays: 7 });
    expect(await json(patchWarranty)).toEqual({ error: 'warranty_not_applicable' });
    for (const body of [{ ...part, unitPrice: -1 }, { ...part, unitPrice: 1.5 }, { ...part, warrantyDays: -1 }, { ...part, kind: 'other' }, { ...part, name: ' ' }]) {
      expect((await a.ownerClient.post('/api/price-list', body)).status).toBe(400);
    }
    expect((await a.ownerClient.request('PATCH', `/api/price-list/${fee.id}`, { kind: 'part' })).status).toBe(400);
    expect((await a.ownerClient.request('PATCH', `/api/price-list/${fee.id}`, {})).status).toBe(400);
  });

  test('維保商之間隔離：看不到也改不到別家的價目表', async () => {
    const a = await setupProvider(h, 'A 冷凍');
    const b = await setupProvider(h, 'B 冷凍');
    const item = (await json(await a.ownerClient.post('/api/price-list', part))).item;

    expect((await json(await b.counter.get('/api/price-list'))).items).toEqual([]);
    const patch = await b.ownerClient.request('PATCH', `/api/price-list/${item.id}`, { unitPrice: 1 });
    expect(patch.status).toBe(404);
    expect(await json(patch)).toEqual({ error: 'price_item_not_found' });
    expect((await b.ownerClient.request('DELETE', `/api/price-list/${item.id}`)).status).toBe(404);
    expect((await json(await a.counter.get('/api/price-list'))).items[0].unitPrice).toBe(450);
  });
});
