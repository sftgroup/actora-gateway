-- ---------------------------------------------------------------------------
-- 047_reputation_submissions.sql — P4.2 Oracle 结算提交 + P4.3 镜像调度
-- ---------------------------------------------------------------------------
-- 一行 = 一次 `PaymentReputationOracle.submitSettlement` 的业务幂等锚点：
--   * 唯一键 (chain, reference)：同一笔 PC-4 结算在同一链只提交一次；
--   * status：pending（已占位/广播中）→ submitted（Oracle 已记账）
--            → mirrored（已镜像到官方 ReputationRegistry）
--            → mirror_failed（镜像失败，可重试）；failed（上链提交失败，可重试）
--   * tx_hash 为 Oracle.submitSettlement 交易；mirror_tx_hash 为
--     canonical ReputationRegistry.giveFeedback 交易（仅审计用）；
--   * submitted_at 为首次占位时间（补偿扫描按它排序）。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS reputation_submissions (
  id              BIGSERIAL PRIMARY KEY,
  reference       TEXT NOT NULL,
  chain           VARCHAR(16) NOT NULL,
  agent_id        BIGINT NOT NULL,
  payer           VARCHAR(42) NOT NULL,
  amount_wei      NUMERIC(78, 0) NOT NULL DEFAULT 0,
  tx_hash         VARCHAR(66),
  mirror_tx_hash  VARCHAR(66),
  status          TEXT NOT NULL DEFAULT 'pending',
  error           TEXT,
  submitted_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain, reference)
);

CREATE INDEX IF NOT EXISTS idx_reputation_submissions_status
  ON reputation_submissions(status, submitted_at);
CREATE INDEX IF NOT EXISTS idx_reputation_submissions_agent
  ON reputation_submissions(chain, agent_id);

-- P4.3：每个 agent 最近一次镜像的聚合快照。
-- `mirrorToRegistry` 写入的是聚合值（非增量），快照未变化时不得重复调用，
-- 否则官方 getSummary 会重复累加。weight 用 TEXT 存 WAD 大整数，避免溢出。
CREATE TABLE IF NOT EXISTS reputation_mirrors (
  chain             VARCHAR(16) NOT NULL,
  agent_id          BIGINT NOT NULL,
  weight            TEXT NOT NULL,
  settled_count     BIGINT NOT NULL DEFAULT 0,
  tx_hash           VARCHAR(66),
  mirrored_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);
