import type { Clock } from '../../src/clock';

export interface TestClock extends Clock {
  set(at: Date): void;
  advance(ms: number): void;
}

// 2026-01-05 週一早上九點（台北），之後的測試以此為基準推進時間。
export const DEFAULT_TEST_NOW = new Date('2026-01-05T09:00:00+08:00');

export function createTestClock(start: Date = DEFAULT_TEST_NOW): TestClock {
  let current = start.getTime();
  return {
    now: () => new Date(current),
    set: (at) => {
      current = at.getTime();
    },
    advance: (ms) => {
      current += ms;
    },
  };
}
