import type { Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import type { PriceItemKind } from './kinds';
import { deleteItem, findItem, insertItem, listItems, updateItem, type PriceItemRow } from './repository';

export type { PriceItemRow } from './repository';

export type PriceListErrorCode = 'price_item_not_found' | 'warranty_not_applicable';

export class PriceListError extends Error {
  constructor(readonly code: PriceListErrorCode) {
    super(code);
  }
}

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;
type Actor = { providerId: string; accountId: string };

export interface PriceItemInput {
  kind: PriceItemKind;
  name: string;
  unit: string | null;
  unitPrice: number;
  warrantyDays: number | null;
}

const snapshot = ({ kind, name, unit, unitPrice, warrantyDays }: PriceItemInput) => ({ kind, name, unit, unitPrice, warrantyDays });
const sameFields = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

/** 到場費沒有保固天數（migration 的 CHECK 同一條規則）。 */
function assertWarranty(item: Pick<PriceItemInput, 'kind' | 'warrantyDays'>): void {
  if (item.kind === 'visit_fee' && item.warrantyDays !== null) throw new PriceListError('warranty_not_applicable');
}

export function listPriceList(deps: Deps, providerId: string): Promise<PriceItemRow[]> {
  return withProvider(deps.sql, providerId, (tx) => listItems(tx));
}

/** 給報價帶入預設價格；需在 withProvider 交易內呼叫，別家維保商的項目回 null。 */
/** 同上，列出全部項目（快照在報價沒有對應項目時以標準價計價）。 */
export const listPriceItems = (tx: Tx): Promise<PriceItemRow[]> => listItems(tx);

export const findPriceItem = (tx: Tx, id: string): Promise<PriceItemRow | null> => findItem(tx, id);

export function createPriceItem(deps: Deps, actor: Actor, input: PriceItemInput): Promise<PriceItemRow> {
  assertWarranty(input);
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const item = await insertItem(tx, { ...input, providerId: actor.providerId, createdAt: deps.clock.now() });
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'price_list_item.created',
      targetType: 'price_list_item',
      targetId: item.id,
      before: null,
      after: snapshot(item),
    });
    return item;
  });
}

/** 類型不能改；沒有實際變更就不寫入也不留紀錄。 */
export function changePriceItem(
  deps: Deps,
  actor: Actor,
  id: string,
  patch: Partial<Omit<PriceItemInput, 'kind'>>,
): Promise<PriceItemRow> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await findItem(tx, id);
    if (!current) throw new PriceListError('price_item_not_found');
    const next = { ...snapshot(current), ...patch };
    assertWarranty(next);
    if (sameFields(snapshot(current), next)) return current;
    const updated = await updateItem(tx, id, next);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'price_list_item.updated',
      targetType: 'price_list_item',
      targetId: id,
      before: snapshot(current),
      after: snapshot(updated),
    });
    return updated;
  });
}

/** 既有報價存的是快照，刪除價目表項目不影響它們。 */
export function removePriceItem(deps: Deps, actor: Actor, id: string): Promise<void> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const current = await findItem(tx, id);
    if (!current) throw new PriceListError('price_item_not_found');
    await deleteItem(tx, id);
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'price_list_item.deleted',
      targetType: 'price_list_item',
      targetId: id,
      before: snapshot(current),
      after: null,
    });
  });
}
