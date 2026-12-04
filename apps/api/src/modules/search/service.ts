import { withProvider } from '../../db/tenant';
import type { AuthDeps } from '../auth/service';
import {
  findLatestWorkOrders,
  findOpenWorkOrders,
  findReworkHints,
  type WorkOrderSummary,
} from '../work-orders/service';
import { listEquipmentOfSites, searchSites, type EquipmentHit, type SiteHit } from './repository';

type Deps = Pick<AuthDeps, 'sql' | 'clock'>;

export interface EquipmentCard {
  id: string;
  categoryName: string;
  brand: string | null;
  model: string | null;
  /** 設備卡只露出序號末四碼；完整序號看設備資料。 */
  serialLast4: string | null;
  aliases: string[];
  location: string | null;
  photoFileId: string | null;
  matched: boolean;
  lastWorkOrder: WorkOrderSummary | null;
  /** 近期（天數見 findReworkHints）有完工工單時的那張工單，否則 null。 */
  reworkHint: WorkOrderSummary | null;
}

export interface SiteResult extends SiteHit {
  /** 同據點的未結工單，置頂顯示、可補來電到這張工單。 */
  openWorkOrders: WorkOrderSummary[];
  equipment: EquipmentCard[];
}

/** 空白（含全形空白）分隔的關鍵字；全由連字號組成的詞沒有可比對的字元，略過。 */
export function splitKeywords(query: string): string[] {
  return query.split(/\s+/).filter((word) => /[^-]/.test(word));
}

const serialLast4 = (serial: string | null) => (serial === null ? null : serial.slice(-4));

export function searchIntake(deps: Deps, providerId: string, query: string): Promise<SiteResult[]> {
  const tokens = splitKeywords(query);
  if (tokens.length === 0) return Promise.resolve([]);
  return withProvider(deps.sql, providerId, async (tx) => {
    const sites = await searchSites(tx, tokens);
    if (sites.length === 0) return [];
    const siteIds = sites.map((s) => s.id);
    const equipment = await listEquipmentOfSites(tx, siteIds, tokens);
    const equipmentIds = equipment.map((e) => e.id);
    const [open, latest, rework] = await Promise.all([
      findOpenWorkOrders(tx, siteIds),
      findLatestWorkOrders(tx, equipmentIds),
      findReworkHints(tx, deps.clock, equipmentIds),
    ]);
    const card = (e: EquipmentHit): EquipmentCard => ({
      id: e.id,
      categoryName: e.categoryName,
      brand: e.brand,
      model: e.model,
      serialLast4: serialLast4(e.serialNumber),
      aliases: e.aliases,
      location: e.location,
      photoFileId: e.photoFileId,
      matched: e.matched,
      lastWorkOrder: latest.get(e.id) ?? null,
      reworkHint: rework.get(e.id) ?? null,
    });
    return sites.map((site) => ({
      ...site,
      openWorkOrders: open.get(site.id) ?? [],
      equipment: equipment.filter((e) => e.siteId === site.id).map(card),
    }));
  });
}
