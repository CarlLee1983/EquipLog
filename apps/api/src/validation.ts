import { z } from 'zod';

const isRealDate = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

export const uuid = z.string().uuid();
export const required = z.string().trim().min(1);

/** 空字串視同沒填。 */
export const optionalText = z
  .string()
  .trim()
  .nullish()
  .transform((value) => (value ? value : null));

/** 帶時區的 ISO 時間字串轉成 Date。 */
export const instant = z
  .string()
  .datetime({ offset: true })
  .transform((value) => new Date(value));

/** YYYY-MM-DD 且是真實存在的日曆日（拒絕 2026-02-30 這類）。 */
export const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDate);
