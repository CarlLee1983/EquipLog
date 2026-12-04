-- t017_01：客戶、據點、聯絡人（GLOSSARY「客戶」「據點」）。
-- 據點.customer_id 為 NULL 即「客戶待確認」。聯絡人屬於客戶或據點其一。
-- 複合外鍵 (provider_id, 父 id) 讓資料庫保證子列與父列同屬一家維保商：外鍵檢查不受 RLS 約束，
-- 只靠單欄外鍵的話，猜到別家維保商的客戶 id 就能把自己的據點掛上去。

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  brand_name text NOT NULL CHECK (length(btrim(brand_name)) > 0),
  tax_id text CHECK (tax_id ~ '^[0-9]{8}$'),
  invoice_title text CHECK (length(btrim(invoice_title)) > 0),
  -- 結帳日：每月幾號結帳；31 即月底（當月沒有該日時也取月底），預設值由應用程式寫入。
  billing_day smallint NOT NULL CHECK (billing_day BETWEEN 1 AND 31),
  created_at timestamptz NOT NULL,
  CHECK (tax_id IS NOT NULL OR invoice_title IS NOT NULL),
  UNIQUE (provider_id, id)
);
SELECT app_enable_provider_rls('customers');

CREATE TABLE sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  customer_id uuid,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  address text NOT NULL CHECK (length(btrim(address)) > 0),
  phone text CHECK (length(btrim(phone)) > 0),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (provider_id, customer_id) REFERENCES customers (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX sites_customer_id_idx ON sites (customer_id);
SELECT app_enable_provider_rls('sites');

CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  customer_id uuid,
  site_id uuid,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  phone text CHECK (length(btrim(phone)) > 0),
  role text CHECK (length(btrim(role)) > 0),
  created_at timestamptz NOT NULL,
  CHECK (num_nonnulls(customer_id, site_id) = 1),
  FOREIGN KEY (provider_id, customer_id) REFERENCES customers (provider_id, id),
  FOREIGN KEY (provider_id, site_id) REFERENCES sites (provider_id, id)
);
CREATE INDEX contacts_customer_id_idx ON contacts (customer_id);
CREATE INDEX contacts_site_id_idx ON contacts (site_id);
SELECT app_enable_provider_rls('contacts');
