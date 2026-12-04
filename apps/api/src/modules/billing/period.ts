const pad = (n: number, width = 2) => String(n).padStart(width, '0');

const parse = (date: string) => {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return { year, month, day };
};

const format = (year: number, month: number, day: number) => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;

const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** 某年某月的結帳日（YYYY-MM-DD）：結帳日 31 即月底，當月沒有該日（例如 2 月 30 日）也取月底。 */
function cutoffOf(year: number, month: number, billingDay: number): string {
  return format(year, month, Math.min(billingDay, lastDayOf(year, month)));
}

const shiftMonth = (year: number, month: number, delta: number) => {
  const index = year * 12 + (month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
};

const nextDay = (date: string) => {
  const { year, month, day } = parse(date);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
};

export interface StatementPeriod {
  /** 起日與迄日皆含。 */
  start: string;
  end: string;
}

/** 以某個月份的結帳日為迄日的月結期間（迄日 = 該月結帳日，起日 = 上個月結帳日的隔天）。month 為 YYYY-MM。 */
export function periodEndingIn(month: string, billingDay: number): StatementPeriod {
  const { year, month: m } = parse(`${month}-01`);
  const previous = shiftMonth(year, m, -1);
  return { start: nextDay(cutoffOf(previous.year, previous.month, billingDay)), end: cutoffOf(year, m, billingDay) };
}

/** 完工日（或取消日，YYYY-MM-DD）歸在哪個月結期間：結帳日當天仍算該期，隔天起算下一期。 */
export function periodOf(date: string, billingDay: number): StatementPeriod {
  const { year, month } = parse(date);
  const inMonth = periodEndingIn(`${pad(year, 4)}-${pad(month)}`, billingDay);
  if (date <= inMonth.end) return inMonth;
  const next = shiftMonth(year, month, 1);
  return periodEndingIn(`${pad(next.year, 4)}-${pad(next.month)}`, billingDay);
}

/** 日期加上天數（YYYY-MM-DD），用於保固到期日。 */
export function addDays(date: string, days: number): string {
  const { year, month, day } = parse(date);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}
