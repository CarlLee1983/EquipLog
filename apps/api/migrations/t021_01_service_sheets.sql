-- t021_01：工單的暫停／取消／未簽收完工欄位，以及服務單版本（GLOSSARY「服務單」）。
-- 暫停欄位只在狀態為 on_hold 時有值（責任人與追蹤日必填）；取消原因與完工時未簽收的理由各自成對。
-- 服務單版本：snapshot 是凍結當下工單內容（據點、客戶、報修、所有到場與其檢查、用料、工時）的 JSON，
-- content_hash 是它的雜湊，簽收時用來確認簽的就是看到的那一版。
-- 已簽收的版本不可變：trigger 連資料表擁有者也擋下 UPDATE 與 DELETE。未簽收的版本（每張工單最多一個、且一定是最新一版）
-- 在簽收前可隨內容修改就地更新；簽收時一次寫入簽收人、時間與凍結的 PDF，之後任何修改都改開下一版。
-- 複合外鍵 (provider_id, 父 id) 的理由同 t017：外鍵檢查不受 RLS 約束。

ALTER TABLE work_orders
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancel_reason text CHECK (length(btrim(cancel_reason)) > 0),
  ADD COLUMN unsigned_reason text CHECK (length(btrim(unsigned_reason)) > 0),
  ADD COLUMN hold_reason text CHECK (hold_reason IN ('waiting_parts', 'awaiting_quote_approval', 'awaiting_callback')),
  ADD COLUMN hold_responsible_id uuid REFERENCES accounts(id),
  ADD COLUMN hold_follow_up_on date,
  ADD COLUMN hold_note text CHECK (length(btrim(hold_note)) > 0),
  ADD CONSTRAINT work_orders_cancel_pair_check CHECK ((cancelled_at IS NULL) = (cancel_reason IS NULL)),
  ADD CONSTRAINT work_orders_unsigned_reason_completed_check CHECK (unsigned_reason IS NULL OR status = 'completed'),
  ADD CONSTRAINT work_orders_hold_check CHECK (
    (status = 'on_hold') = (hold_reason IS NOT NULL)
    AND (hold_reason IS NULL) = (hold_responsible_id IS NULL)
    AND (hold_reason IS NULL) = (hold_follow_up_on IS NULL)
    AND (hold_reason IS NOT NULL OR hold_note IS NULL)
  );
CREATE INDEX work_orders_hold_follow_up_idx ON work_orders (hold_follow_up_on, seq) WHERE status = 'on_hold';

CREATE TABLE service_sheet_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES providers(id),
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  work_order_id uuid NOT NULL,
  version_no integer NOT NULL CHECK (version_no > 0),
  snapshot jsonb NOT NULL,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL,
  signed_at timestamptz,
  signer_name text CHECK (length(btrim(signer_name)) > 0),
  signer_phone text,
  signer_role text,
  signed_by uuid REFERENCES accounts(id),
  signature_file_id uuid,
  pdf_file_id uuid,
  CHECK (
    (signed_at IS NULL) = (signer_name IS NULL)
    AND (signed_at IS NULL) = (signed_by IS NULL)
    AND (signed_at IS NULL) = (pdf_file_id IS NULL)
    AND (signed_at IS NOT NULL OR (signer_phone IS NULL AND signer_role IS NULL AND signature_file_id IS NULL))
  ),
  FOREIGN KEY (provider_id, work_order_id) REFERENCES work_orders (provider_id, id),
  FOREIGN KEY (provider_id, signature_file_id) REFERENCES files (provider_id, id),
  FOREIGN KEY (provider_id, pdf_file_id) REFERENCES files (provider_id, id),
  UNIQUE (work_order_id, version_no),
  UNIQUE (provider_id, id)
);
-- 每張工單最多一個未簽收版本：並行建立時後到的由資料庫擋下。
CREATE UNIQUE INDEX service_sheet_versions_one_unsigned_idx ON service_sheet_versions (work_order_id) WHERE signed_at IS NULL;
SELECT app_enable_provider_rls('service_sheet_versions');
REVOKE DELETE ON service_sheet_versions FROM equiplog_app;

CREATE FUNCTION app_guard_service_sheet() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'service_sheet_versions 不得刪除';
  END IF;
  IF OLD.signed_at IS NOT NULL THEN
    RAISE EXCEPTION '已簽收的服務單版本不可修改';
  END IF;
  IF NEW.provider_id <> OLD.provider_id OR NEW.work_order_id <> OLD.work_order_id OR NEW.version_no <> OLD.version_no
     OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION '服務單版本的歸屬與版次不可修改';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER service_sheet_versions_guard
  BEFORE UPDATE OR DELETE ON service_sheet_versions
  FOR EACH ROW EXECUTE FUNCTION app_guard_service_sheet();
