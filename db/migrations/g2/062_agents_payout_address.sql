-- 062_agents_payout_address.sql
-- Actora Gateway — Agent 收款地址（payout_address）
-- ---------------------------------------------------------------------------
-- 语义：按次付费（x402 402）的收款方。**钱直接进开发者**，平台不经手。
--   - 已配置 → 402 challenge 的 payTo = payout_address
--   - 未配置 → 不生成 402，直接 409 PAYOUT_NOT_CONFIGURED（宁可不收，也不代收）
--
-- 回填：存量链上 agent 一律 = owner（开发者本人钱包），保证上线后按次付费
-- 不中断；中心化 agent（chain='central'）不参与链上收款，不回填。
-- 自定义地址（多签 / 公司账户）只需后续 UPDATE 覆盖，索引器不会覆盖已有值
-- （见 agent-indexer 的 COALESCE 写法）。
-- ---------------------------------------------------------------------------

ALTER TABLE agents ADD COLUMN IF NOT EXISTS payout_address TEXT;

UPDATE agents
   SET payout_address = owner
 WHERE payout_address IS NULL
   AND chain <> 'central'
   AND owner IS NOT NULL
   AND owner <> '';
