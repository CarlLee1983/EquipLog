-- t023_01：價目表、報價（版本與項目）、授權（GLOSSARY「價目表」「報價」「授權」）。
-- 價目表只是報價時的預設值：報價項目存建立當下的名稱、數量與單價（快照），價目表之後改價或刪除都不影響既有報價，
-- 所以 quote_lines.price_list_item_id 不設外鍵。
-- 報價每次改價或追加新增一個版本，版本與項目只增不刪（app 角色沒有 UPDATE / DELETE，trigger 連擁有者也擋）；
-- quotes.current_version 是目前版本，也是樂觀鎖的比對依據（見 quotes/service.ts）。
-- 授權記在「報價版本 × 項目」上，同一項目可有多筆（改變心意以新的一筆為準），同樣只增不刪。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

CREATE TABLE price_list_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  kind text NOT NULL CHECK (kind IN ('part', 'labor', 'visit_fee')),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  unit text CHECK (length(btrim(unit)) > 0),
  unit_price integer NOT NULL CHECK (unit_price >= 0),
  -- 料件與工資有保固天數；到場費沒有。
  warranty_days integer CHECK (warranty_days >= 0),
  created_at timestamptz NOT NULL,
  CHECK (kind <> 'visit_fee' OR warranty_days IS NULL)
);
SELECT app_enable_provider_rls('price_list_items');

-- 一張工單只有一份報價。
CREATE TABLE quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  work_order_id uuid NOT NULL,
  current_version integer NOT NULL CHECK (current_version >= 1),
  created_at timestamptz NOT NULL,
  UNIQUE (work_order_id),
  UNIQUE (provider_id, id),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id)
);
SELECT app_enable_provider_rls('quotes');

CREATE TABLE quote_versions (
  provider_id uuid NOT NULL REFERENCES providers(id),
  quote_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (quote_id, version),
  UNIQUE (provider_id, quote_id, version),
  FOREIGN KEY (provider_id, quote_id) REFERENCES quotes (provider_id, id)
);
SELECT app_enable_provider_rls('quote_versions');
REVOKE UPDATE, DELETE ON quote_versions FROM equiplog_app;
CREATE TRIGGER quote_versions_append_only
  BEFORE UPDATE OR DELETE ON quote_versions
  FOR EACH ROW EXECUTE FUNCTION app_forbid_modification();

CREATE TABLE quote_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  quote_id uuid NOT NULL,
  version integer NOT NULL,
  position smallint NOT NULL CHECK (position >= 1),
  kind text NOT NULL CHECK (kind IN ('part', 'labor', 'visit_fee', 'other')),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  unit text CHECK (length(btrim(unit)) > 0),
  quantity numeric(8, 2) NOT NULL CHECK (quantity > 0),
  unit_price integer NOT NULL CHECK (unit_price >= 0),
  price_list_item_id uuid,
  UNIQUE (quote_id, version, position),
  UNIQUE (provider_id, id),
  FOREIGN KEY (provider_id, quote_id, version) REFERENCES quote_versions (provider_id, quote_id, version)
);
SELECT app_enable_provider_rls('quote_lines');
REVOKE UPDATE, DELETE ON quote_lines FROM equiplog_app;
CREATE TRIGGER quote_lines_append_only
  BEFORE UPDATE OR DELETE ON quote_lines
  FOR EACH ROW EXECUTE FUNCTION app_forbid_modification();

-- 授權人（authorizer_*）是客戶或據點的聯絡人快照，不是巡機簿的使用者；憑證是上傳的截圖或照片。
CREATE TABLE quote_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  quote_line_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved', 'declined')),
  method text NOT NULL CHECK (method IN ('phone', 'line', 'on_site_signature', 'written')),
  authorizer_name text NOT NULL CHECK (length(btrim(authorizer_name)) > 0),
  authorizer_phone text,
  authorizer_role text,
  authorized_at timestamptz NOT NULL,
  evidence_file_id uuid,
  recorded_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (provider_id, quote_line_id) REFERENCES quote_lines (provider_id, id),
  FOREIGN KEY (provider_id, evidence_file_id) REFERENCES files (provider_id, id)
);
CREATE INDEX quote_authorizations_quote_line_id_idx ON quote_authorizations (quote_line_id);
SELECT app_enable_provider_rls('quote_authorizations');
REVOKE UPDATE, DELETE ON quote_authorizations FROM equiplog_app;
CREATE TRIGGER quote_authorizations_append_only
  BEFORE UPDATE OR DELETE ON quote_authorizations
  FOR EACH ROW EXECUTE FUNCTION app_forbid_modification();
