import { beforeEach, describe, expect, test } from 'bun:test';
import QRCode from 'qrcode';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { QR_SVG_OPTIONS, STICKER_COPIES } from './sticker';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const json = (res: Response): Promise<any> => res.json();
const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

async function clientWithRoles(provider: { id: string; name: string }, roles: string[]): Promise<TestClient> {
  return h.signIn(await h.createAccount(provider, { roles }));
}

async function createSite(client: TestClient, name = '清水店'): Promise<any> {
  const res = await client.post('/api/sites', { name, address: `${name}地址` });
  if (res.status !== 201) throw new Error(`測試建立據點失敗：${res.status} ${await res.text()}`);
  return (await json(res)).site;
}

async function createCategory(owner: TestClient, name = '冷凍櫃'): Promise<any> {
  const res = await owner.post('/api/equipment-categories', { name });
  if (res.status !== 201) throw new Error(`測試建立種類失敗：${res.status} ${await res.text()}`);
  return (await json(res)).category;
}

async function createEquipment(client: TestClient, body: Record<string, unknown>): Promise<any> {
  const res = await client.post('/api/equipment', body);
  if (res.status !== 201) throw new Error(`測試建立設備失敗：${res.status} ${await res.text()}`);
  return json(res);
}

/** A 維保商：負責人、櫃檯、一個據點、一個種類。 */
async function setup() {
  const a = await h.createProvider('A 冷凍');
  const owner = await h.signIn(a.owner);
  const counter = await clientWithRoles(a.provider, ['counter']);
  const site = await createSite(counter);
  const category = await createCategory(owner);
  return { a, owner, counter, site, category };
}

describe('設備種類清單（限負責人維護）', () => {
  test('負責人建立、改名、列出、刪除；櫃檯與技師、對帳人員都能讀清單', async () => {
    const { a, owner, counter } = await setup();
    const created = await createCategory(owner, '製冰機');

    const renamed = await owner.request('PATCH', `/api/equipment-categories/${created.id}`, { name: '製冰機（片冰）' });
    expect(renamed.status).toBe(200);
    expect((await json(renamed)).category).toMatchObject({ id: created.id, name: '製冰機（片冰）' });

    for (const roles of [['counter'], ['technician'], ['reconciler']]) {
      const reader = await clientWithRoles(a.provider, roles);
      const list = await json(await reader.get('/api/equipment-categories'));
      expect(list.categories.map((c: any) => c.name)).toEqual(['冷凍櫃', '製冰機（片冰）']);
    }
    expect((await json(await counter.get('/api/equipment-categories'))).categories).toHaveLength(2);

    expect((await owner.request('DELETE', `/api/equipment-categories/${created.id}`)).status).toBe(204);
    expect((await json(await owner.get('/api/equipment-categories'))).categories.map((c: any) => c.name)).toEqual(['冷凍櫃']);
  });

  test('櫃檯、技師、對帳人員不能建立、改名或刪除種類（403）；沒登入 401', async () => {
    const { a, owner } = await setup();
    const category = await createCategory(owner, '展示冷藏櫃');
    for (const roles of [['counter'], ['technician'], ['reconciler']]) {
      const client = await clientWithRoles(a.provider, roles);
      expect((await client.post('/api/equipment-categories', { name: '新種類' })).status).toBe(403);
      expect((await client.request('PATCH', `/api/equipment-categories/${category.id}`, { name: '改名' })).status).toBe(403);
      expect((await client.request('DELETE', `/api/equipment-categories/${category.id}`)).status).toBe(403);
    }
    expect((await h.anonymous().post('/api/equipment-categories', { name: 'x' })).status).toBe(401);
    expect((await json(await owner.get('/api/equipment-categories'))).categories.map((c: any) => c.name)).toEqual(['冷凍櫃', '展示冷藏櫃']);
  });

  test('同一維保商內名稱不可重複（409）、名稱必填（400）；不同維保商可用同名；B 看不到 A 的種類', async () => {
    const { owner, category } = await setup();
    const b = await h.createProvider('B 冷凍');
    const bOwner = await h.signIn(b.owner);

    const dup = await owner.post('/api/equipment-categories', { name: '  冷凍櫃 ' });
    expect(dup.status).toBe(409);
    expect(await json(dup)).toEqual({ error: 'category_name_taken' });
    expect((await owner.post('/api/equipment-categories', { name: '   ' })).status).toBe(400);

    expect((await bOwner.post('/api/equipment-categories', { name: '冷凍櫃' })).status).toBe(201);
    expect((await json(await bOwner.get('/api/equipment-categories'))).categories).toHaveLength(1);
    expect((await bOwner.request('PATCH', `/api/equipment-categories/${category.id}`, { name: '偷改' })).status).toBe(404);
    expect((await bOwner.request('DELETE', `/api/equipment-categories/${category.id}`)).status).toBe(404);
  });

  test('已有設備使用的種類不能刪除（409）', async () => {
    const { owner, counter, site, category } = await setup();
    await createEquipment(counter, { siteId: site.id, categoryId: category.id });

    const res = await owner.request('DELETE', `/api/equipment-categories/${category.id}`);

    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'category_in_use' });
    expect((await json(await owner.get('/api/equipment-categories'))).categories).toHaveLength(1);
  });
});

describe('建立與編輯設備', () => {
  test('櫃檯在據點下建立設備（種類、品牌、型號、序號、別名、位置、照片、原廠保固），取得內部識別碼，之後查得到完整內容', async () => {
    const { counter, site, category } = await setup();
    const photoId = crypto.randomUUID();
    expect((await counter.upload('PUT', `/api/files/${photoId}`, PHOTO, 'image/jpeg')).status).toBe(201);

    const res = await counter.post('/api/equipment', {
      siteId: site.id,
      categoryId: category.id,
      brand: '冠楷',
      model: 'KF-1800',
      serialNumber: 'SN-0012345',
      aliases: ['大冰箱', '後場冷凍'],
      location: '後場左側',
      warrantyExpiresOn: '2027-03-31',
      photoFileId: photoId,
    });

    expect(res.status).toBe(201);
    const { equipment, warnings } = await json(res);
    expect(warnings).toEqual([]);
    expect(equipment).toMatchObject({
      siteId: site.id,
      categoryId: category.id,
      brand: '冠楷',
      model: 'KF-1800',
      serialNumber: 'SN-0012345',
      aliases: ['大冰箱', '後場冷凍'],
      location: '後場左側',
      warrantyExpiresOn: '2027-03-31',
      photoFileId: photoId,
    });
    expect(equipment.id).toMatch(/^[0-9a-f-]{36}$/);

    const fetched = await json(await counter.get(`/api/equipment/${equipment.id}`));
    expect(fetched.equipment).toEqual(equipment);
    const list = await json(await counter.get(`/api/equipment?siteId=${site.id}`));
    expect(list.equipment).toEqual([equipment]);
  });

  test('只填必要欄位（據點與種類）也能建立；空白字串視同沒填；別名去除空白與重複', async () => {
    const { counter, site, category } = await setup();

    const { equipment } = await createEquipment(counter, {
      siteId: site.id,
      categoryId: category.id,
      aliases: [' 大冰箱 ', '大冰箱', '後場'],
      brand: '   ',
    });

    expect(equipment).toMatchObject({
      brand: null,
      model: null,
      serialNumber: null,
      location: null,
      warrantyExpiresOn: null,
      photoFileId: null,
      aliases: ['大冰箱', '後場'],
    });
  });

  test('櫃檯可編輯設備欄位，null 表示清空；沒有實際變更不寫操作紀錄', async () => {
    const { owner, counter, site, category } = await setup();
    const other = await createCategory(owner, '製冰機');
    const { equipment } = await createEquipment(counter, {
      siteId: site.id,
      categoryId: category.id,
      brand: '冠楷',
      model: 'KF-1800',
      location: '後場',
      aliases: ['大冰箱'],
    });

    const patched = await counter.request('PATCH', `/api/equipment/${equipment.id}`, {
      categoryId: other.id,
      model: 'KF-2000',
      location: null,
      aliases: ['冰箱 A', '備用'],
      warrantyExpiresOn: '2028-01-15',
    });

    expect(patched.status).toBe(200);
    expect((await json(patched)).equipment).toMatchObject({
      id: equipment.id,
      siteId: site.id,
      categoryId: other.id,
      brand: '冠楷',
      model: 'KF-2000',
      location: null,
      aliases: ['冰箱 A', '備用'],
      warrantyExpiresOn: '2028-01-15',
    });

    const noop = await counter.request('PATCH', `/api/equipment/${equipment.id}`, { brand: '冠楷' });
    expect(noop.status).toBe(200);
    const log = await h.admin`SELECT action FROM operation_log WHERE target_type = 'equipment' ORDER BY seq`;
    expect(log.map((r: any) => r.action)).toEqual(['equipment.created', 'equipment.updated']);
  });

  test('操作紀錄記下設備與種類的建立、修改（前後值）', async () => {
    const { owner, counter, site, category } = await setup();
    const { equipment } = await createEquipment(counter, { siteId: site.id, categoryId: category.id, brand: '冠楷' });
    await counter.request('PATCH', `/api/equipment/${equipment.id}`, { brand: '東元' });
    await owner.request('PATCH', `/api/equipment-categories/${category.id}`, { name: '冷凍櫃（立式）' });

    const log = (await json(await owner.get('/api/operation-log'))).entries.filter((e: any) => /^equipment/.test(e.action));

    expect(log.map((e: any) => e.action)).toEqual(['equipment_category.updated', 'equipment.updated', 'equipment.created', 'equipment_category.created']);
    const updated = log.find((e: any) => e.action === 'equipment.updated');
    expect(updated).toMatchObject({ targetId: equipment.id, before: { brand: '冠楷' }, after: { brand: '東元' } });
  });

  test('欄位驗證：缺種類或據點、格式錯誤、日期不存在都回 400', async () => {
    const { counter, site, category } = await setup();
    const ok = { siteId: site.id, categoryId: category.id };
    const bad: Record<string, unknown>[] = [
      { categoryId: category.id },
      { siteId: site.id },
      { ...ok, siteId: 'abc' },
      { ...ok, aliases: 'not-array' },
      { ...ok, aliases: [''] },
      { ...ok, warrantyExpiresOn: '2027-02-30' },
      { ...ok, warrantyExpiresOn: '2027/03/31' },
      { ...ok, photoFileId: 'abc' },
    ];
    for (const body of bad) expect([JSON.stringify(body), (await counter.post('/api/equipment', body)).status]).toEqual([JSON.stringify(body), 400]);
    expect(await h.admin`SELECT id FROM equipment`).toHaveLength(0);
  });

  test('據點、種類、照片不存在回 404；別家維保商的據點、種類、照片也是 404', async () => {
    const { counter, site, category } = await setup();
    const b = await h.createProvider('B 冷凍');
    const bCounter = await clientWithRoles(b.provider, ['counter']);
    const bOwner = await h.signIn(b.owner);
    const bSite = await createSite(bCounter, 'B 店');
    const bCategory = await createCategory(bOwner, 'B 種類');
    const bPhoto = crypto.randomUUID();
    await bCounter.upload('PUT', `/api/files/${bPhoto}`, PHOTO, 'image/jpeg');

    const attempt = async (body: Record<string, unknown>) => {
      const res = await counter.post('/api/equipment', { siteId: site.id, categoryId: category.id, ...body });
      return [res.status, (await json(res)).error];
    };
    expect(await attempt({ siteId: crypto.randomUUID() })).toEqual([404, 'site_not_found']);
    expect(await attempt({ siteId: bSite.id })).toEqual([404, 'site_not_found']);
    expect(await attempt({ categoryId: crypto.randomUUID() })).toEqual([404, 'category_not_found']);
    expect(await attempt({ categoryId: bCategory.id })).toEqual([404, 'category_not_found']);
    expect(await attempt({ photoFileId: crypto.randomUUID() })).toEqual([404, 'photo_not_found']);
    expect(await attempt({ photoFileId: bPhoto })).toEqual([404, 'photo_not_found']);

    const { equipment } = await createEquipment(counter, { siteId: site.id, categoryId: category.id });
    const patch = async (body: Record<string, unknown>) => {
      const res = await counter.request('PATCH', `/api/equipment/${equipment.id}`, body);
      return [res.status, (await json(res)).error];
    };
    expect(await patch({ categoryId: bCategory.id })).toEqual([404, 'category_not_found']);
    expect(await patch({ photoFileId: bPhoto })).toEqual([404, 'photo_not_found']);
    expect(await h.admin`SELECT id FROM equipment`).toHaveLength(1);
  });

  test('B 維保商讀不到、改不到 A 的設備', async () => {
    const { counter, site, category } = await setup();
    const { equipment } = await createEquipment(counter, { siteId: site.id, categoryId: category.id });
    const b = await h.createProvider('B 冷凍');
    const bCounter = await clientWithRoles(b.provider, ['counter']);

    expect((await bCounter.get(`/api/equipment/${equipment.id}`)).status).toBe(404);
    expect((await bCounter.request('PATCH', `/api/equipment/${equipment.id}`, { brand: '偷改' })).status).toBe(404);
    expect((await bCounter.get(`/api/equipment?siteId=${site.id}`)).status).toBe(200);
    expect((await json(await bCounter.get(`/api/equipment?siteId=${site.id}`))).equipment).toEqual([]);
    expect((await bCounter.get(`/api/equipment/${equipment.id}/qr-sticker`)).status).toBe(404);
  });

  test('權限：櫃檯與負責人可建立、編輯；技師與對帳人員不能（403）但能讀；沒登入 401', async () => {
    const { a, owner, counter, site, category } = await setup();
    const { equipment } = await createEquipment(counter, { siteId: site.id, categoryId: category.id });
    expect((await owner.post('/api/equipment', { siteId: site.id, categoryId: category.id })).status).toBe(201);

    for (const roles of [['technician'], ['reconciler']]) {
      const client = await clientWithRoles(a.provider, roles);
      expect((await client.post('/api/equipment', { siteId: site.id, categoryId: category.id })).status).toBe(403);
      expect((await client.request('PATCH', `/api/equipment/${equipment.id}`, { brand: 'x' })).status).toBe(403);
      expect((await client.get(`/api/equipment/${equipment.id}`)).status).toBe(200);
      expect((await client.get(`/api/equipment?siteId=${site.id}`)).status).toBe(200);
    }
    expect((await h.anonymous().get(`/api/equipment/${equipment.id}`)).status).toBe(401);
    expect((await h.anonymous().post('/api/equipment', {})).status).toBe(401);
  });
});

describe('列表順序（建立順序，時鐘固定時也確定）', () => {
  test('種類與設備列表依建立順序回傳，與名稱、識別碼無關', async () => {
    const { owner, counter, site, category } = await setup();
    const names = ['丙', '乙', '甲', '戊', '丁'];
    for (const name of names) await createCategory(owner, name);
    const ids: string[] = [];
    for (const brand of ['Z', 'Y', 'X', 'W', 'V']) ids.push((await createEquipment(counter, { siteId: site.id, categoryId: category.id, brand })).equipment.id);

    const categories = (await json(await owner.get('/api/equipment-categories'))).categories;
    expect(categories.map((c: any) => c.name)).toEqual(['冷凍櫃', ...names]);
    const list = (await json(await counter.get(`/api/equipment?siteId=${site.id}`))).equipment;
    expect(list.map((e: any) => e.id)).toEqual(ids);
    expect(list.map((e: any) => e.brand)).toEqual(['Z', 'Y', 'X', 'W', 'V']);
  });
});

describe('重複提醒（提醒但不阻擋）', () => {
  test('同據點同品牌加型號（忽略大小寫與前後空白）：仍建立成功，回提醒並指出既有設備', async () => {
    const { counter, site, category } = await setup();
    const first = (await createEquipment(counter, { siteId: site.id, categoryId: category.id, brand: 'Hoshizaki', model: 'KM-100' })).equipment;

    const res = await counter.post('/api/equipment', {
      siteId: site.id,
      categoryId: category.id,
      brand: ' hoshizaki ',
      model: 'km-100',
    });

    expect(res.status).toBe(201);
    const { equipment, warnings } = await json(res);
    expect(warnings).toEqual([{ code: 'duplicate_brand_model', equipmentIds: [first.id] }]);
    expect(await h.admin`SELECT id FROM equipment`).toHaveLength(2);
    expect(equipment.id).not.toBe(first.id);
  });

  test('不同據點的相同品牌加型號不提醒；只有品牌或只有型號相同不提醒；缺品牌或型號不比對', async () => {
    const { counter, site, category } = await setup();
    const other = await createSite(counter, '沙鹿店');
    await createEquipment(counter, { siteId: site.id, categoryId: category.id, brand: 'Hoshizaki', model: 'KM-100' });

    const cases: Record<string, unknown>[] = [
      { siteId: other.id, brand: 'Hoshizaki', model: 'KM-100' },
      { siteId: site.id, brand: 'Hoshizaki', model: 'KM-200' },
      { siteId: site.id, brand: 'Panasonic', model: 'KM-100' },
      { siteId: site.id, brand: 'Hoshizaki' },
      { siteId: site.id, model: 'KM-100' },
    ];
    for (const body of cases) {
      expect([JSON.stringify(body), (await createEquipment(counter, { categoryId: category.id, ...body })).warnings]).toEqual([JSON.stringify(body), []]);
    }
  });

  test('全維保商同序號（跨據點）：仍建立成功，回提醒；序號為空不比對；別家維保商的相同序號不算', async () => {
    const { counter, site, category } = await setup();
    const other = await createSite(counter, '沙鹿店');
    const first = (await createEquipment(counter, { siteId: site.id, categoryId: category.id, serialNumber: 'SN-777' })).equipment;
    const b = await h.createProvider('B 冷凍');
    const bOwner = await h.signIn(b.owner);
    const bCounter = await clientWithRoles(b.provider, ['counter']);
    const bSite = await createSite(bCounter, 'B 店');
    const bCategory = await createCategory(bOwner, 'B 種類');

    const dup = await createEquipment(counter, { siteId: other.id, categoryId: category.id, serialNumber: ' sn-777 ' });
    expect(dup.warnings).toEqual([{ code: 'duplicate_serial', equipmentIds: [first.id] }]);
    expect((await createEquipment(counter, { siteId: other.id, categoryId: category.id })).warnings).toEqual([]);
    expect((await createEquipment(counter, { siteId: other.id, categoryId: category.id })).warnings).toEqual([]);
    expect((await createEquipment(bCounter, { siteId: bSite.id, categoryId: bCategory.id, serialNumber: 'SN-777' })).warnings).toEqual([]);
    expect(await h.admin`SELECT id FROM equipment`).toHaveLength(5);
  });

  test('兩種重複同時成立時兩個提醒都回；編輯造成的重複也提醒，且不把自己算進去', async () => {
    const { counter, site, category } = await setup();
    const first = (await createEquipment(counter, { siteId: site.id, categoryId: category.id, brand: 'A', model: 'M', serialNumber: 'S1' })).equipment;
    const second = (await createEquipment(counter, { siteId: site.id, categoryId: category.id, brand: 'B', model: 'N', serialNumber: 'S2' })).equipment;

    const both = await createEquipment(counter, { siteId: site.id, categoryId: category.id, brand: 'A', model: 'M', serialNumber: 'S1' });
    expect(both.warnings).toEqual([
      { code: 'duplicate_brand_model', equipmentIds: [first.id] },
      { code: 'duplicate_serial', equipmentIds: [first.id] },
    ]);

    const edited = await json(await counter.request('PATCH', `/api/equipment/${second.id}`, { serialNumber: 'S1' }));
    expect(edited.warnings).toEqual([{ code: 'duplicate_serial', equipmentIds: [first.id, both.equipment.id] }]);
    const self = await json(await counter.request('PATCH', `/api/equipment/${first.id}`, { location: '前場' }));
    expect(self.warnings).toEqual([
      { code: 'duplicate_brand_model', equipmentIds: [both.equipment.id] },
      { code: 'duplicate_serial', equipmentIds: [second.id, both.equipment.id] },
    ]);
  });
});

describe('A4 QR 貼紙', () => {
  test('回可列印的 A4 頁面：每張貼紙的 QR 內容只有內部識別碼，頁面不含品牌、序號、位置等其他資料', async () => {
    const { counter, site, category } = await setup();
    const { equipment } = await createEquipment(counter, {
      siteId: site.id,
      categoryId: category.id,
      brand: '冠楷',
      model: 'KF-1800',
      serialNumber: 'SN-0012345',
      aliases: ['大冰箱'],
      location: '後場左側',
    });

    const res = await counter.get(`/api/equipment/${equipment.id}/qr-sticker`);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('size: A4');
    const expectedQr = await QRCode.toString(equipment.id, QR_SVG_OPTIONS);
    expect(html.split(expectedQr)).toHaveLength(STICKER_COPIES + 1);
    expect(html.match(/<svg/g)).toHaveLength(STICKER_COPIES);
    for (const leaked of ['冠楷', 'KF-1800', 'SN-0012345', '大冰箱', '後場左側', site.id, site.name, category.id]) {
      expect([leaked, html.includes(leaked)]).toEqual([leaked, false]);
    }
    expect(html).toContain(equipment.id);
  });

  test('櫃檯、技師、對帳人員都能列印（讀取權限）；沒登入 401；不存在的設備 404', async () => {
    const { a, counter, site, category } = await setup();
    const { equipment } = await createEquipment(counter, { siteId: site.id, categoryId: category.id });
    const technician = await clientWithRoles(a.provider, ['technician']);

    expect((await technician.get(`/api/equipment/${equipment.id}/qr-sticker`)).status).toBe(200);
    expect((await h.anonymous().get(`/api/equipment/${equipment.id}/qr-sticker`)).status).toBe(401);
    expect((await counter.get(`/api/equipment/${crypto.randomUUID()}/qr-sticker`)).status).toBe(404);
    expect((await counter.get('/api/equipment/not-a-uuid/qr-sticker')).status).toBe(404);
  });
});
