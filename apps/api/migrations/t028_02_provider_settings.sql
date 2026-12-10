-- t028_02：維保商設定（回修提示天數，規格「回修」每維保商可設定）。
-- app 角色對 providers 原本只能讀（t015_01）；這裡只開放 rework_window_days 一個欄位的更新，且只限自己那一列，
-- 名稱與建立時間仍只有擁有者連線（管理指令）能改。
GRANT UPDATE (rework_window_days) ON providers TO equiplog_app;
CREATE POLICY provider_settings_update ON providers FOR UPDATE
  USING (id = app_current_provider_id()) WITH CHECK (id = app_current_provider_id());
