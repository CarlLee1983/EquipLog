-- t031_01：報價沒有對應項目的收費項目（先做先記）以價目表標準價計價，沒有報價項目可連（規格故事 35、62）。
ALTER TABLE billing_details ALTER COLUMN quote_line_id DROP NOT NULL;
