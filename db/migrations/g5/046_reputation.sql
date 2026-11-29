-- ---------------------------------------------------------------------------
-- 046_reputation.sql — 官方信誉事件落库 + client 白名单快照 + Oracle 镜像（P3.5 / P3.6 / P4.3）
-- ---------------------------------------------------------------------------
-- reputation_feedback：官方 ReputationRegistry 的 NewFeedback / FeedbackRevoked 事件，
--   用于按 client / tag 聚合与信誉透镜（reputation-lens/v1）的“样本可信度”。
-- reputation_whitelist_snapshots：可信 client = {Oracle} ∪ {有结算记录的付款方}，
--   由 indexer 每日从 Oracle 结算事件派生并存快照（不手工维护）。
-- reputation_mirrors：PaymentReputationOracle → 官方注册表的镜像进度（P4.3 调度用）。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS reputation_feedback (
  chain           VARCHAR(16) NOT NULL,
  agent_id        INTEGER NOT NULL,
  client_address  VARCHAR(42) NOT NULL,
  feedback_index  BIGINT NOT NULL,
  value           NUMERIC(40, 0) NOT NULL DEFAULT 0,
  value_decimals  SMALLINT NOT NULL DEFAULT 0,
  tag1            TEXT NOT NULL DEFAULT '',
  tag2            TEXT NOT NULL DEFAULT '',
  endpoint        TEXT NOT NULL DEFAULT '',
  feedback_uri    TEXT NOT NULL DEFAULT '',
  feedback_hash   VARCHAR(66) NOT NULL DEFAULT '',
  revoked         BOOLEAN NOT NULL DEFAULT FALSE,
  block_number    BIGINT NOT NULL DEFAULT 0,
  tx_hash         VARCHAR(66) NOT NULL,
  log_index       INTEGER NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, tx_hash, log_index)
);

CREATE INDEX IF NOT EXISTS idx_reputation_feedback_agent
  ON reputation_feedback(chain, agent_id, feedback_index);
CREATE INDEX IF NOT EXISTS idx_reputation_feedback_client
  ON reputation_feedback(chain, LOWER(client_address));
CREATE INDEX IF NOT EXISTS idx_reputation_feedback_tag
  ON reputation_feedback(chain, tag1, tag2);

CREATE TABLE IF NOT EXISTS reputation_whitelist_snapshots (
  id          SERIAL PRIMARY KEY,
  chain       VARCHAR(16) NOT NULL,
  version     INTEGER NOT NULL,
  clients     JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain, version)
);

CREATE TABLE IF NOT EXISTS reputation_mirrors (
  chain          VARCHAR(16) NOT NULL,
  agent_id       INTEGER NOT NULL,
  oracle_weight  NUMERIC(78, 0) NOT NULL DEFAULT 0,
  settled_count  INTEGER NOT NULL DEFAULT 0,
  tx_hash        VARCHAR(66),
  mirrored_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);
