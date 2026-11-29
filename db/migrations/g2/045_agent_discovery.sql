-- ---------------------------------------------------------------------------
-- 045_agent_discovery.sql — 官方注册表候选池 + 索引游标（P2.1）
-- ---------------------------------------------------------------------------
-- 只收「有 tokenURI」的 agent（register() 无参调用不带元数据，无法上架）。
-- 候选池与市场表（platform_agents）完全隔离：发现 ≠ 上架，必须 owner 认领。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_candidates (
  chain         VARCHAR(16) NOT NULL,
  agent_id      INTEGER NOT NULL,
  owner         VARCHAR(42) NOT NULL DEFAULT '',
  token_uri     TEXT NOT NULL DEFAULT '',
  block_number  BIGINT NOT NULL DEFAULT 0,
  tx_hash       VARCHAR(66),
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_candidates_owner ON agent_candidates(LOWER(owner));
CREATE INDEX IF NOT EXISTS idx_agent_candidates_uri ON agent_candidates(chain)
  WHERE token_uri <> '';

-- 通用游标表：name = 'agent-discovery' / 'reputation-feedback' 等
CREATE TABLE IF NOT EXISTS indexer_cursors (
  name        VARCHAR(64) NOT NULL,
  chain       VARCHAR(16) NOT NULL,
  last_block  BIGINT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (name, chain)
);
