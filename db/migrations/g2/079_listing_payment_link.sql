-- ---------------------------------------------------------------------------
-- 079_listing_payment_link.sql — 开发者自备法币收款链接（BYO，平台不代收）
-- ---------------------------------------------------------------------------
-- 平台不碰钱：开发者填自己的 Stripe Payment Link / 其他收款页，平台只做展示
-- 与跳转，不参与资金流、不校验到账。仅允许 https（http 无法保证传输安全）。
-- 该字段可随时清空（置 NULL），不影响上架状态与探活。
-- ---------------------------------------------------------------------------

ALTER TABLE agent_listings ADD COLUMN IF NOT EXISTS payment_link_url TEXT;

ALTER TABLE agent_listings DROP CONSTRAINT IF EXISTS agent_listings_payment_link_url_ck;
ALTER TABLE agent_listings ADD CONSTRAINT agent_listings_payment_link_url_ck
  CHECK (
    payment_link_url IS NULL
    OR (payment_link_url LIKE 'https://%' AND char_length(payment_link_url) <= 2048)
  );
