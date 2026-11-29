-- Fiat payout settlement (A. 平台代收 → 链上代付)
--
-- Stripe 法币收款后由 payments-bridge 按「每期一条」记入 fiat_payouts（此前只有
-- 台账、无结算）。本迁移补齐结算闭环所需字段：
--   - fiat_subscriptions.chain     下单时选择的链（决定用哪条链的原生币出金）
--   - fiat_payouts.*               结算结果（出金币种/数量/交易哈希/批次）
--   - fiat_settlements             结算批次（一次链上转账覆盖同一 creator 同链的多条 payout）

-- 1) 记录下单链：fiat 结算是按 agent 所在链付原生币，必须知道这条订阅当初选的是哪条链。
ALTER TABLE fiat_subscriptions ADD COLUMN IF NOT EXISTS chain TEXT;

-- 2) fiat_payouts 结算字段（status 复用既有 pending | paid）。
ALTER TABLE fiat_payouts ADD COLUMN IF NOT EXISTS payout_chain TEXT;
ALTER TABLE fiat_payouts ADD COLUMN IF NOT EXISTS payout_amount_wei NUMERIC(40,0);
ALTER TABLE fiat_payouts ADD COLUMN IF NOT EXISTS tx_hash TEXT;
ALTER TABLE fiat_payouts ADD COLUMN IF NOT EXISTS settlement_id INTEGER;
ALTER TABLE fiat_payouts ADD COLUMN IF NOT EXISTS settled_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_fiat_payouts_creator_status ON fiat_payouts(creator, status);
CREATE INDEX IF NOT EXISTS idx_fiat_payouts_settlement ON fiat_payouts(settlement_id);

-- 3) 结算批次：链上转账凭据（tx_hash 唯一，防重复入账）。
CREATE TABLE IF NOT EXISTS fiat_settlements (
  id            SERIAL PRIMARY KEY,
  creator       TEXT NOT NULL,                 -- 收款发布者地址
  chain         TEXT NOT NULL,                 -- bsc | ethereum | base
  amount_wei    NUMERIC(40,0) NOT NULL,        -- 实际转出的原生币数量
  amount_cents  INTEGER NOT NULL,              -- 覆盖的 payout 美分合计（法币口径）
  currency      TEXT NOT NULL DEFAULT 'usd',
  payout_count  INTEGER NOT NULL DEFAULT 0,
  tx_hash       TEXT NOT NULL,
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tx_hash)
);
CREATE INDEX IF NOT EXISTS idx_fiat_settlements_creator ON fiat_settlements(creator, created_at DESC);
