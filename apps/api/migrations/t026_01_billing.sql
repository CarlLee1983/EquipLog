-- t026_01：計費明細與月結單（GLOSSARY「計費明細」「月結單」）。
-- 計費明細（billing_details）在工單完工或取消時，從最後簽收的服務單版本產生；唯一鍵是「工單＋來源紀錄」
-- （source_kind＋source_id），完工後、月結確認前的修正以同一把鍵覆蓋。金額都是含稅新台幣整數元。
-- 月結狀態存在明細上：unbilled（未列月結）→ billed（已列月結，月結單確認時）→ posted（已入帳，整張月結單一起）。
-- 設備、到場、據點只存識別碼與快照文字、不設外鍵：設備合併會刪除舊設備，明細是歷史快照，不能因此失效。
-- 月結單草稿（statements.status = 'draft'）可重跑；確認後明細與月結單都凍結，只剩 confirmed → posted 一個轉換，
-- 由 trigger 連資料表擁有者也擋下其他修改與刪除。複合外鍵 (provider_id, 父 id) 的理由同 t017。

CREATE TABLE statements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  customer_id uuid NOT NULL,
  customer_brand_name text NOT NULL,
  customer_tax_id text,
  customer_invoice_title text,
  period_start date NOT NULL,
  period_end date NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'confirmed', 'posted')),
  generated_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  confirmed_by uuid REFERENCES accounts(id),
  pdf_file_id uuid,
  posted_at timestamptz,
  posted_by uuid REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  CHECK (period_start <= period_end),
  CHECK ((status = 'draft') = (confirmed_at IS NULL)),
  CHECK ((confirmed_at IS NULL) = (confirmed_by IS NULL) AND (confirmed_at IS NULL) = (pdf_file_id IS NULL)),
  CHECK ((status = 'posted') = (posted_at IS NOT NULL) AND (posted_at IS NULL) = (posted_by IS NULL)),
  FOREIGN KEY (provider_id, customer_id) REFERENCES customers (provider_id, id),
  FOREIGN KEY (provider_id, pdf_file_id) REFERENCES files (provider_id, id),
  UNIQUE (provider_id, customer_id, period_end),
  UNIQUE (provider_id, id)
);
SELECT app_enable_provider_rls('statements');
REVOKE DELETE ON statements FROM equiplog_app;

CREATE FUNCTION app_guard_statement() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'statements 不得刪除';
  END IF;
  IF OLD.status <> 'draft' AND NOT (
    OLD.status = 'confirmed' AND NEW.status = 'posted'
    AND to_jsonb(NEW) - 'status' - 'posted_at' - 'posted_by' = to_jsonb(OLD) - 'status' - 'posted_at' - 'posted_by'
  ) THEN
    RAISE EXCEPTION '已確認的月結單只能標為已入帳，不可修改';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER statements_guard
  BEFORE UPDATE OR DELETE ON statements
  FOR EACH ROW EXECUTE FUNCTION app_guard_statement();

CREATE TABLE billing_details (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  work_order_id uuid NOT NULL,
  work_order_number integer NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('part', 'labor', 'visit_fee', 'other')),
  -- 用料紀錄 id、工時「到場:設備:人員」、到場費的到場 id、其他項目的報價項目 id。
  source_id text NOT NULL CHECK (length(source_id) > 0),
  sheet_version_id uuid NOT NULL,
  sheet_version_no integer NOT NULL CHECK (sheet_version_no > 0),
  site_id uuid NOT NULL,
  site_name text NOT NULL,
  site_address text NOT NULL,
  -- 工單建立時的客戶快照；NULL 即客戶待確認，歸戶時再看據點目前的客戶。
  customer_id uuid,
  -- 完工日或取消日（台北日期），決定月結期別。
  billed_on date NOT NULL,
  visit_id uuid,
  equipment_id uuid,
  equipment_label text,
  -- 到場日（台北日期），涵蓋判定的依據；其他項目沒有。
  service_date date,
  description text NOT NULL CHECK (length(btrim(description)) > 0),
  quantity numeric(8, 2) NOT NULL CHECK (quantity > 0),
  unit text,
  unit_price integer NOT NULL CHECK (unit_price >= 0),
  standard_amount integer NOT NULL CHECK (standard_amount >= 0),
  contract_id uuid,
  covered boolean NOT NULL,
  receivable integer NOT NULL CHECK (receivable >= 0),
  warranty_expires_on date,
  quote_line_id uuid NOT NULL,
  authorization_status text NOT NULL CHECK (authorization_status IN ('approved', 'declined', 'unauthorized')),
  status text NOT NULL DEFAULT 'unbilled' CHECK (status IN ('unbilled', 'billed', 'posted')),
  statement_id uuid,
  created_at timestamptz NOT NULL,
  CHECK (covered = (contract_id IS NOT NULL)),
  CHECK (receivable = CASE WHEN covered THEN 0 ELSE standard_amount END),
  CHECK (status = 'unbilled' OR statement_id IS NOT NULL),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id),
  FOREIGN KEY (provider_id, sheet_version_id) REFERENCES service_sheet_versions (provider_id, id),
  FOREIGN KEY (provider_id, customer_id) REFERENCES customers (provider_id, id),
  FOREIGN KEY (provider_id, statement_id) REFERENCES statements (provider_id, id),
  UNIQUE (work_order_id, source_kind, source_id),
  UNIQUE (provider_id, id)
);
CREATE INDEX billing_details_statement_idx ON billing_details (statement_id);
CREATE INDEX billing_details_unbilled_idx ON billing_details (customer_id, seq) WHERE status = 'unbilled';
SELECT app_enable_provider_rls('billing_details');

CREATE FUNCTION app_guard_billing_detail() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.status = 'unbilled' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '已列月結的計費明細不得刪除';
  END IF;
  IF NOT (
    OLD.status = 'billed' AND NEW.status = 'posted'
    AND to_jsonb(NEW) - 'status' = to_jsonb(OLD) - 'status'
  ) THEN
    RAISE EXCEPTION '已列月結的計費明細只能標為已入帳，不可修改';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER billing_details_guard
  BEFORE UPDATE OR DELETE ON billing_details
  FOR EACH ROW EXECUTE FUNCTION app_guard_billing_detail();
