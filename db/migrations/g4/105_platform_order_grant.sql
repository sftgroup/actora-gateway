-- ---------------------------------------------------------------------------
-- 105: 平台订单授予标记（P9 对账）
-- ---------------------------------------------------------------------------
-- `payment_intents` 的 paid 只代表「链上付款已验证且状态已 CAS」，授予动作
-- （写 tenant_credits / 绑定套餐）在同一事务内完成。为了让定期对账能区分
-- 「已付款但未授予」，新增 `granted_at`：
--   · 新订单：授予成功后与 paid 状态同事务写入；
--   · 存量订单：历史代码在事务内授予，迁移时按 paid_at 回填，避免上线即误报；
--   · 对账：paid 且 granted_at 为空超过宽限期 → 告警人工核查。
-- ---------------------------------------------------------------------------

ALTER TABLE payment_intents
  ADD COLUMN IF NOT EXISTS granted_at TIMESTAMPTZ;

COMMENT ON COLUMN payment_intents.granted_at IS
  'P9: 平台订单授予完成时间（pack 写 tenant_credits / plan 绑定套餐），与 paid 状态同事务';

UPDATE payment_intents
   SET granted_at = COALESCE(paid_at, updated_at, NOW())
 WHERE status = 'paid'
   AND granted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_payment_intents_paid_ungranted
  ON payment_intents (paid_at)
  WHERE status = 'paid' AND granted_at IS NULL;
