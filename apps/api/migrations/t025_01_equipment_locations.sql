-- t025_01：設備位置歷程（GLOSSARY「位置歷程」）。
-- 每台設備每個據點一段期間；目前所在的那段 ended_at 為 NULL，且每台設備至多一段（部分唯一索引）。
-- equipment.site_id 仍是「目前據點」，搬店時與這張表在同一個交易內一起改。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

CREATE TABLE equipment_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  equipment_id uuid NOT NULL,
  site_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  CHECK (ended_at IS NULL OR ended_at >= started_at),
  FOREIGN KEY (provider_id, equipment_id) REFERENCES equipment (provider_id, id),
  FOREIGN KEY (provider_id, site_id) REFERENCES sites (provider_id, id)
);
CREATE INDEX equipment_locations_equipment_id_idx ON equipment_locations (equipment_id);
CREATE UNIQUE INDEX equipment_locations_one_open_idx ON equipment_locations (equipment_id) WHERE ended_at IS NULL;
SELECT app_enable_provider_rls('equipment_locations');

-- 既有設備：從建立時間起在目前據點。
INSERT INTO equipment_locations (provider_id, equipment_id, site_id, started_at)
SELECT provider_id, id, site_id, created_at FROM equipment ORDER BY seq;
