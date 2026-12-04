-- t030_01：定保任務（GLOSSARY「定保任務」）、檢查結果、工單的來源工單，以及每維保商的產生範圍天數。
-- 定保任務 = 排程對某台設備、某個到期日要做的一次保養；唯一鍵 (schedule_id, equipment_id, due_on) 讓每日產生作業重跑不重複，
-- 任務列也永遠留著：被取消的定保工單因此不會被重新產生。同據點同到期日的任務掛在同一張定保工單上。
-- 任務存「建立當下」的範本版本複製（名稱與項目），之後範本修改不影響已產生的任務；項目以陣列位置辨識（同 t029）。
-- 檢查結果每個項目一列（技師重記即覆寫），abnormal 在寫入時依任務複製的項目範圍判定，之後不隨範本變動。
-- source_work_order_id：巡檢異常另開的急修工單記下它的來源工單。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

-- 每日產生「未來 N 天內到期」的任務；預設 14 天，目前只能用擁有者連線改（同 rework_window_days）。
ALTER TABLE providers ADD COLUMN maintenance_horizon_days integer NOT NULL DEFAULT 14 CHECK (maintenance_horizon_days BETWEEN 1 AND 365);

ALTER TABLE work_orders
  ADD COLUMN source_work_order_id uuid,
  ADD CONSTRAINT work_orders_source_fkey FOREIGN KEY (provider_id, source_work_order_id) REFERENCES work_orders (provider_id, id),
  ADD CONSTRAINT work_orders_source_not_self_check CHECK (source_work_order_id IS NULL OR source_work_order_id <> id);

CREATE TABLE maintenance_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  schedule_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  due_on date NOT NULL,
  work_order_id uuid NOT NULL,
  template_id uuid NOT NULL,
  template_version integer NOT NULL,
  template_name text NOT NULL CHECK (length(btrim(template_name)) > 0),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) > 0),
  -- 從異常另開的急修工單；每個任務最多一張。
  follow_up_work_order_id uuid UNIQUE,
  created_at timestamptz NOT NULL,
  UNIQUE (schedule_id, equipment_id, due_on),
  UNIQUE (provider_id, id),
  FOREIGN KEY (provider_id, schedule_id) REFERENCES maintenance_schedules (provider_id, id),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id),
  FOREIGN KEY (provider_id, follow_up_work_order_id) REFERENCES work_orders (provider_id, id),
  FOREIGN KEY (template_id, template_version) REFERENCES maintenance_template_versions (template_id, version)
);
CREATE INDEX maintenance_tasks_work_order_id_idx ON maintenance_tasks (work_order_id);
CREATE INDEX maintenance_tasks_equipment_id_idx ON maintenance_tasks (equipment_id);
CREATE INDEX maintenance_tasks_due_on_idx ON maintenance_tasks (due_on);
SELECT app_enable_provider_rls('maintenance_tasks');

CREATE TABLE maintenance_task_results (
  provider_id uuid NOT NULL REFERENCES providers(id),
  task_id uuid NOT NULL,
  item_index smallint NOT NULL CHECK (item_index >= 0),
  -- 依項目類型：check 為 boolean、number 為數字、text 為字串、photo 為檔案 id 陣列。
  value jsonb NOT NULL,
  abnormal boolean NOT NULL,
  recorded_by uuid NOT NULL REFERENCES accounts(id),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (task_id, item_index),
  FOREIGN KEY (provider_id, task_id) REFERENCES maintenance_tasks (provider_id, id)
);
SELECT app_enable_provider_rls('maintenance_task_results');
