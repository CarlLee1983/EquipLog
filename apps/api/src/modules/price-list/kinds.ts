// 對應 migration t023_01 的 CHECK；價目表項目類型（GLOSSARY「價目表」：料件單價、工資時薪、到場費）。
export const PRICE_ITEM_KINDS = ['part', 'labor', 'visit_fee'] as const;
export type PriceItemKind = (typeof PRICE_ITEM_KINDS)[number];
