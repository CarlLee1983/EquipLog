// 對應 migration t019_01 的 CHECK；工單類型與工作狀態（GLOSSARY「工單」，規格「三軌狀態」之工作狀態）。
export const WORK_ORDER_KINDS = ['emergency', 'preventive', 'other'] as const;
export type WorkOrderKind = (typeof WORK_ORDER_KINDS)[number];

export const WORK_ORDER_STATUSES = ['pending_dispatch', 'dispatched', 'in_progress', 'on_hold', 'completed', 'cancelled'] as const;
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];

/** 已結束的狀態；其餘都算「未結」。 */
export const CLOSED_STATUSES: readonly WorkOrderStatus[] = ['completed', 'cancelled'];

/** 暫停原因（規格「工單狀態」）：待料、待報價核可、待回訪；對應 migration t021_01 的 hold_reason CHECK。 */
export const HOLD_REASONS = ['waiting_parts', 'awaiting_quote_approval', 'awaiting_callback'] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

/** 還沒有任何到場的狀態（第一次到場才會轉為處理中）；「已產生但未到場」的判斷用它。 */
export const UNVISITED_STATUSES: readonly WorkOrderStatus[] = ['pending_dispatch', 'dispatched'];

export const ASSIGNMENT_ROLES = ['lead', 'assistant'] as const;
export type AssignmentRole = (typeof ASSIGNMENT_ROLES)[number];
