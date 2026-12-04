// 所有「現在幾點」都經由 Clock 取得，測試時注入可控的時鐘；業務碼不直接呼叫 new Date() / Date.now()。
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
