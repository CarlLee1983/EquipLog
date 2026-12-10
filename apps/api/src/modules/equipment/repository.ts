import type { Tx } from '../../db/client';

export interface CategoryRow {
  id: string;
  name: string;
  createdAt: Date;
}

export interface EquipmentRow {
  id: string;
  siteId: string;
  categoryId: string;
  brand: string | null;
  model: string | null;
  serialNumber: string | null;
  aliases: string[];
  location: string | null;
  /** YYYY-MM-DD；原廠保固只是參考資訊，不參與計費（GLOSSARY「保固」）。 */
  warrantyExpiresOn: string | null;
  photoFileId: string | null;
  createdAt: Date;
}

/** 設備在某個據點的一段期間；目前所在的那段 endedAt 為 null。 */
export interface LocationRow {
  siteId: string;
  siteName: string;
  siteAddress: string;
  startedAt: Date;
  endedAt: Date | null;
}

/** 可由使用者編輯的欄位（據點由搬移功能處理，不在此）。 */
export type EquipmentFields = Omit<EquipmentRow, 'id' | 'siteId' | 'createdAt'>;

const toCategory = (row: Record<string, any>): CategoryRow => ({ id: row.id, name: row.name, createdAt: row.created_at });

const toEquipment = (row: Record<string, any>): EquipmentRow => ({
  id: row.id,
  siteId: row.site_id,
  categoryId: row.category_id,
  brand: row.brand,
  model: row.model,
  serialNumber: row.serial_number,
  aliases: row.aliases,
  location: row.location,
  warrantyExpiresOn: row.warranty_expires_on,
  photoFileId: row.photo_file_id,
  createdAt: row.created_at,
});

// ---- 種類 ----

export async function insertCategory(tx: Tx, category: { providerId: string; name: string; createdAt: Date }): Promise<CategoryRow> {
  const [row] = await tx`
    INSERT INTO equipment_categories (provider_id, name, created_at)
    VALUES (${category.providerId}, ${category.name}, ${category.createdAt})
    RETURNING id, name, created_at`;
  return toCategory(row);
}

export async function listCategories(tx: Tx): Promise<CategoryRow[]> {
  const rows = await tx`SELECT id, name, created_at FROM equipment_categories ORDER BY seq`;
  return rows.map(toCategory);
}

export async function findCategory(tx: Tx, id: string): Promise<CategoryRow | null> {
  const [row] = await tx`SELECT id, name, created_at FROM equipment_categories WHERE id = ${id}`;
  return row ? toCategory(row) : null;
}

export async function lockCategory(tx: Tx, id: string): Promise<CategoryRow | null> {
  const [row] = await tx`SELECT id, name, created_at FROM equipment_categories WHERE id = ${id} FOR UPDATE`;
  return row ? toCategory(row) : null;
}

export async function updateCategoryName(tx: Tx, id: string, name: string): Promise<CategoryRow> {
  const [row] = await tx`UPDATE equipment_categories SET name = ${name} WHERE id = ${id} RETURNING id, name, created_at`;
  return toCategory(row);
}

export async function deleteCategory(tx: Tx, id: string): Promise<void> {
  await tx`DELETE FROM equipment_categories WHERE id = ${id}`;
}

// ---- 設備 ----

export async function insertEquipment(
  tx: Tx,
  equipment: EquipmentFields & { providerId: string; siteId: string; createdAt: Date },
): Promise<string> {
  const [row] = await tx`
    INSERT INTO equipment (provider_id, site_id, category_id, brand, model, serial_number, aliases, location,
                           warranty_expires_on, photo_file_id, created_at)
    VALUES (${equipment.providerId}, ${equipment.siteId}, ${equipment.categoryId}, ${equipment.brand}, ${equipment.model},
            ${equipment.serialNumber}, ${tx.array(equipment.aliases, 'TEXT')}, ${equipment.location},
            ${equipment.warrantyExpiresOn}::date, ${equipment.photoFileId}, ${equipment.createdAt})
    RETURNING id`;
  return row.id;
}

/** siteId 省略列全部。 */
export async function listEquipment(tx: Tx, siteId?: string): Promise<EquipmentRow[]> {
  const rows = await tx`
    SELECT id, site_id, category_id, brand, model, serial_number, aliases, location,
           to_char(warranty_expires_on, 'YYYY-MM-DD') AS warranty_expires_on, photo_file_id, created_at
    FROM equipment
    WHERE (${siteId ?? null}::uuid IS NULL OR site_id = ${siteId ?? null})
    ORDER BY seq`;
  return rows.map(toEquipment);
}

export async function findEquipment(tx: Tx, id: string): Promise<EquipmentRow | null> {
  const [row] = await tx`
    SELECT id, site_id, category_id, brand, model, serial_number, aliases, location,
           to_char(warranty_expires_on, 'YYYY-MM-DD') AS warranty_expires_on, photo_file_id, created_at
    FROM equipment WHERE id = ${id}`;
  return row ? toEquipment(row) : null;
}

/** 設備目前所在據點的客戶（待確認的據點為 null）；不存在（或別家維保商）的設備不在結果內。 */
export async function listEquipmentCustomerIds(tx: Tx, ids: string[]): Promise<Map<string, string | null>> {
  const rows = await tx`
    SELECT e.id, s.customer_id FROM equipment e JOIN sites s ON s.id = e.site_id
    WHERE e.id = ANY(${tx.array(ids, 'TEXT')}::uuid[])`;
  return new Map(rows.map((row: { id: string; customer_id: string | null }) => [row.id, row.customer_id]));
}

/** 鎖住該列直到交易結束；RLS 之外的維保商讀不到，回 false。 */
export async function lockEquipment(tx: Tx, id: string): Promise<boolean> {
  const rows = await tx`SELECT id FROM equipment WHERE id = ${id} FOR UPDATE`;
  return rows.length > 0;
}

export async function updateEquipment(tx: Tx, id: string, values: EquipmentFields): Promise<void> {
  await tx`
    UPDATE equipment
    SET category_id = ${values.categoryId}, brand = ${values.brand}, model = ${values.model},
        serial_number = ${values.serialNumber}, aliases = ${tx.array(values.aliases, 'TEXT')}, location = ${values.location},
        warranty_expires_on = ${values.warrantyExpiresOn}::date, photo_file_id = ${values.photoFileId}
    WHERE id = ${id}`;
}

/** 與給定設備同據點、同品牌同型號（忽略大小寫）的其他設備 id；品牌或型號缺任一就不比對。 */
export async function findSameBrandModel(tx: Tx, equipment: EquipmentRow): Promise<string[]> {
  if (equipment.brand === null || equipment.model === null) return [];
  const rows = await tx`
    SELECT id FROM equipment
    WHERE site_id = ${equipment.siteId} AND lower(brand) = lower(${equipment.brand}) AND lower(model) = lower(${equipment.model})
      AND id <> ${equipment.id}
    ORDER BY seq`;
  return rows.map((row: { id: string }) => row.id);
}

/** 同維保商（RLS 範圍）內序號相同（忽略大小寫）的其他設備 id；序號空白不比對。 */
export async function findSameSerial(tx: Tx, equipment: EquipmentRow): Promise<string[]> {
  if (equipment.serialNumber === null) return [];
  const rows = await tx`
    SELECT id FROM equipment WHERE lower(serial_number) = lower(${equipment.serialNumber}) AND id <> ${equipment.id}
    ORDER BY seq`;
  return rows.map((row: { id: string }) => row.id);
}

// ---- 位置歷程、搬店、合併 ----

export async function insertLocation(
  tx: Tx,
  location: { providerId: string; equipmentId: string; siteId: string; startedAt: Date },
): Promise<void> {
  await tx`
    INSERT INTO equipment_locations (provider_id, equipment_id, site_id, started_at)
    VALUES (${location.providerId}, ${location.equipmentId}, ${location.siteId}, ${location.startedAt})`;
}

export async function closeOpenLocation(tx: Tx, equipmentId: string, endedAt: Date): Promise<void> {
  await tx`UPDATE equipment_locations SET ended_at = ${endedAt} WHERE equipment_id = ${equipmentId} AND ended_at IS NULL`;
}

/** 依發生順序；據點名稱與地址是現在的內容（當時的快照在工單上）。 */
export async function listLocations(tx: Tx, equipmentId: string): Promise<LocationRow[]> {
  const rows = await tx`
    SELECT l.site_id, s.name AS site_name, s.address AS site_address, l.started_at, l.ended_at
    FROM equipment_locations l JOIN sites s ON s.id = l.site_id
    WHERE l.equipment_id = ${equipmentId}
    ORDER BY l.seq`;
  return rows.map((row: Record<string, any>) => ({
    siteId: row.site_id,
    siteName: row.site_name,
    siteAddress: row.site_address,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  }));
}

/** 換據點並清空店內位置（別名不動）。 */
export async function relocateEquipment(tx: Tx, id: string, siteId: string): Promise<void> {
  await tx`UPDATE equipment SET site_id = ${siteId}, location = NULL WHERE id = ${id}`;
}

/** 依 id 順序鎖住這些設備直到交易結束（兩筆合併互相對調時不會死結）；回傳鎖到的 id。 */
export async function lockEquipmentAll(tx: Tx, ids: string[]): Promise<string[]> {
  const rows = await tx`SELECT id FROM equipment WHERE id = ANY(${tx.array(ids, 'TEXT')}::uuid[]) ORDER BY id FOR UPDATE`;
  return rows.map((row: { id: string }) => row.id);
}

/** 刪除設備與它的位置歷程；其他表對它的參照必須已經改指向保留的那台。 */
export async function deleteEquipment(tx: Tx, id: string): Promise<void> {
  await tx`DELETE FROM equipment_locations WHERE equipment_id = ${id}`;
  await tx`DELETE FROM equipment WHERE id = ${id}`;
}
