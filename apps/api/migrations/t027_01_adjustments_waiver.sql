-- t027_01：完工後修正與調整明細（GLOSSARY「調整明細」「未簽收理由」）。
-- 服務單版本新增 unsigned_reason：完工後的修正（或補記授權）產生的新版本，客戶沒有簽收時由櫃檯記錄理由，
-- 計費明細改以這一版產生（最後簽收、或最後記了未簽收理由的版本）；簽收時清掉，版本內容再變動也清掉（理由只對當時看到的內容有效）。
-- 調整明細（billing_adjustments）：月結單確認後才發現的錯誤，正或負的金額、原因、連回原計費明細，列入下一期月結單。
-- 狀態與月結單掛載跟計費明細一致：unbilled（可在草稿內掛上或放開）→ billed（月結單確認）→ posted（整張入帳）；
-- 只增不刪，確認後只剩 billed → posted 一個轉換，由 trigger 連資料表擁有者也擋下其他修改與刪除（同 t026）。
-- original_period_end 存原列所屬月結單的期間迄日，「下一期」的判定只靠它；複合外鍵的理由同 t017。

ALTER TABLE service_sheet_versions
  ADD COLUMN unsigned_reason text CHECK (length(btrim(unsigned_reason)) > 0),
  ADD CONSTRAINT service_sheet_versions_unsigned_reason_unsigned_only_check CHECK (unsigned_reason IS NULL OR signed_at IS NULL);

CREATE TABLE billing_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  original_detail_id uuid NOT NULL,
  original_statement_id uuid NOT NULL,
  original_period_end date NOT NULL,
  customer_id uuid NOT NULL,
  -- 含稅新台幣整數元，正為加收、負為退減。
  amount integer NOT NULL CHECK (amount <> 0),
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  status text NOT NULL DEFAULT 'unbilled' CHECK (status IN ('unbilled', 'billed', 'posted')),
  statement_id uuid,
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  CHECK (status = 'unbilled' OR statement_id IS NOT NULL),
  FOREIGN KEY (provider_id, original_detail_id) REFERENCES billing_details (provider_id, id),
  FOREIGN KEY (provider_id, original_statement_id) REFERENCES statements (provider_id, id),
  FOREIGN KEY (provider_id, customer_id) REFERENCES customers (provider_id, id),
  FOREIGN KEY (provider_id, statement_id) REFERENCES statements (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX billing_adjustments_original_idx ON billing_adjustments (original_detail_id);
CREATE INDEX billing_adjustments_statement_idx ON billing_adjustments (statement_id);
CREATE INDEX billing_adjustments_unbilled_idx ON billing_adjustments (customer_id, seq) WHERE status = 'unbilled';
SELECT app_enable_provider_rls('billing_adjustments');
REVOKE DELETE ON billing_adjustments FROM equiplog_app;

CREATE FUNCTION app_guard_billing_adjustment() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '調整明細不得刪除';
  END IF;
  IF to_jsonb(NEW) - 'status' - 'statement_id' <> to_jsonb(OLD) - 'status' - 'statement_id' THEN
    RAISE EXCEPTION '調整明細的內容不可修改';
  END IF;
  IF OLD.status = 'unbilled' AND NEW.status IN ('unbilled', 'billed') THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'billed' AND NEW.status = 'posted' AND NEW.statement_id = OLD.statement_id THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '已列月結的調整明細只能標為已入帳，不可修改';
END
$$;
CREATE TRIGGER billing_adjustments_guard
  BEFORE UPDATE OR DELETE ON billing_adjustments
  FOR EACH ROW EXECUTE FUNCTION app_guard_billing_adjustment();
