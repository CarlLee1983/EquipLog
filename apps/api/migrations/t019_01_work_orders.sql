-- t019_01：工單、來電紀錄、工單設備、指派（GLOSSARY「工單」「報修」）。
-- 工單建立時保存據點、客戶、報修人、現場聯絡人的快照（欄位 site_*、customer_*、reporter_*、site_contact_*）：
-- 日後據點改址、改客戶或聯絡人異動，舊工單仍顯示當時的內容。customer_id 為 NULL 即「客戶待確認」。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。
-- 指派與帳號之間用單欄外鍵（同 t016 的 invited_by）：程式在寫入前於 RLS 之內確認帳號屬於本維保商。

ALTER TABLE providers ADD COLUMN rework_window_days integer NOT NULL DEFAULT 90 CHECK (rework_window_days > 0);

CREATE TABLE work_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  -- 建立順序，也是畫面上的工單編號；時鐘注入下同一時刻建立的列用它決勝。
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  kind text NOT NULL CHECK (kind IN ('emergency', 'preventive', 'other')),
  status text NOT NULL CHECK (status IN ('pending_dispatch', 'dispatched', 'in_progress', 'on_hold', 'completed', 'cancelled')),
  site_id uuid NOT NULL,
  site_name text NOT NULL CHECK (length(btrim(site_name)) > 0),
  site_address text NOT NULL CHECK (length(btrim(site_address)) > 0),
  site_phone text,
  customer_id uuid,
  customer_brand_name text,
  customer_tax_id text,
  customer_invoice_title text,
  reported_text text NOT NULL CHECK (length(btrim(reported_text)) > 0),
  reporter_name text CHECK (length(btrim(reporter_name)) > 0),
  reporter_phone text,
  reporter_role text,
  site_contact_name text CHECK (length(btrim(site_contact_name)) > 0),
  site_contact_phone text,
  site_contact_role text,
  impact text,
  called_at timestamptz NOT NULL,
  scheduled_start timestamptz,
  scheduled_end timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL,
  CHECK ((customer_id IS NULL) = (customer_brand_name IS NULL)),
  CHECK (reporter_name IS NOT NULL OR (reporter_phone IS NULL AND reporter_role IS NULL)),
  CHECK (site_contact_name IS NOT NULL OR (site_contact_phone IS NULL AND site_contact_role IS NULL)),
  CHECK ((scheduled_start IS NULL) = (scheduled_end IS NULL)),
  CHECK (scheduled_end IS NULL OR scheduled_end > scheduled_start),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  FOREIGN KEY (provider_id, site_id) REFERENCES sites (provider_id, id),
  FOREIGN KEY (provider_id, customer_id) REFERENCES customers (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX work_orders_site_id_idx ON work_orders (site_id);
SELECT app_enable_provider_rls('work_orders');

-- 同一件事再次來電補的紀錄；第一通來電的內容在工單本身（reported_text、reporter_*、called_at）。
CREATE TABLE work_order_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  work_order_id uuid NOT NULL,
  called_at timestamptz NOT NULL,
  content text NOT NULL CHECK (length(btrim(content)) > 0),
  caller_name text CHECK (length(btrim(caller_name)) > 0),
  caller_phone text,
  caller_role text,
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  CHECK (caller_name IS NOT NULL OR (caller_phone IS NULL AND caller_role IS NULL)),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id)
);
CREATE INDEX work_order_calls_work_order_id_idx ON work_order_calls (work_order_id);
SELECT app_enable_provider_rls('work_order_calls');

-- 工單涵蓋的設備（零到多台）。設備屬於工單據點由程式檢查：設備日後可搬到別的據點，歷史工單不能因此失效。
CREATE TABLE work_order_equipment (
  provider_id uuid NOT NULL REFERENCES providers(id),
  work_order_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  PRIMARY KEY (work_order_id, equipment_id),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id)
);
CREATE INDEX work_order_equipment_equipment_id_idx ON work_order_equipment (equipment_id);
SELECT app_enable_provider_rls('work_order_equipment');

-- 指派：每張工單最多一位主責（lead），協助（assistant）可多位。
CREATE TABLE work_order_assignments (
  provider_id uuid NOT NULL REFERENCES providers(id),
  work_order_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts(id),
  role text NOT NULL CHECK (role IN ('lead', 'assistant')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (work_order_id, account_id),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id)
);
CREATE UNIQUE INDEX work_order_assignments_one_lead_idx ON work_order_assignments (work_order_id) WHERE role = 'lead';
CREATE INDEX work_order_assignments_account_id_idx ON work_order_assignments (account_id);
SELECT app_enable_provider_rls('work_order_assignments');
