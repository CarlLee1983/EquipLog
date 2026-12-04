-- t031_02：工單上記「計費明細已列月結」旗標。
-- 完工後修正（用料、工時、檢查、授權）要在明細已列月結時擋下（billing_locked）；原本由 work-orders 直接查 billing_details，
-- 造成 work-orders 與 billing 互相依賴。改成月結單確認（billing）在同一交易把旗標寫到工單，work-orders 只讀自己的欄位。
-- 明細一旦列月結就不會回到未列月結（t026_01 的 trigger），所以旗標只會由 false 變 true。
ALTER TABLE work_orders ADD COLUMN billing_locked boolean NOT NULL DEFAULT false;
UPDATE work_orders SET billing_locked = true
  WHERE id IN (SELECT work_order_id FROM billing_details WHERE status <> 'unbilled');
