-- t028_01：疑似回修與回修判定（GLOSSARY「疑似回修」「回修判定」）。
-- rework_cases：櫃檯或技師把工單標記為疑似回修並連到原工單；負責人判定後記結論與理由。每張工單最多一筆。
-- 判定結論 verdict：free（保固內免費，本工單所有計費明細不收費）、partial（部分收費，waived_lines 是不收費的列）、
-- regular（一般維修，照常收費）。waived_lines 的元素是計費明細唯一鍵的來源紀錄 `種類:來源識別碼`
-- （見 t026_01 的 source_kind、source_id），所以完工後修正、重新產生計費明細時標記仍落在同一列。
-- 未判定（verdict 為 NULL）的疑似回修工單整張不進月結（規格「計費規則」）。
-- billing_details.rework_waived：這一列因回修判定而不收費（應收 0）；與合約涵蓋各自獨立，兩者任一為真應收就是 0。

CREATE TABLE rework_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  work_order_id uuid NOT NULL,
  original_work_order_id uuid NOT NULL,
  marked_by uuid NOT NULL REFERENCES accounts(id),
  marked_at timestamptz NOT NULL,
  verdict text CHECK (verdict IN ('free', 'partial', 'regular')),
  reason text,
  waived_lines text[] NOT NULL DEFAULT '{}',
  judged_by uuid REFERENCES accounts(id),
  judged_at timestamptz,
  CHECK (work_order_id <> original_work_order_id),
  CHECK ((verdict IS NULL) = (judged_at IS NULL) AND (verdict IS NULL) = (judged_by IS NULL) AND (verdict IS NULL) = (reason IS NULL)),
  CHECK (reason IS NULL OR length(btrim(reason)) > 0),
  CHECK ((verdict = 'partial') = (cardinality(waived_lines) > 0)),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id),
  FOREIGN KEY (provider_id, original_work_order_id) REFERENCES work_orders (provider_id, id),
  UNIQUE (provider_id, work_order_id)
);
SELECT app_enable_provider_rls('rework_cases');
REVOKE DELETE ON rework_cases FROM equiplog_app;

ALTER TABLE billing_details ADD COLUMN rework_waived boolean NOT NULL DEFAULT false;

-- 應收的 CHECK 加上回修不收費；t026_01 的 CHECK 沒有命名，依定義找出來換掉。
DO $$
DECLARE
  old_name text;
BEGIN
  SELECT conname INTO STRICT old_name FROM pg_constraint
  WHERE conrelid = 'billing_details'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%receivable%CASE%';
  EXECUTE format('ALTER TABLE billing_details DROP CONSTRAINT %I', old_name);
END
$$;
ALTER TABLE billing_details ADD CONSTRAINT billing_details_receivable_amount_check
  CHECK (receivable = CASE WHEN covered OR rework_waived THEN 0 ELSE standard_amount END);
