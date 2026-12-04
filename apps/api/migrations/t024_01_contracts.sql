-- t024_01：合約與涵蓋（GLOSSARY「合約」）。
-- 合約屬於一個客戶、一段期間（起訖日皆含），附工資／料件／到場費三個涵蓋開關，涵蓋一份明確的設備清單。
-- 同一台設備的有效期間不得重疊：contract_equipment.coverage 是「合約期間」與「設備換客戶日」交集後的有效涵蓋區間，
-- 由程式維護，排除約束保證同一台設備的區間不重疊。約束設為 DEFERRABLE INITIALLY DEFERRED：
-- 交易內先寫完再由程式查出重疊的設備回報給使用者，並行的交易在 COMMIT 時仍由資料庫擋下。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  customer_id uuid NOT NULL,
  start_on date NOT NULL,
  end_on date NOT NULL,
  covers_labor boolean NOT NULL,
  covers_parts boolean NOT NULL,
  covers_visit_fee boolean NOT NULL,
  -- 續約時指向舊合約；只是來源紀錄，兩份合約各自獨立。
  renewed_from_id uuid,
  created_at timestamptz NOT NULL,
  CHECK (end_on >= start_on),
  FOREIGN KEY (provider_id, customer_id) REFERENCES customers (provider_id, id),
  FOREIGN KEY (provider_id, renewed_from_id) REFERENCES contracts (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX contracts_customer_id_idx ON contracts (customer_id);
SELECT app_enable_provider_rls('contracts');

CREATE TABLE contract_equipment (
  provider_id uuid NOT NULL REFERENCES providers(id),
  contract_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  -- 設備換到其他客戶的那一天：該日起不再涵蓋（NULL 表示沒換過）。
  moved_on date,
  -- 有效涵蓋區間 [起, 迄)：合約 [start_on, end_on + 1) 與 moved_on 之前的交集；可能是空區間。
  coverage daterange NOT NULL,
  PRIMARY KEY (contract_id, equipment_id),
  FOREIGN KEY (provider_id, contract_id) REFERENCES contracts (provider_id, id),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id),
  EXCLUDE USING gist (equipment_id WITH =, coverage WITH &&) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX contract_equipment_equipment_id_idx ON contract_equipment (equipment_id);
SELECT app_enable_provider_rls('contract_equipment');
