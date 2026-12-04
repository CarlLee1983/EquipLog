import { z } from 'zod';

const isRealDate = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

/** YYYY-MM-DD 且是真實存在的日曆日（拒絕 2026-02-30 這類）。 */
export const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDate);
