-- t020_01：到場、到場的技師、檢查、檢查照片、用料、工時（GLOSSARY「到場」）。
-- 一張工單可有多次到場，每次獨立一列；檢查、用料、工時都記在到場下並指定設備（equipment_id NOT NULL），
-- 這樣設備履歷與「同一設備的用料」才能跨工單查詢。
-- 設備是否在工單據點由程式檢查：設備日後可搬到別的據點，歷史紀錄不能因此失效（同 t019 work_order_equipment）。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

CREATE TABLE visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  work_order_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  CHECK (ended_at IS NULL OR ended_at >= started_at),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX visits_work_order_id_idx ON visits (work_order_id);
SELECT app_enable_provider_rls('visits');

-- 到場的技師：每次到場一位主責（lead）、可有協助（assistant）；各自的工時只能記在這些人身上。
CREATE TABLE visit_technicians (
  provider_id uuid NOT NULL REFERENCES providers(id),
  visit_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts(id),
  role text NOT NULL CHECK (role IN ('lead', 'assistant')),
  PRIMARY KEY (visit_id, account_id),
  FOREIGN KEY (provider_id, visit_id) REFERENCES visits (provider_id, id)
);
CREATE UNIQUE INDEX visit_technicians_one_lead_idx ON visit_technicians (visit_id) WHERE role = 'lead';
CREATE INDEX visit_technicians_account_id_idx ON visit_technicians (account_id);
SELECT app_enable_provider_rls('visit_technicians');

CREATE TABLE visit_inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  visit_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  observation text NOT NULL CHECK (length(btrim(observation)) > 0),
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (provider_id, visit_id) REFERENCES visits (provider_id, id),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX visit_inspections_visit_id_idx ON visit_inspections (visit_id);
CREATE INDEX visit_inspections_equipment_id_idx ON visit_inspections (equipment_id);
SELECT app_enable_provider_rls('visit_inspections');

CREATE TABLE visit_inspection_photos (
  provider_id uuid NOT NULL REFERENCES providers(id),
  inspection_id uuid NOT NULL,
  file_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position >= 0),
  PRIMARY KEY (inspection_id, file_id),
  FOREIGN KEY (provider_id, inspection_id) REFERENCES visit_inspections (provider_id, id),
  FOREIGN KEY (provider_id, file_id) REFERENCES files (provider_id, id)
);
SELECT app_enable_provider_rls('visit_inspection_photos');

CREATE TABLE visit_parts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  visit_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  quantity numeric(8, 2) NOT NULL CHECK (quantity > 0),
  unit text CHECK (length(btrim(unit)) > 0),
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (provider_id, visit_id) REFERENCES visits (provider_id, id),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id)
);
CREATE INDEX visit_parts_visit_id_idx ON visit_parts (visit_id);
CREATE INDEX visit_parts_equipment_id_idx ON visit_parts (equipment_id);
SELECT app_enable_provider_rls('visit_parts');

-- 工時：每位技師在每次到場對每台設備一列，單位 0.5 小時；重記同一列即覆寫。
CREATE TABLE visit_labor (
  provider_id uuid NOT NULL REFERENCES providers(id),
  visit_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  account_id uuid NOT NULL,
  hours numeric(4, 1) NOT NULL CHECK (hours > 0 AND hours <= 24 AND hours * 2 = trunc(hours * 2)),
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (visit_id, equipment_id, account_id),
  FOREIGN KEY (provider_id, visit_id) REFERENCES visits (provider_id, id),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id),
  FOREIGN KEY (visit_id, account_id) REFERENCES visit_technicians (visit_id, account_id)
);
CREATE INDEX visit_labor_equipment_id_idx ON visit_labor (equipment_id);
SELECT app_enable_provider_rls('visit_labor');
