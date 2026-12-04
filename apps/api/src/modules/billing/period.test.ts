import { describe, expect, test } from 'bun:test';
import { addDays, periodEndingIn, periodOf } from './period';

describe('月結期間', () => {
  test('結帳日 31（月底）：期間就是日曆月，閏年與小月取月底', () => {
    expect(periodEndingIn('2026-01', 31)).toEqual({ start: '2026-01-01', end: '2026-01-31' });
    expect(periodEndingIn('2026-02', 31)).toEqual({ start: '2026-02-01', end: '2026-02-28' });
    expect(periodEndingIn('2028-02', 31)).toEqual({ start: '2028-02-01', end: '2028-02-29' });
    expect(periodEndingIn('2026-04', 31)).toEqual({ start: '2026-04-01', end: '2026-04-30' });
  });

  test('結帳日 15：期間是上月 16 日到本月 15 日（皆含）', () => {
    expect(periodEndingIn('2026-03', 15)).toEqual({ start: '2026-02-16', end: '2026-03-15' });
    expect(periodEndingIn('2026-01', 15)).toEqual({ start: '2025-12-16', end: '2026-01-15' });
  });

  test('當月沒有該結帳日時取月底：結帳日 30 的 2 月迄日是 2/28，下一期從 3/1 起', () => {
    expect(periodEndingIn('2026-02', 30)).toEqual({ start: '2026-01-31', end: '2026-02-28' });
    expect(periodEndingIn('2026-03', 30)).toEqual({ start: '2026-03-01', end: '2026-03-30' });
  });

  test('完工日歸期：結帳日當天算該期、隔天算下一期；跨年', () => {
    expect(periodOf('2026-03-15', 15).end).toBe('2026-03-15');
    expect(periodOf('2026-03-16', 15).end).toBe('2026-04-15');
    expect(periodOf('2026-12-20', 15)).toEqual({ start: '2026-12-16', end: '2027-01-15' });
    expect(periodOf('2026-02-28', 31).end).toBe('2026-02-28');
    expect(periodOf('2026-03-01', 31).end).toBe('2026-03-31');
  });

  test('日期加天數（保固到期日）', () => {
    expect(addDays('2026-01-05', 90)).toBe('2026-04-05');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});
