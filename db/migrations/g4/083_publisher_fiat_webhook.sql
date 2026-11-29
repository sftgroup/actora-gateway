-- ---------------------------------------------------------------------------
-- 083_publisher_fiat_webhook.sql — 发布者收款回调（平台不代收）
-- ---------------------------------------------------------------------------
-- 法币订阅由开发者自备收款通道（079 payment_link_url）：平台只跳转、不持有
-- 资金。为让「付款 → 平台内可访问」闭环，发布者把自己的支付事件回传到网关，
-- 平台只落订阅记录（provider='publisher'），不碰钱、不结汇。
--
-- 1) agent_listings.payment_webhook_secret —— 每个上架记录的回调签名密钥
--    （Stripe webhook secret 或自定义 HMAC 密钥），仅所有者可写、永不回显。
-- 2) fiat_subscriptions.last_event_id —— 事件级幂等：同一事件重投不重复续期。
-- ---------------------------------------------------------------------------

ALTER TABLE agent_listings ADD COLUMN IF NOT EXISTS payment_webhook_secret TEXT;

ALTER TABLE agent_listings DROP CONSTRAINT IF EXISTS agent_listings_payment_webhook_secret_ck;
ALTER TABLE agent_listings ADD CONSTRAINT agent_listings_payment_webhook_secret_ck
  CHECK (
    payment_webhook_secret IS NULL
    OR char_length(payment_webhook_secret) BETWEEN 16 AND 200
  );

ALTER TABLE fiat_subscriptions ADD COLUMN IF NOT EXISTS last_event_id TEXT;
