// 對應 migration t019_01 的 CHECK；工單類型與工作狀態（GLOSSARY「工單」，規格「三軌狀態」之工作狀態）。
export const WORK_ORDER_KINDS = ['emergency', 'preventive', 'other'] as const;
export type WorkOrderKind = (typeof WORK_ORDER_KINDS)[number];

export const WORK_ORDER_STATUSES = ['pending_dispatch', 'dispatched', 'in_progress', 'on_hold', 'completed', 'cancelled'] as const;
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];

/** 已結束的狀態；其餘都算「未結」。 */
export const CLOSED_STATUSES: readonly WorkOrderStatus[] = ['completed', 'cancelled'];

export const ASSIGNMENT_ROLES = ['lead', 'assistant'] as const;
export type AssignmentRole = (typeof ASSIGNMENT_ROLES)[number];
