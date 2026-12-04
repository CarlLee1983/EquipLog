import { describe, expect, test } from 'bun:test';
import { hasAnyRole } from './roles';

describe('hasAnyRole', () => {
  test('帳號有任一允許的角色就通過', () => {
    expect(hasAnyRole(['technician', 'counter'], ['counter', 'reconciler'])).toBe(true);
  });

  test('一個允許的角色都沒有就不通過', () => {
    expect(hasAnyRole(['technician'], ['counter', 'reconciler'])).toBe(false);
  });

  test('負責人擁有全部權限，不必列在允許清單裡', () => {
    expect(hasAnyRole(['owner'], ['counter'])).toBe(true);
    expect(hasAnyRole(['owner', 'technician'], [])).toBe(true);
  });

  test('允許清單是空的，非負責人一律不通過', () => {
    expect(hasAnyRole(['counter', 'technician', 'reconciler'], [])).toBe(false);
  });
});
