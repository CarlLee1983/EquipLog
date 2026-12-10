import type { Tx } from '../../db/client';

export const REWORK_VERDICTS = ['free', 'partial', 'regular'] as const;
export type ReworkVerdict = (typeof REWORK_VERDICTS)[number];

/** 疑似回修（GLOSSARY）：工單連到原工單的標記，與負責人判定後的結論。verdict 為 null 即未判定。 */
export interface ReworkCaseRow {
  id: string;
  workOrderId: string;
  originalWorkOrderId: string;
  markedBy: string;
  markedAt: Date;
  verdict: ReworkVerdict | null;
  reason: string | null;
  /** 部分收費時不收費的列，元素是計費明細唯一鍵的來源紀錄 `種類:來源識別碼`；其餘結論為空。 */
  waivedLines: string[];
  judgedBy: string | null;
  judgedAt: Date | null;
}

const COLUMNS = 'id, work_order_id, original_work_order_id, marked_by, marked_at, verdict, reason, waived_lines, judged_by, judged_at';

const toCase = (row: Record<string, any>): ReworkCaseRow => ({
  id: row.id,
  workOrderId: row.work_order_id,
  originalWorkOrderId: row.original_work_order_id,
  markedBy: row.marked_by,
  markedAt: row.marked_at,
  verdict: row.verdict,
  reason: row.reason,
  waivedLines: row.waived_lines,
  judgedBy: row.judged_by,
  judgedAt: row.judged_at,
});

export async function findReworkCase(tx: Tx, workOrderId: string): Promise<ReworkCaseRow | null> {
  const [row] = await tx`SELECT ${tx.unsafe(COLUMNS)} FROM rework_cases WHERE work_order_id = ${workOrderId}`;
  return row ? toCase(row) : null;
}

export async function insertReworkCase(
  tx: Tx,
  c: { providerId: string; workOrderId: string; originalWorkOrderId: string; markedBy: string; markedAt: Date },
): Promise<ReworkCaseRow> {
  const [row] = await tx`
    INSERT INTO rework_cases (provider_id, work_order_id, original_work_order_id, marked_by, marked_at)
    VALUES (${c.providerId}, ${c.workOrderId}, ${c.originalWorkOrderId}, ${c.markedBy}, ${c.markedAt})
    RETURNING ${tx.unsafe(COLUMNS)}`;
  return toCase(row);
}

/** 未判定前改連另一張原工單。 */
export async function relinkReworkCase(tx: Tx, workOrderId: string, originalWorkOrderId: string): Promise<ReworkCaseRow> {
  const [row] = await tx`
    UPDATE rework_cases SET original_work_order_id = ${originalWorkOrderId} WHERE work_order_id = ${workOrderId} RETURNING ${tx.unsafe(COLUMNS)}`;
  return toCase(row);
}

export interface Verdict {
  verdict: ReworkVerdict;
  reason: string;
  waivedLines: string[];
  judgedBy: string;
  judgedAt: Date;
}

export async function recordVerdict(tx: Tx, workOrderId: string, v: Verdict): Promise<ReworkCaseRow> {
  const [row] = await tx`
    UPDATE rework_cases SET verdict = ${v.verdict}, reason = ${v.reason}, waived_lines = ${tx.array(v.waivedLines, 'TEXT')}::text[],
      judged_by = ${v.judgedBy}, judged_at = ${v.judgedAt}
    WHERE work_order_id = ${workOrderId} RETURNING ${tx.unsafe(COLUMNS)}`;
  return toCase(row);
}

/** 未判定的疑似回修工單，標記早的在前。 */
export async function listUnjudgedCases(tx: Tx): Promise<ReworkCaseRow[]> {
  const rows = await tx`SELECT ${tx.unsafe(COLUMNS)} FROM rework_cases WHERE verdict IS NULL ORDER BY seq`;
  return rows.map(toCase);
}

export async function unjudgedWorkOrderIds(tx: Tx): Promise<Set<string>> {
  return new Set((await listUnjudgedCases(tx)).map((c) => c.workOrderId));
}

/** 這張工單的判定落在計費明細上的規則：null 表示沒有判定或一般維修（照常收費），all 表示每一列不收費。 */
export type Waiver = { all: true } | { all: false; keys: ReadonlySet<string> };

export const waiverOf = (c: ReworkCaseRow | null): Waiver =>
  c?.verdict === 'free' ? { all: true } : { all: false, keys: new Set(c?.verdict === 'partial' ? c.waivedLines : []) };

export const isWaived = (waiver: Waiver, key: string): boolean => waiver.all || waiver.keys.has(key);
