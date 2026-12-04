import type { Tx } from '../../db/client';
import type { PriceItemKind } from './kinds';

export interface PriceItemRow {
  id: string;
  kind: PriceItemKind;
  name: string;
  unit: string | null;
  /** 新台幣整數元。 */
  unitPrice: number;
  /** 料件與工資的保固天數；到場費為 null。 */
  warrantyDays: number | null;
  createdAt: Date;
}

const toItem = (row: Record<string, any>): PriceItemRow => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  unit: row.unit,
  unitPrice: row.unit_price,
  warrantyDays: row.warranty_days,
  createdAt: row.created_at,
});

export async function insertItem(tx: Tx, item: Omit<PriceItemRow, 'id'> & { providerId: string }): Promise<PriceItemRow> {
  const [row] = await tx`
    INSERT INTO price_list_items (provider_id, kind, name, unit, unit_price, warranty_days, created_at)
    VALUES (${item.providerId}, ${item.kind}, ${item.name}, ${item.unit}, ${item.unitPrice}, ${item.warrantyDays}, ${item.createdAt})
    RETURNING *`;
  return toItem(row);
}

export async function findItem(tx: Tx, id: string): Promise<PriceItemRow | null> {
  const [row] = await tx`SELECT * FROM price_list_items WHERE id = ${id}`;
  return row ? toItem(row) : null;
}

/** 依建立順序。 */
export async function listItems(tx: Tx): Promise<PriceItemRow[]> {
  return (await tx`SELECT * FROM price_list_items ORDER BY seq`).map(toItem);
}

export async function updateItem(tx: Tx, id: string, fields: Pick<PriceItemRow, 'name' | 'unit' | 'unitPrice' | 'warrantyDays'>): Promise<PriceItemRow> {
  const [row] = await tx`
    UPDATE price_list_items
    SET name = ${fields.name}, unit = ${fields.unit}, unit_price = ${fields.unitPrice}, warranty_days = ${fields.warrantyDays}
    WHERE id = ${id} RETURNING *`;
  return toItem(row);
}

export async function deleteItem(tx: Tx, id: string): Promise<void> {
  await tx`DELETE FROM price_list_items WHERE id = ${id}`;
}
