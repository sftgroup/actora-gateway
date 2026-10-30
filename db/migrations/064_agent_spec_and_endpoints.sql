-- ---------------------------------------------------------------------------
-- 064_agent_spec_and_endpoints.sql — AgentSpec 单一描述源 + 端点表
-- ---------------------------------------------------------------------------
-- 背景：A 轨（第三方开发者上架）与 B 轨（平台自营 agent）此前各写一套描述字段
--       —— B 轨写 agents（name/description/tags/...）+ central_plans，
--          A 轨写 agent_listings（endpoint/protocol/tags/pricing）。
--       两套结构在「护照页 / 一源多发 / 声誉」上必须收敛，否则后面还要再合并。
--
-- 本迁移建立共用底座（只加表 + 回填，不删旧表；067 切换读路径并双写，
-- 旧列的实际删除留给 068）：
--   agent_specs     每个 (chain, agent_id) 一份对外描述（快照 + A2A 卡片文档）
--   agent_endpoints 每个 agent 的调用端点（a2a / mcp / openapi / x402），含探活状态
--
-- 说明：
--   * agent_specs 是「已定稿的快照」而不是 agents 的实时视图 —— 一源多发时外部
--     目录拿到的应当是发布那一刻的内容，与链上元数据解耦。
--   * origin='derived' 由 agents / agent_listings 回填生成；origin='declared' 表示
--     开发者通过控制台显式声明过（后续步骤写入），派生刷新不得覆盖 declared。
--   * 自营 agent 使用负 ID 且 chain='central'，与链上正 ID 同表不同键，必须一起生成。
-- ---------------------------------------------------------------------------

-- ── AgentSpec ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS agent_specs (
  chain          VARCHAR(16) NOT NULL,
  agent_id       INTEGER     NOT NULL,
  spec_version   VARCHAR(16) NOT NULL DEFAULT '1.0',
  -- 快照列：市场检索 / 护照页只读这一张表，不再回查 agents
  name           VARCHAR(200) NOT NULL DEFAULT '',
  description    TEXT         NOT NULL DEFAULT '',
  category       VARCHAR(50)  NOT NULL DEFAULT 'other',
  tags           TEXT[]       NOT NULL DEFAULT '{}',
  capabilities   TEXT[]       NOT NULL DEFAULT '{}',
  skills         TEXT[]       NOT NULL DEFAULT '{}',
  -- 完整对外文档（A2A AgentCard 形状；前向兼容，新增字段不必改表）
  card           JSONB        NOT NULL DEFAULT '{}'::jsonb,
  origin         VARCHAR(16)  NOT NULL DEFAULT 'derived',
  updated_by     VARCHAR(42)  NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

ALTER TABLE agent_specs DROP CONSTRAINT IF EXISTS chk_agent_specs_origin;
ALTER TABLE agent_specs ADD CONSTRAINT chk_agent_specs_origin
  CHECK (origin IN ('derived', 'declared'));

CREATE INDEX IF NOT EXISTS idx_agent_specs_category ON agent_specs(category);
CREATE INDEX IF NOT EXISTS idx_agent_specs_tags ON agent_specs USING GIN(tags);

ALTER TABLE agent_specs DROP CONSTRAINT IF EXISTS agent_specs_agent_fkey;
ALTER TABLE agent_specs ADD CONSTRAINT agent_specs_agent_fkey
  FOREIGN KEY (chain, agent_id) REFERENCES agents(chain, id) ON DELETE CASCADE;

-- 回填：市场相关的 agent（自营 central + 平台白名单）各生成一份 derived spec。
INSERT INTO agent_specs
  (chain, agent_id, spec_version, name, description, category, tags, capabilities, skills, card, origin)
SELECT
  a.chain,
  a.id,
  '1.0',
  COALESCE(a.name, ''),
  COALESCE(a.description, ''),
  COALESCE(NULLIF(a.category, ''), 'other'),
  COALESCE(a.tags, '{}'),
  COALESCE(a.capabilities, '{}'),
  COALESCE(a.skills, '{}'),
  jsonb_build_object(
    'name', COALESCE(a.name, ''),
    'description', COALESCE(a.description, ''),
    'version', '1.0',
    'skills', to_jsonb(COALESCE(a.skills, '{}')),
    'capabilities', to_jsonb(COALESCE(a.capabilities, '{}')),
    'defaultInputModes', jsonb_build_array('text/plain'),
    'defaultOutputModes', jsonb_build_array('text/plain')
  ),
  'derived'
FROM agents a
WHERE a.source = 'central'
   OR EXISTS (
        SELECT 1 FROM platform_agents pa
         WHERE pa.chain = a.chain AND pa.agent_id = a.id
      )
ON CONFLICT (chain, agent_id) DO NOTHING;

-- ── Agent 端点 ──────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS agent_endpoints (
  id               BIGSERIAL   PRIMARY KEY,
  chain            VARCHAR(16) NOT NULL,
  agent_id         INTEGER     NOT NULL,
  kind             VARCHAR(16) NOT NULL,               -- a2a | mcp | openapi | x402
  url              TEXT        NOT NULL,
  protocol_version VARCHAR(32) NOT NULL DEFAULT '',
  is_primary       BOOLEAN     NOT NULL DEFAULT false, -- 同 kind 只允许一个主端点
  status           VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending | live | failed | delisted
  probe_result     JSONB,
  probed_at        TIMESTAMPTZ,
  retry_after      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain, agent_id, kind, url)
);

ALTER TABLE agent_endpoints DROP CONSTRAINT IF EXISTS chk_agent_endpoints_kind;
ALTER TABLE agent_endpoints ADD CONSTRAINT chk_agent_endpoints_kind
  CHECK (kind IN ('a2a', 'mcp', 'openapi', 'x402'));

ALTER TABLE agent_endpoints DROP CONSTRAINT IF EXISTS chk_agent_endpoints_status;
ALTER TABLE agent_endpoints ADD CONSTRAINT chk_agent_endpoints_status
  CHECK (status IN ('pending', 'live', 'failed', 'delisted'));

-- 每个 (chain, agent_id, kind) 至多一个主端点
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_endpoints_primary
  ON agent_endpoints(chain, agent_id, kind) WHERE is_primary;

CREATE INDEX IF NOT EXISTS idx_agent_endpoints_agent
  ON agent_endpoints(chain, agent_id);

ALTER TABLE agent_endpoints DROP CONSTRAINT IF EXISTS agent_endpoints_agent_fkey;
ALTER TABLE agent_endpoints ADD CONSTRAINT agent_endpoints_agent_fkey
  FOREIGN KEY (chain, agent_id) REFERENCES agents(chain, id) ON DELETE CASCADE;

-- 回填：agent_listings 里的 endpoint/protocol/探活状态直接平移为主端点。
INSERT INTO agent_endpoints
  (chain, agent_id, kind, url, is_primary, status, probe_result, probed_at, retry_after)
SELECT
  l.chain,
  l.agent_id,
  CASE WHEN l.protocol IN ('a2a', 'mcp') THEN l.protocol ELSE 'a2a' END,
  l.endpoint,
  true,
  l.status,
  l.probe_result,
  l.probed_at,
  l.retry_after
FROM agent_listings l
WHERE l.endpoint <> ''
ON CONFLICT (chain, agent_id, kind, url) DO NOTHING;
