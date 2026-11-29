-- ---------------------------------------------------------------------------
-- 084_channel_attribution_token.sql — 渠道归因记录币种
-- ---------------------------------------------------------------------------
-- 背景：`channel_attributions.amount_paid` 只有金额、没有币种与精度。原生币是
-- 18 位 wei（1 BNB = 1e18），USDC 等 ERC-20 是代币最小单位（6 位链 1 USDC = 1e6），
-- 混存后 `SUM(amount_paid)` 得到的总量与分成会失真（数量级差 1e12）。
--
-- 这里是纯增量列，历史行为不加锁：
--   · token IS NULL  → 原生币（与迁移前口径一致，历史行自动归入此类）
--   · token = '0x..' → ERC-20 合约地址（小写）
--   · decimals       → 该币种精度；NULL 表示未上报，展示时按原始最小单位处理
--
-- `channel_settlements` 同步加列：结算批次按币种分别记账，避免把不同精度的
-- 金额合并进同一条 ledger。
-- ---------------------------------------------------------------------------

ALTER TABLE channel_attributions ADD COLUMN IF NOT EXISTS token TEXT;
ALTER TABLE channel_attributions ADD COLUMN IF NOT EXISTS decimals INTEGER;

ALTER TABLE channel_attributions DROP CONSTRAINT IF EXISTS channel_attributions_decimals_ck;
ALTER TABLE channel_attributions ADD CONSTRAINT channel_attributions_decimals_ck
  CHECK (decimals IS NULL OR decimals BETWEEN 0 AND 36);

CREATE INDEX IF NOT EXISTS idx_channel_attributions_channel_token
  ON channel_attributions(channel_id, token);

ALTER TABLE channel_settlements ADD COLUMN IF NOT EXISTS token TEXT;
ALTER TABLE channel_settlements ADD COLUMN IF NOT EXISTS decimals INTEGER;

ALTER TABLE channel_settlements DROP CONSTRAINT IF EXISTS channel_settlements_decimals_ck;
ALTER TABLE channel_settlements ADD CONSTRAINT channel_settlements_decimals_ck
  CHECK (decimals IS NULL OR decimals BETWEEN 0 AND 36);

COMMENT ON COLUMN channel_attributions.token IS 'NULL = 原生币；否则 ERC-20 合约地址（小写）';
COMMENT ON COLUMN channel_attributions.decimals IS '币种精度；NULL = 未上报（历史行视为原生币 18 位）';
COMMENT ON COLUMN channel_settlements.token IS 'NULL = 原生币；否则 ERC-20 合约地址（小写）';
COMMENT ON COLUMN channel_settlements.decimals IS '币种精度；NULL = 未上报';
