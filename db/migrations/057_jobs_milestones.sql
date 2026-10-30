-- Actora Gateway — 复杂项目 / 里程碑的预留扩展
-- ---------------------------------------------------------------------------
-- 本轮只落数据模型，不启用 milestone 结算：
--   * 每个 job 当前只有一条隐式 milestone（milestone_index = 0）；
--   * 未来分阶段结算时，只需插入更多 job_milestones 行，不改表结构；
--   * payment_settlements 增加可空 job_id / milestone_id，历史数据不回填。
--
-- 结算键约定（与 SDK 的 deriveTaskRef / deriveSettlementRef 一致）：
--   * taskRef       = keccak256(jobId)                  —— 同一 job 的 milestone 聚合键
--   * settlementRef = keccak256(`${jobId}:${index}`)    —— 每个 milestone 的幂等键
--   * ERC-8183 例外：settlementRef = bytes32(uint256(jobId))，保持既有 verifier 约定
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 64),
  buyer           TEXT NOT NULL,
  agent_id        BIGINT NOT NULL,
  status          TEXT NOT NULL,
  total_amount    TEXT NOT NULL,
  asset           TEXT NOT NULL,
  acceptance_hash TEXT,
  parent_job_id   TEXT REFERENCES jobs(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS job_milestones (
  job_id            TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  milestone_index   INTEGER NOT NULL CHECK (milestone_index >= 0),
  amount            TEXT NOT NULL,
  acceptance_hash   TEXT,
  status            TEXT NOT NULL,
  deadline          TIMESTAMPTZ,
  challenge_ends_at TIMESTAMPTZ,
  settlement_ref   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (job_id, milestone_index)
);

ALTER TABLE payment_settlements
  ADD COLUMN IF NOT EXISTS job_id TEXT,
  ADD COLUMN IF NOT EXISTS milestone_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_payment_settlements_job
  ON payment_settlements (job_id, milestone_id);

CREATE INDEX IF NOT EXISTS idx_job_milestones_status
  ON job_milestones (status);
