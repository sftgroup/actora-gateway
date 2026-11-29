-- ---------------------------------------------------------------------------
-- 090: 按次付费审计补展示字段（开发者调用流水页，M5）
-- ---------------------------------------------------------------------------
-- a2a_pay_log 原先只有 amount_wei + token，开发者端无法还原「这一笔是多少钱、
-- 链上凭证是什么」（USDC 在 BSC 18 位、ETH/Base 6 位，仅凭最小单位无法换算）。
-- 因此在下单时把权威美元美分、结算链与链上凭证一起落库：
--   · price_usd_cents — 本次扣费的权威单价（美分），直接展示；
--   · chain           — 结算链（txHash 按链浏览器打开）；
--   · tx_hash         — 链上交易哈希（ERC-4337 批量交易时可能为空）；
--   · user_op_hash    — AA userOp 哈希（txHash 为空时的凭证）。
-- 历史记录这些列为 NULL，前端按「—」展示，不做回填。
-- ---------------------------------------------------------------------------

ALTER TABLE a2a_pay_log
  ADD COLUMN IF NOT EXISTS price_usd_cents INTEGER,
  ADD COLUMN IF NOT EXISTS chain TEXT,
  ADD COLUMN IF NOT EXISTS tx_hash TEXT,
  ADD COLUMN IF NOT EXISTS user_op_hash TEXT;

COMMENT ON COLUMN a2a_pay_log.price_usd_cents IS
  '本次按次扣费的权威单价（美元美分）。NULL = 090 之前的历史记录。';
COMMENT ON COLUMN a2a_pay_log.chain IS
  '结算链（bsc / ethereum / base 等）。NULL = 历史记录。';
COMMENT ON COLUMN a2a_pay_log.tx_hash IS
  '链上交易哈希。NULL 表示未上链或仅拿到 userOpHash。';
COMMENT ON COLUMN a2a_pay_log.user_op_hash IS
  'ERC-4337 userOp 哈希（txHash 缺失时的支付凭证）。';
