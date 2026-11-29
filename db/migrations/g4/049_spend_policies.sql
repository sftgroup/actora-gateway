-- ---------------------------------------------------------------------------
-- 049_spend_policies.sql — P6.2 花费策略（WS8：Gator caveat + 缺口自研）
-- ---------------------------------------------------------------------------
-- spend_policies：业务策略（金额 / 周期 / 次数 / 目标 / 审批阈值），按
--   (subscriber, chain) 存一份。policy 为规范 JSON（见 services/spend-policy.ts），
--   唯一事实源；on-chain caveat terms 由网关按该 JSON 派生，不反向解析。
-- spend_events：放行后的花费流水（**跨链聚合**用：周期限额按全部链求和，不按链拆分）。
--   decision: allow（策略放行）/ approved（人工审批后放行）。
-- spend_approvals：超额人工审批队列（同一 (subscriber, ref_id) 只保留一条待审批）。
--   status: pending / approved / rejected；approved 只能被消费一次（consumed_at）。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS spend_policies (
  subscriber   VARCHAR(42) NOT NULL,
  chain        VARCHAR(16) NOT NULL,
  policy       JSONB NOT NULL,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  valid_until  BIGINT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subscriber, chain)
);

CREATE TABLE IF NOT EXISTS spend_events (
  id          BIGSERIAL PRIMARY KEY,
  subscriber  VARCHAR(42) NOT NULL,
  chain       VARCHAR(16) NOT NULL,
  target      VARCHAR(42) NOT NULL,
  amount_wei  NUMERIC(78, 0) NOT NULL,
  rail        VARCHAR(16) NOT NULL DEFAULT 'sessionKey',
  ref_id      TEXT,
  decision    VARCHAR(16) NOT NULL DEFAULT 'allow',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_spend_events_subscriber_time
  ON spend_events(subscriber, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_spend_events_subscriber_chain_time
  ON spend_events(subscriber, chain, created_at DESC);

CREATE TABLE IF NOT EXISTS spend_approvals (
  id               BIGSERIAL PRIMARY KEY,
  subscriber       VARCHAR(42) NOT NULL,
  chain            VARCHAR(16) NOT NULL,
  target           VARCHAR(42) NOT NULL,
  amount_wei       NUMERIC(78, 0) NOT NULL,
  target_agent_id  INTEGER,
  ref_id           TEXT,
  reason           VARCHAR(64) NOT NULL,
  status           VARCHAR(16) NOT NULL DEFAULT 'pending',
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at       TIMESTAMPTZ,
  decided_by       VARCHAR(42),
  consumed_at      TIMESTAMPTZ
);

-- 同一笔请求（ref_id）只允许一条待审批记录：重复重试不会刷屏。
CREATE UNIQUE INDEX IF NOT EXISTS uq_spend_approvals_pending_ref
  ON spend_approvals(subscriber, ref_id)
  WHERE status = 'pending' AND ref_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_spend_approvals_subscriber
  ON spend_approvals(subscriber, status, requested_at DESC);
