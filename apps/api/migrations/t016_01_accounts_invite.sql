-- t016_01：邀請帳號與停用帳號。
-- 邀請：負責人建立邀請（帶角色），受邀者持權杖設定密碼後才建立帳號；權杖只存雜湊。
-- 停用：accounts.disabled_at 有值即停用；登入與 session 解析的兩個 SECURITY DEFINER 函式都排除停用帳號。

ALTER TABLE accounts ADD COLUMN disabled_at timestamptz;

CREATE TABLE account_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  email text NOT NULL CHECK (email = lower(btrim(email)) AND email <> ''),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  roles text[] NOT NULL CHECK (cardinality(roles) > 0 AND roles <@ ARRAY['owner', 'counter', 'technician', 'reconciler']),
  token_hash text NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz
);
SELECT app_enable_provider_rls('account_invitations');

-- 受邀者尚未登入、不知道維保商，所以以權杖雜湊查邀請走 SECURITY DEFINER；只回傳「找到哪份邀請、屬於哪家維保商」。
CREATE FUNCTION app_find_invitation(p_token_hash text, p_now timestamptz)
  RETURNS TABLE (invitation_id uuid, provider_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT i.id, i.provider_id FROM account_invitations i
        WHERE i.token_hash = p_token_hash AND i.accepted_at IS NULL AND i.expires_at > p_now $$;
REVOKE ALL ON FUNCTION app_find_invitation(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_find_invitation(text, timestamptz) TO equiplog_app;

CREATE OR REPLACE FUNCTION app_find_login_account(p_email text)
  RETURNS TABLE (account_id uuid, provider_id uuid, password_hash text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT a.id, a.provider_id, a.password_hash FROM accounts a WHERE a.email = p_email AND a.disabled_at IS NULL $$;

CREATE OR REPLACE FUNCTION app_resolve_session(p_token_hash text, p_now timestamptz)
  RETURNS TABLE (account_id uuid, provider_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT s.account_id, s.provider_id FROM sessions s JOIN accounts a ON a.id = s.account_id
        WHERE s.token_hash = p_token_hash AND s.expires_at > p_now AND a.disabled_at IS NULL $$;
