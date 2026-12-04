-- t018_01：檔案、設備種類、設備（GLOSSARY「設備」）。
-- 檔案：物件存在 S3 相容儲存，路徑 <維保商 id>/files/<檔案 id>；資料庫只存中繼資料。檔案 id 由呼叫端產生，
-- 讓離線重送同一個 id 不會產生第二份（規格「照片先建記錄，再以照片 ID 冪等上傳」）。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

CREATE TABLE files (
  id uuid PRIMARY KEY,
  provider_id uuid NOT NULL REFERENCES providers(id),
  content_type text NOT NULL CHECK (length(btrim(content_type)) > 0),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  UNIQUE (provider_id, id)
);
SELECT app_enable_provider_rls('files');

CREATE TABLE equipment_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL,
  UNIQUE (provider_id, id),
  UNIQUE (provider_id, name)
);
SELECT app_enable_provider_rls('equipment_categories');

CREATE TABLE equipment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  site_id uuid NOT NULL,
  category_id uuid NOT NULL,
  brand text CHECK (length(btrim(brand)) > 0),
  model text CHECK (length(btrim(model)) > 0),
  -- 原廠序號只是參考資料，可能沒有或有誤，所以不設唯一約束；重複只提醒。
  serial_number text CHECK (length(btrim(serial_number)) > 0),
  aliases text[] NOT NULL DEFAULT '{}',
  location text CHECK (length(btrim(location)) > 0),
  warranty_expires_on date,
  photo_file_id uuid,
  created_at timestamptz NOT NULL,
  FOREIGN KEY (provider_id, site_id) REFERENCES sites (provider_id, id),
  FOREIGN KEY (provider_id, category_id) REFERENCES equipment_categories (provider_id, id),
  FOREIGN KEY (provider_id, photo_file_id) REFERENCES files (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX equipment_site_id_idx ON equipment (site_id);
CREATE INDEX equipment_serial_number_idx ON equipment (lower(serial_number));
SELECT app_enable_provider_rls('equipment');
