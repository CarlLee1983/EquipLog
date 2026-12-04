// 角色代碼對應 GLOSSARY.md：負責人、櫃檯、技師、對帳人員。資料庫 accounts.roles 的 CHECK 與此清單一致。
export const ROLES = ['owner', 'counter', 'technician', 'reconciler'] as const;
export type Role = (typeof ROLES)[number];

/** 負責人擁有全部權限（GLOSSARY「負責人」），所以不必列在允許清單；其餘角色須在清單內。 */
export function hasAnyRole(accountRoles: readonly Role[], allowed: readonly Role[]): boolean {
  return accountRoles.includes('owner') || allowed.some((role) => accountRoles.includes(role));
}
