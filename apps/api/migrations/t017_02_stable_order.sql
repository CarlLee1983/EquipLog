-- t017_02：客戶、據點、聯絡人的穩定排序。
-- 時間欄位由注入的時鐘寫入，同一時刻建立的列 created_at 相同，用隨機 uuid 決勝會讓列表順序不確定；
-- 改用遞增的 seq（建立順序）排序。t017_01 已套用，不修改。

ALTER TABLE customers ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
ALTER TABLE sites ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
ALTER TABLE contacts ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
