import { PRICE_ITEM_KINDS } from '../price-list/kinds';

// 對應 migration t023_01 的 CHECK。報價項目的類型是價目表類型再加「其他」（GLOSSARY「計費明細」：用料、工時、到場費或其他項目）。
export const QUOTE_LINE_KINDS = [...PRICE_ITEM_KINDS, 'other'] as const;
export type QuoteLineKind = (typeof QUOTE_LINE_KINDS)[number];

export const AUTHORIZATION_DECISIONS = ['approved', 'declined'] as const;
export type AuthorizationDecision = (typeof AUTHORIZATION_DECISIONS)[number];

// 電話、LINE、現場簽名、書面（規格「報價與授權」）。
export const AUTHORIZATION_METHODS = ['phone', 'line', 'on_site_signature', 'written'] as const;
export type AuthorizationMethod = (typeof AUTHORIZATION_METHODS)[number];

/** 技師只能記錄的授權方式（規格權限表「記錄授權：技師僅現場簽名」）。 */
export const TECHNICIAN_AUTHORIZATION_METHOD: AuthorizationMethod = 'on_site_signature';

/** 項目目前的授權狀態：最後一筆授權的決定；沒有任何授權記錄就是「未授權」。 */
export type AuthorizationStatus = AuthorizationDecision | 'unauthorized';
