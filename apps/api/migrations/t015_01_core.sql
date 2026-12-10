-- t015_01：骨架。維保商、帳號、登入 session，以及 RLS 範式（ADR 0001）。
--
-- RLS 範式：
--   * 每張屬於維保商的表帶 provider_id uuid NOT NULL REFERENCES providers(id)。
--   * 建表後呼叫 SELECT app_enable_provider_rls('表名')：啟用 RLS、建立隔離 policy、授權給 app 角色。
--   * app 角色（equiplog_app）不是擁有者、無 BYPASSRLS；每個交易先 set_config('app.provider_id', ..., true)。
--   * 尚未設定維保商時 app_current_provider_id() 為 NULL，任何列都不符合 policy（預設拒絕）。
-- 時間欄位一律由應用程式以注入的時鐘寫入，不用 now() 預設值，方便測試控制時間。

CREATE FUNCTION app_current_provider_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.provider_id', true), '')::uuid $$;

CREATE FUNCTION app_enable_provider_rls(tbl regclass) RETURNS void
  LANGUAGE plpgsql
  AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format(
    'CREATE POLICY provider_isolation ON %s USING (provider_id = app_current_provider_id()) WITH CHECK (provider_id = app_current_provider_id())',
    tbl
  );
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO equiplog_app', tbl);
END
$$;
REVOKE ALL ON FUNCTION app_enable_provider_rls(regclass) FROM PUBLIC;

CREATE TABLE providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL
);
-- providers 自己沒有 provider_id，隔離條件是 id；app 只能讀自己那一列，建立維保商走擁有者連線（管理指令）。
ALTER TABLE providers ENABLE ROW LEVEL SECURITY;
CREATE POLICY provider_isolation ON providers FOR SELECT USING (id = app_current_provider_id());
GRANT SELECT ON providers TO equiplog_app;

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  email text NOT NULL CHECK (email = lower(btrim(email)) AND email <> ''),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  password_hash text NOT NULL,
  roles text[] NOT NULL CHECK (cardinality(roles) > 0 AND roles <@ ARRAY['owner', 'counter', 'technician', 'reconciler']),
  created_at timestamptz NOT NULL,
  -- 一個帳號只屬於一家維保商，登入身分（email）全系統唯一。
  UNIQUE (email)
);
SELECT app_enable_provider_rls('accounts');

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider_id uuid NOT NULL REFERENCES providers(id),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_account_id_idx ON sessions (account_id);
SELECT app_enable_provider_rls('sessions');

-- 登入前尚不知道維保商，所以這兩個查詢以擁有者權限（SECURITY DEFINER）執行，是 app 角色唯一能跨維保商讀取的入口，
-- 只回傳「判定身分」所需的最少欄位。新增這類函式要在 PR 說明理由。
CREATE FUNCTION app_find_login_account(p_email text)
  RETURNS TABLE (account_id uuid, provider_id uuid, password_hash text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT a.id, a.provider_id, a.password_hash FROM accounts a WHERE a.email = p_email $$;

CREATE FUNCTION app_resolve_session(p_token_hash text, p_now timestamptz)
  RETURNS TABLE (account_id uuid, provider_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT s.account_id, s.provider_id FROM sessions s WHERE s.token_hash = p_token_hash AND s.expires_at > p_now $$;

REVOKE ALL ON FUNCTION app_find_login_account(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_resolve_session(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_find_login_account(text) TO equiplog_app;
GRANT EXECUTE ON FUNCTION app_resolve_session(text, timestamptz) TO equiplog_app;
