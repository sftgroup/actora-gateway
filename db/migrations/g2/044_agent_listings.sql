-- ---------------------------------------------------------------------------
-- 044_agent_listings.sql — 外部 agent 上架信息 + 探活状态（P2.3 / P2.5）
-- ---------------------------------------------------------------------------
-- 一个 agent 在一条链上只有一份上架信息（链间 endpoint 可能不同 → 复合主键）。
-- status:
--   pending  刚提交、尚未探活
--   live     探活通过，市场可见
--   failed   探活失败；retry_after 之后允许重新提交（默认 +24h）
--   delisted owner 主动下架
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_listings (
  chain         VARCHAR(16) NOT NULL,
  agent_id      INTEGER NOT NULL,
  endpoint      TEXT NOT NULL,
  protocol      VARCHAR(16) NOT NULL DEFAULT 'a2a',      -- a2a | mcp
  tags          TEXT[] NOT NULL DEFAULT '{}',
  pricing_type  VARCHAR(16),                               -- subscription | per_call | free
  price_wei     NUMERIC(40, 0),
  visibility    VARCHAR(16) NOT NULL DEFAULT 'public',     -- public | unlisted
  status        VARCHAR(16) NOT NULL DEFAULT 'pending',
  probe_result  JSONB,
  probed_at     TIMESTAMPTZ,
  retry_after   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_listings_live
  ON agent_listings(chain, status) WHERE status = 'live';
CREATE INDEX IF NOT EXISTS idx_agent_listings_tags ON agent_listings USING GIN(tags);

ALTER TABLE agent_listings DROP CONSTRAINT IF EXISTS agent_listings_agent_fkey;
ALTER TABLE agent_listings ADD CONSTRAINT agent_listings_agent_fkey
  FOREIGN KEY (chain, agent_id) REFERENCES agents(chain, id) ON DELETE CASCADE;
