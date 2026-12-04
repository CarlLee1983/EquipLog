import type { Clock } from '../../clock';
import { isForeignKeyViolation, isUniqueViolation, type Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { CustomerError, getSite } from '../customers/service';
import { findFile } from '../files/service';
import {
  deleteCategory,
  findCategory,
  findEquipment,
  findSameBrandModel,
  findSameSerial,
  insertCategory,
  insertEquipment,
  insertLocation,
  listCategories,
  listEquipment,
  listLocations,
  lockCategory,
  lockEquipment,
  updateCategoryName,
  updateEquipment,
  type CategoryRow,
  type EquipmentFields,
  type EquipmentRow,
  type LocationRow,
} from './repository';

export { findEquipment, listEquipmentCustomerIds } from './repository';
export type { CategoryRow, EquipmentFields, EquipmentRow, LocationRow } from './repository';
export { renderStickerSheet } from './sticker';

export type EquipmentErrorCode =
  | 'equipment_not_found'
  | 'site_not_found'
  | 'category_not_found'
  | 'photo_not_found'
  | 'category_name_taken'
  | 'category_in_use'
  | 'same_site'
  | 'same_equipment'
  | 'merge_coverage_conflict'
  | 'merge_labor_overflow';

export class EquipmentError extends Error {
  constructor(readonly code: EquipmentErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

export type DuplicateWarning = { code: 'duplicate_brand_model' | 'duplicate_serial'; equipmentIds: string[] };

const sameFields = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

export const fieldsOf = (e: EquipmentFields): EquipmentFields => ({
  categoryId: e.categoryId,
  brand: e.brand,
  model: e.model,
  serialNumber: e.serialNumber,
  aliases: e.aliases,
  location: e.location,
  warrantyExpiresOn: e.warrantyExpiresOn,
  photoFileId: e.photoFileId,
});

// ---- 種類（限負責人，由路由控管） ----

const categorySnapshot = (c: Pick<CategoryRow, 'name'>) => ({ name: c.name });

export function listProviderCategories(deps: Deps, providerId: string): Promise<CategoryRow[]> {
  return withProvider(deps.sql, providerId, (tx) => listCategories(tx));
}

export async function createCategory(deps: Deps, actor: Actor, name: string): Promise<CategoryRow> {
  try {
    return await withProvider(deps.sql, actor.providerId, async (tx) => {
      const category = await insertCategory(tx, { providerId: actor.providerId, name, createdAt: deps.clock.now() });
      await recordOperation(tx, deps.clock, {
        providerId: actor.providerId,
        actorAccountId: actor.accountId,
        action: 'equipment_category.created',
        targetType: 'equipment_category',
        targetId: category.id,
        before: null,
        after: categorySnapshot(category),
      });
      return category;
    });
  } catch (error) {
    throw isUniqueViolation(error) ? new EquipmentError('category_name_taken') : error;
  }
}

export async function renameCategory(deps: Deps, actor: Actor, id: string, name: string): Promise<CategoryRow> {
  try {
    return await withProvider(deps.sql, actor.providerId, async (tx) => {
      const current = await lockCategory(tx, id);
      if (!current) throw new EquipmentError('category_not_found');
      if (current.name === name) return current;
      const updated = await updateCategoryName(tx, id, name);
      await recordOperation(tx, deps.clock, {
        providerId: actor.providerId,
        actorAccountId: actor.accountId,
        action: 'equipment_category.updated',
        targetType: 'equipment_category',
        targetId: id,
        before: categorySnapshot(current),
        after: categorySnapshot(updated),
      });
      return updated;
    });
  } catch (error) {
    throw isUniqueViolation(error) ? new EquipmentError('category_name_taken') : error;
  }
}

/** 有設備使用的種類不能刪（資料庫外鍵擋下，這裡轉成 category_in_use）。 */
export async function removeCategory(deps: Deps, actor: Actor, id: string): Promise<void> {
  try {
    await withProvider(deps.sql, actor.providerId, async (tx) => {
      const current = await lockCategory(tx, id);
      if (!current) throw new EquipmentError('category_not_found');
      await deleteCategory(tx, id);
      await recordOperation(tx, deps.clock, {
        providerId: actor.providerId,
        actorAccountId: actor.accountId,
        action: 'equipment_category.deleted',
        targetType: 'equipment_category',
        targetId: id,
        before: categorySnapshot(current),
        after: null,
      });
    });
  } catch (error) {
    throw isForeignKeyViolation(error) ? new EquipmentError('category_in_use') : error;
  }
}

// ---- 設備 ----

export interface EquipmentResult {
  equipment: EquipmentRow;
  warnings: DuplicateWarning[];
}

async function warningsFor(tx: Tx, equipment: EquipmentRow): Promise<DuplicateWarning[]> {
  const [brandModel, serial] = await Promise.all([findSameBrandModel(tx, equipment), findSameSerial(tx, equipment)]);
  const warnings: DuplicateWarning[] = [];
  if (brandModel.length > 0) warnings.push({ code: 'duplicate_brand_model', equipmentIds: brandModel });
  if (serial.length > 0) warnings.push({ code: 'duplicate_serial', equipmentIds: serial });
  return warnings;
}

async function assertReferences(tx: Tx, fields: EquipmentFields, current?: EquipmentFields): Promise<void> {
  if (fields.categoryId !== current?.categoryId && !(await findCategory(tx, fields.categoryId))) {
    throw new EquipmentError('category_not_found');
  }
  if (fields.photoFileId !== null && fields.photoFileId !== current?.photoFileId && !(await findFile(tx, fields.photoFileId))) {
    throw new EquipmentError('photo_not_found');
  }
}

export async function createEquipment(
  deps: Deps,
  actor: Actor,
  input: EquipmentFields & { siteId: string },
): Promise<EquipmentResult> {
  try {
    await getSite(deps, actor.providerId, input.siteId);
  } catch (error) {
    throw error instanceof CustomerError ? new EquipmentError('site_not_found') : error;
  }
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    await assertReferences(tx, input);
    const id = await insertEquipment(tx, { ...input, providerId: actor.providerId, createdAt: deps.clock.now() });
    const equipment = (await findEquipment(tx, id))!;
    await insertLocation(tx, { providerId: actor.providerId, equipmentId: id, siteId: input.siteId, startedAt: equipment.createdAt });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'equipment.created',
      targetType: 'equipment',
      targetId: id,
      before: null,
      after: { siteId: equipment.siteId, ...fieldsOf(equipment) },
    });
    return { equipment, warnings: await warningsFor(tx, equipment) };
  });
}

export function listProviderEquipment(deps: Deps, providerId: string, siteId?: string): Promise<EquipmentRow[]> {
  return withProvider(deps.sql, providerId, (tx) => listEquipment(tx, siteId));
}

export function getEquipment(deps: Deps, providerId: string, id: string): Promise<EquipmentRow> {
  return withProvider(deps.sql, providerId, async (tx) => {
    const equipment = await findEquipment(tx, id);
    if (!equipment) throw new EquipmentError('equipment_not_found');
    return equipment;
  });
}

/** 設備在各據點的期間（搬店歷程），依發生順序。 */
export function listEquipmentLocations(deps: Deps, providerId: string, id: string): Promise<LocationRow[]> {
  return withProvider(deps.sql, providerId, async (tx) => {
    if (!(await findEquipment(tx, id))) throw new EquipmentError('equipment_not_found');
    return listLocations(tx, id);
  });
}

/** 只改送來的欄位（null 表示清空）；沒有實際變更就不寫入也不留紀錄。重複提醒每次都重算（不含自己）。 */
export function changeEquipment(
  deps: Deps,
  actor: Actor,
  id: string,
  patch: Partial<EquipmentFields>,
): Promise<EquipmentResult> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    if (!(await lockEquipment(tx, id))) throw new EquipmentError('equipment_not_found');
    const current = (await findEquipment(tx, id))!;
    const next: EquipmentFields = { ...fieldsOf(current), ...patch };
    if (sameFields(fieldsOf(current), next)) return { equipment: current, warnings: await warningsFor(tx, current) };
    await assertReferences(tx, next, current);
    await updateEquipment(tx, id, next);
    const equipment = (await findEquipment(tx, id))!;
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'equipment.updated',
      targetType: 'equipment',
      targetId: id,
      before: fieldsOf(current),
      after: fieldsOf(equipment),
    });
    return { equipment, warnings: await warningsFor(tx, equipment) };
  });
}
