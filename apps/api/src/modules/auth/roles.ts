// 角色代碼對應 GLOSSARY.md：負責人、櫃檯、技師、對帳人員。資料庫 accounts.roles 的 CHECK 與此清單一致。
export const ROLES = ['owner', 'counter', 'technician', 'reconciler'] as const;
export type Role = (typeof ROLES)[number];
