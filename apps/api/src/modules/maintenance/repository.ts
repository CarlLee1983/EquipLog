import type { Tx } from '../../db/client';

export type ItemType = 'check' | 'number' | 'text' | 'photo';

export interface TemplateItem {
  name: string;
  type: ItemType;
  required: boolean;
  /** 只有 number：單位與合理範圍。 */
  unit?: string;
  min?: number;
  max?: number;
}

export interface TemplateVersion {
  version: number;
  name: string;
  items: TemplateItem[];
  createdAt: Date;
}

export interface TemplateRow extends TemplateVersion {
  id: string;
}

export interface ScheduleRow {
  id: string;
  contractId: string;
  templateId: string;
  intervalMonths: number;
  /** YYYY-MM-DD，起訖日皆含。 */
  startOn: string;
  endOn: string;
  createdAt: Date;
  equipmentIds: string[];
}

const toVersion = (row: Record<string, any>): TemplateVersion => ({
  version: row.version,
  name: row.name,
  items: row.items,
  createdAt: row.created_at,
});

export async function insertTemplate(tx: Tx, providerId: string, createdAt: Date): Promise<string> {
  const [row] = await tx`INSERT INTO maintenance_templates (provider_id, created_at) VALUES (${providerId}, ${createdAt}) RETURNING id`;
  return row.id;
}

/** 鎖住範本列（同一範本的並行修改排隊），不存在回 false。 */
export async function lockTemplate(tx: Tx, id: string): Promise<boolean> {
  const rows = await tx`SELECT id FROM maintenance_templates WHERE id = ${id} FOR UPDATE`;
  return rows.length > 0;
}

export async function insertVersion(
  tx: Tx,
  version: TemplateVersion & { providerId: string; templateId: string },
): Promise<void> {
  // jsonb 陣列不能直接當參數（會被當成 PostgreSQL 陣列），先序列化成文字再轉 jsonb。
  await tx`
    INSERT INTO maintenance_template_versions (provider_id, template_id, version, name, items, created_at)
    VALUES (${version.providerId}, ${version.templateId}, ${version.version}, ${version.name},
            ${JSON.stringify(version.items)}::text::jsonb, ${version.createdAt})`;
}

/** 所有版本，舊的在前。 */
export async function listVersions(tx: Tx, templateId: string): Promise<TemplateVersion[]> {
  const rows = await tx`
    SELECT version, name, items, created_at FROM maintenance_template_versions
    WHERE template_id = ${templateId} ORDER BY version`;
  return rows.map(toVersion);
}

export async function findCurrentVersion(tx: Tx, templateId: string): Promise<TemplateVersion | null> {
  const [row] = await tx`
    SELECT version, name, items, created_at FROM maintenance_template_versions
    WHERE template_id = ${templateId} ORDER BY version DESC LIMIT 1`;
  return row ? toVersion(row) : null;
}

/** 每份範本的目前版本，依建立順序。 */
export async function listCurrentTemplates(tx: Tx): Promise<TemplateRow[]> {
  const rows = await tx`
    SELECT t.id, v.version, v.name, v.items, v.created_at
    FROM maintenance_templates t
    JOIN LATERAL (
      SELECT version, name, items, created_at FROM maintenance_template_versions
      WHERE template_id = t.id ORDER BY version DESC LIMIT 1
    ) v ON true
    ORDER BY t.seq`;
  return rows.map((row: Record<string, any>) => ({ id: row.id, ...toVersion(row) }));
}

export async function templateExists(tx: Tx, id: string): Promise<boolean> {
  return (await tx`SELECT 1 FROM maintenance_templates WHERE id = ${id}`).length > 0;
}

const scheduleColumns = (tx: Tx) => tx`s.id, s.contract_id, s.template_id, s.interval_months,
  to_char(s.start_on, 'YYYY-MM-DD') AS start_on, to_char(s.end_on, 'YYYY-MM-DD') AS end_on, s.created_at,
  ARRAY(SELECT se.equipment_id::text FROM maintenance_schedule_equipment se WHERE se.schedule_id = s.id ORDER BY se.equipment_id) AS equipment_ids`;

const toSchedule = (row: Record<string, any>): ScheduleRow => ({
  id: row.id,
  contractId: row.contract_id,
  templateId: row.template_id,
  intervalMonths: row.interval_months,
  startOn: row.start_on,
  endOn: row.end_on,
  createdAt: row.created_at,
  equipmentIds: row.equipment_ids,
});

export async function insertSchedule(
  tx: Tx,
  schedule: Omit<ScheduleRow, 'id'> & { providerId: string },
): Promise<string> {
  const [row] = await tx`
    INSERT INTO maintenance_schedules (provider_id, contract_id, template_id, interval_months, start_on, end_on, created_at)
    VALUES (${schedule.providerId}, ${schedule.contractId}, ${schedule.templateId}, ${schedule.intervalMonths},
            ${schedule.startOn}::date, ${schedule.endOn}::date, ${schedule.createdAt})
    RETURNING id`;
  await tx`
    INSERT INTO maintenance_schedule_equipment (provider_id, schedule_id, equipment_id)
    SELECT ${schedule.providerId}, ${row.id}, e.id FROM unnest(${tx.array(schedule.equipmentIds, 'TEXT')}::uuid[]) AS e(id)`;
  return row.id;
}

export async function findSchedule(tx: Tx, id: string): Promise<ScheduleRow | null> {
  const [row] = await tx`SELECT ${scheduleColumns(tx)} FROM maintenance_schedules s WHERE s.id = ${id}`;
  return row ? toSchedule(row) : null;
}

/** contractId 省略列全部，依建立順序。 */
export async function listSchedules(tx: Tx, contractId?: string): Promise<ScheduleRow[]> {
  const rows = await tx`
    SELECT ${scheduleColumns(tx)} FROM maintenance_schedules s
    WHERE (${contractId ?? null}::uuid IS NULL OR s.contract_id = ${contractId ?? null})
    ORDER BY s.seq`;
  return rows.map(toSchedule);
}

/** 設備合併：排程內被合併的設備改指向保留的設備（同一個排程已有保留設備的，捨棄重複的那列）；回傳處理的列數。 */
export async function reassignScheduleEquipment(tx: Tx, fromId: string, toId: string): Promise<number> {
  await tx`
    DELETE FROM maintenance_schedule_equipment f
    WHERE f.equipment_id = ${fromId}
      AND EXISTS (SELECT 1 FROM maintenance_schedule_equipment t WHERE t.schedule_id = f.schedule_id AND t.equipment_id = ${toId})`;
  const rows = await tx`UPDATE maintenance_schedule_equipment SET equipment_id = ${toId} WHERE equipment_id = ${fromId} RETURNING schedule_id`;
  return rows.length;
}
