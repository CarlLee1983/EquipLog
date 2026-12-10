-- t016_02：操作紀錄（GLOSSARY「操作紀錄」）：誰、何時、改了什麼、前後值，只增不刪。
-- 只增不刪有兩層：app 角色沒有 UPDATE / DELETE 權限；trigger 連資料表擁有者的修改與刪除也擋下。
-- 之後的票（金額、授權、合約…）直接寫入這張表，不另建紀錄表。

CREATE TABLE operation_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  provider_id uuid NOT NULL REFERENCES providers(id),
  actor_account_id uuid NOT NULL REFERENCES accounts(id),
  action text NOT NULL CHECK (length(btrim(action)) > 0),
  target_type text NOT NULL CHECK (length(btrim(target_type)) > 0),
  target_id uuid NOT NULL,
  before jsonb,
  after jsonb,
  created_at timestamptz NOT NULL
);
CREATE INDEX operation_log_provider_seq_idx ON operation_log (provider_id, seq DESC);
SELECT app_enable_provider_rls('operation_log');
REVOKE UPDATE, DELETE ON operation_log FROM equiplog_app;

CREATE FUNCTION app_forbid_modification() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION '% 只增不刪：不得 %', TG_TABLE_NAME, TG_OP;
END
$$;
CREATE TRIGGER operation_log_append_only
  BEFORE UPDATE OR DELETE ON operation_log
  FOR EACH ROW EXECUTE FUNCTION app_forbid_modification();
