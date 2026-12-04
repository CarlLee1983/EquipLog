const pad = (n: number, width = 2) => String(n).padStart(width, '0');

const parse = (date: string) => {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return { y, m, d };
};

/** 起始日加上整數個月；當月沒有該日時取月底（1/31 加 1 個月是 2/28）。 */
export function addMonths(date: string, months: number): string {
  const { y, m, d } = parse(date);
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${pad(year, 4)}-${pad(month)}-${pad(Math.min(d, lastDay))}`;
}

/** 日期加上整數天（YYYY-MM-DD，不經時區）。 */
export function addDays(date: string, days: number): string {
  const { y, m, d } = parse(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * 固定日曆的到期日：起始日 + k × 週期（k 從 0 起，每個都從起始日算，不從上一個到期日累加），
 * 落在 [from, endOn]（皆含）內的全部日期。
 */
export function dueDates(schedule: { startOn: string; endOn: string; intervalMonths: number }, from: string, to: string = schedule.endOn): string[] {
  const last = to < schedule.endOn ? to : schedule.endOn;
  const dates: string[] = [];
  for (let k = 0; ; k++) {
    const date = addMonths(schedule.startOn, k * schedule.intervalMonths);
    if (date > last) return dates;
    if (date >= from) dates.push(date);
  }
}

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 台北時間某一天的起點（含）與下一天的起點（不含）。 */
export const taipeiDayWindow = (date: string): { start: Date; end: Date } => ({
  start: new Date(`${date}T00:00:00+08:00`),
  end: new Date(`${addDays(date, 1)}T00:00:00+08:00`),
});

/** 台北時間的今天（YYYY-MM-DD）；試點只服務台灣的維保商。 */
export const todayInTaipei = (now: Date): string => new Date(now.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
