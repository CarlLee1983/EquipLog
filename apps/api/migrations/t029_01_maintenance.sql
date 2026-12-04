-- t029_01：保養範本（版本）與排程（GLOSSARY「保養範本」「排程」）。
-- 範本的每次修改新增一列版本，舊版本只增不刪（定保工單要複製建立當下的版本）：app 角色沒有 UPDATE / DELETE，
-- trigger 連擁有者也擋；範本主表只有 id，名稱與項目都在版本上，目前版本 = 最大的 version。
-- 排程屬於一份合約，涵蓋合約內的一組設備；只存 template_id，定保工單建立時才取當下的範本版本。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

CREATE TABLE maintenance_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  created_at timestamptz NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  UNIQUE (provider_id, id)
);
SELECT app_enable_provider_rls('maintenance_templates');

CREATE TABLE maintenance_template_versions (
  provider_id uuid NOT NULL REFERENCES providers(id),
  template_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  -- 項目陣列：{ name, type: check|number|text|photo, required, unit?, min?, max? }，格式由 API 驗證。
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) > 0),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (template_id, version),
  FOREIGN KEY (provider_id, template_id) REFERENCES maintenance_templates (provider_id, id)
);
SELECT app_enable_provider_rls('maintenance_template_versions');
REVOKE UPDATE, DELETE ON maintenance_template_versions FROM equiplog_app;
CREATE TRIGGER maintenance_template_versions_append_only
  BEFORE UPDATE OR DELETE ON maintenance_template_versions
  FOR EACH ROW EXECUTE FUNCTION app_forbid_modification();

CREATE TABLE maintenance_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  contract_id uuid NOT NULL,
  template_id uuid NOT NULL,
  interval_months smallint NOT NULL CHECK (interval_months BETWEEN 1 AND 120),
  -- 起訖日皆含；到期日 = 起始日 + k × 週期（固定日曆），不超過結束日。期間必須落在合約內，由程式在鎖住合約後檢查。
  start_on date NOT NULL,
  end_on date NOT NULL,
  created_at timestamptz NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  CHECK (end_on >= start_on),
  FOREIGN KEY (provider_id, contract_id) REFERENCES contracts (provider_id, id),
  FOREIGN KEY (provider_id, template_id) REFERENCES maintenance_templates (provider_id, id),
  UNIQUE (provider_id, id)
);
CREATE INDEX maintenance_schedules_contract_id_idx ON maintenance_schedules (contract_id);
SELECT app_enable_provider_rls('maintenance_schedules');

CREATE TABLE maintenance_schedule_equipment (
  provider_id uuid NOT NULL REFERENCES providers(id),
  schedule_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  PRIMARY KEY (schedule_id, equipment_id),
  FOREIGN KEY (provider_id, schedule_id) REFERENCES maintenance_schedules (provider_id, id),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id)
);
SELECT app_enable_provider_rls('maintenance_schedule_equipment');
