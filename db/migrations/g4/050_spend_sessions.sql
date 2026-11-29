-- ---------------------------------------------------------------------------
-- 050_spend_sessions.sql — A2A 按次支付：受策略约束的 session key
-- ---------------------------------------------------------------------------
-- 口径（2026-10-22 修正）：**保留 x402 的 402 + 凭证 + verify 语义**，只是把
-- 「签名的人」从用户手动操作换成受花费策略约束的 session key。
--
--   · 未授权访问 → 仍返回 402 challenge（price / payTo / network / asset）；
--   · 凭证 = session key 签发的转账（链上 UserOp → txHash），不是预充值余额；
--   · 网关 verify 该笔转账后放行；不产生任何可透支的 ledger 余额。
--
-- spend_events：放行后的花费流水（审计 + 周期额度统计），tx_hash 记录链上凭证。
-- aa_spend_sessions：按次支付的 session 授权（与自动续订 aa_auto_renew 分表：
--   后者按 (subscriber, agent_id, plan_id, chain) 登记，按次调用没有 plan 概念）。
-- ---------------------------------------------------------------------------

ALTER TABLE spend_events ADD COLUMN IF NOT EXISTS tx_hash TEXT;

-- 幂等：同一任务对同一收款方的重复重试只记一笔（ref_id 相同）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_spend_events_subscriber_target_ref
  ON spend_events(subscriber, target, ref_id) WHERE ref_id IS NOT NULL;

-- 同一笔链上凭证只对应一条流水（回填/重放不会重复计数）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_spend_events_tx
  ON spend_events(tx_hash) WHERE tx_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS aa_spend_sessions (
  id                BIGSERIAL PRIMARY KEY,
  subscriber        VARCHAR(42) NOT NULL,
  chain             VARCHAR(16) NOT NULL,
  account_address   VARCHAR(42) NOT NULL,
  session_id        TEXT NOT NULL,
  session_signer    VARCHAR(42) NOT NULL,
  session_key_enc   TEXT NOT NULL,
  policy_json       JSONB NOT NULL,
  -- v1（KeelSessionValidator）的副本槽位；v0 行固定 0
  slot              INTEGER NOT NULL DEFAULT 0,
  -- 'v0' = 旧 session module（无 slot，需重新授权）；'v1' = KeelSessionValidator
  module_version    VARCHAR(8) NOT NULL DEFAULT 'v0',
  status            VARCHAR(16) NOT NULL DEFAULT 'pending',
  valid_until       BIGINT NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (subscriber, chain)
);

-- 已建库的增量补列（CREATE TABLE IF NOT EXISTS 不会补列）
ALTER TABLE aa_spend_sessions ADD COLUMN IF NOT EXISTS slot INTEGER NOT NULL DEFAULT 0;
ALTER TABLE aa_spend_sessions ADD COLUMN IF NOT EXISTS module_version VARCHAR(8) NOT NULL DEFAULT 'v0';

CREATE INDEX IF NOT EXISTS idx_aa_spend_sessions_active
  ON aa_spend_sessions(chain, status) WHERE status = 'enabled';
