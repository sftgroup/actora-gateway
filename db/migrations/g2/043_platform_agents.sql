-- ---------------------------------------------------------------------------
-- 043_platform_agents.sql — 市场白名单（WS1 / P1.13）
-- ---------------------------------------------------------------------------
-- 官方 canonical 单例上有 90 万+ 外部 agent；市场只展示「我们确权过的」agent：
--   source = 'platform'  平台自己迁移/发布的存量 agent（M0 的 23 个）
--   source = 'claimed'   外部 owner 通过挑战签名认领的 agent
--
-- 查询侧（routes/agents.ts）以本表 INNER JOIN 过滤，未入库的 agent 不出现在市场。
-- 认领表 agent_claims 以 (chain, agent_id) 为主键 —— 同一 agent 只能被认领一次。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS platform_agents (
  chain       VARCHAR(16) NOT NULL,
  agent_id    INTEGER NOT NULL,
  tenant_id   UUID,
  source      VARCHAR(16) NOT NULL DEFAULT 'platform',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_platform_agents_source ON platform_agents(source);
CREATE INDEX IF NOT EXISTS idx_platform_agents_tenant ON platform_agents(tenant_id);

ALTER TABLE platform_agents DROP CONSTRAINT IF EXISTS platform_agents_agent_fkey;
ALTER TABLE platform_agents ADD CONSTRAINT platform_agents_agent_fkey
  FOREIGN KEY (chain, agent_id) REFERENCES agents(chain, id) ON DELETE CASCADE;

-- 存量回填：迁移前能被索引到 agents 表的就是平台自己的 agent（链上 23 个）。
INSERT INTO platform_agents (chain, agent_id, source)
SELECT chain, id, 'platform'
  FROM agents
 WHERE source <> 'central'
ON CONFLICT (chain, agent_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 认领挑战（P2.2）：一次性 nonce，签名消息写入 message 列，便于审计与排障。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_claim_challenges (
  nonce         TEXT PRIMARY KEY,
  chain         VARCHAR(16) NOT NULL,
  agent_id      INTEGER NOT NULL,
  owner_address VARCHAR(42) NOT NULL,
  message       TEXT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  used_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_claim_challenges_agent
  ON agent_claim_challenges(chain, agent_id);

CREATE TABLE IF NOT EXISTS agent_claims (
  chain         VARCHAR(16) NOT NULL,
  agent_id      INTEGER NOT NULL,
  owner_address VARCHAR(42) NOT NULL,
  nonce         TEXT NOT NULL,
  signature     TEXT NOT NULL,
  claimed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_claims_owner ON agent_claims(LOWER(owner_address));
