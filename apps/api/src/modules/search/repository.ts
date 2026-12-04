import type { Tx } from '../../db/client';

export interface SiteHit {
  id: string;
  name: string;
  address: string;
  phone: string | null;
  customer: { id: string; brandName: string } | null;
}

export interface EquipmentHit {
  id: string;
  siteId: string;
  categoryName: string;
  brand: string | null;
  model: string | null;
  serialNumber: string | null;
  aliases: string[];
  location: string | null;
  photoFileId: string | null;
  /** 至少一個關鍵字命中這台設備本身（命中的設備排在前面）。 */
  matched: boolean;
}

const MAX_SITES = 20;

// 搜尋是跨據點、聯絡人、設備的讀取模型，所以在這裡直接讀這幾張表；比對規則在資料庫的
// app_search_normalize / app_equipment_matches（t019_02），這裡不重寫。

/**
 * 每個關鍵字都必須命中據點欄位（名稱、地址、電話、聯絡人姓名與電話）或該據點任一設備的欄位。
 * tokens 為已去掉空白的原始關鍵字，不得為空。
 */
export async function searchSites(tx: Tx, tokens: string[]): Promise<SiteHit[]> {
  const rows = await tx`
    SELECT s.id, s.name, s.address, s.phone, c.id AS customer_id, c.brand_name AS customer_brand_name
    FROM sites s LEFT JOIN customers c ON c.id = s.customer_id
    WHERE NOT EXISTS (
      SELECT 1 FROM unnest(${tx.array(tokens, 'TEXT')}::text[]) AS t(raw)
      CROSS JOIN LATERAL (SELECT app_search_normalize(t.raw) AS term) n
      WHERE NOT (
        EXISTS (SELECT 1 FROM unnest(ARRAY[s.name, s.address, s.phone]) AS f(value) WHERE strpos(app_search_normalize(f.value), n.term) > 0)
        OR EXISTS (
          SELECT 1 FROM contacts k
          WHERE k.site_id = s.id
            AND (strpos(app_search_normalize(k.name), n.term) > 0 OR strpos(app_search_normalize(k.phone), n.term) > 0))
        OR EXISTS (
          SELECT 1 FROM equipment e JOIN equipment_categories ec ON ec.id = e.category_id
          WHERE e.site_id = s.id
            AND app_equipment_matches(ec.name, e.brand, e.model, e.serial_number, e.location, e.aliases, n.term))
      )
    )
    ORDER BY s.seq
    LIMIT ${MAX_SITES}`;
  return rows.map((row: Record<string, any>) => ({
    id: row.id,
    name: row.name,
    address: row.address,
    phone: row.phone,
    customer: row.customer_id === null ? null : { id: row.customer_id, brandName: row.customer_brand_name },
  }));
}

/** 這些據點的全部設備；命中關鍵字的在前，其餘依建立時間。 */
export async function listEquipmentOfSites(tx: Tx, siteIds: string[], tokens: string[]): Promise<EquipmentHit[]> {
  const rows = await tx`
    SELECT e.id, e.site_id, ec.name AS category_name, e.brand, e.model, e.serial_number, e.aliases, e.location, e.photo_file_id,
           EXISTS (
             SELECT 1 FROM unnest(${tx.array(tokens, 'TEXT')}::text[]) AS t(raw)
             WHERE app_equipment_matches(ec.name, e.brand, e.model, e.serial_number, e.location, e.aliases, app_search_normalize(t.raw))
           ) AS matched
    FROM equipment e JOIN equipment_categories ec ON ec.id = e.category_id
    WHERE e.site_id = ANY(${tx.array(siteIds, 'UUID')}::uuid[])
    ORDER BY matched DESC, e.created_at, e.id`;
  return rows.map((row: Record<string, any>) => ({
    id: row.id,
    siteId: row.site_id,
    categoryName: row.category_name,
    brand: row.brand,
    model: row.model,
    serialNumber: row.serial_number,
    aliases: row.aliases,
    location: row.location,
    photoFileId: row.photo_file_id,
    matched: row.matched,
  }));
}
