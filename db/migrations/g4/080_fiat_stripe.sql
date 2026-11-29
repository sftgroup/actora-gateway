-- ---------------------------------------------------------------------------
-- 080_fiat_stripe.sql — 法币（Stripe）订阅重新接回：幂等约束
-- ---------------------------------------------------------------------------
-- 2026-11-01：payments 0.3.0 移除 Stripe rail 后，网关重新自建法币通道
-- （gateway/src/services/stripe.ts + fiat-webhook.ts）。落账仍复用既有
-- fiat_subscriptions / fiat_payouts，本迁移只补两个幂等索引：
--   1) fiat_payouts.invoice_id 唯一 —— 同一期账单只记一条应收（event 重投安全）
--   2) fiat_subscriptions.provider_sub_id 查询索引 —— webhook 按订阅 id 反查
-- 不改列、不动历史数据。
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX IF NOT EXISTS uq_fiat_payouts_invoice
  ON fiat_payouts(invoice_id) WHERE invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fiat_subs_provider_sub
  ON fiat_subscriptions(provider_sub_id);
