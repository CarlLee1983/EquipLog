-- t022_01：離線草稿重送的冪等鍵。技師手機端為每筆新增（到場、檢查、用料）產生請求識別碼，
-- 重送同一識別碼不會多一筆、回的是原結果。範圍是 (維保商, 記錄者, 識別碼)：別人的識別碼不會撞到自己的。
-- 欄位可為空（舊流程與櫃檯端不帶識別碼）；UNIQUE 對 NULL 不視為相等，所以不帶識別碼的列互不影響。
-- 工時（visit_labor 主鍵覆寫）與修改到場時段本來就冪等，不需要識別碼。

ALTER TABLE visits ADD COLUMN client_request_id uuid;
ALTER TABLE visits ADD CONSTRAINT visits_client_request_key UNIQUE (provider_id, created_by, client_request_id);

ALTER TABLE visit_inspections ADD COLUMN client_request_id uuid;
ALTER TABLE visit_inspections ADD CONSTRAINT visit_inspections_client_request_key UNIQUE (provider_id, created_by, client_request_id);

ALTER TABLE visit_parts ADD COLUMN client_request_id uuid;
ALTER TABLE visit_parts ADD CONSTRAINT visit_parts_client_request_key UNIQUE (provider_id, created_by, client_request_id);
