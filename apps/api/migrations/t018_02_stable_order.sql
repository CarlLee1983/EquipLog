-- t018_02：設備與設備種類的穩定排序。
-- 時間欄位由注入的時鐘寫入，同一時刻建立的列 created_at 相同，用 id 或名稱決勝會讓列表順序與建立順序無關；
-- 改用遞增的 seq（建立順序）排序，同 t017_02。t018_01 已套用，不修改。files 沒有列表，不需要。

ALTER TABLE equipment_categories ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
ALTER TABLE equipment ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
