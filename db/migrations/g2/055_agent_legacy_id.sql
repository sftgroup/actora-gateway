-- ---------------------------------------------------------------------------
-- 055 — canonical 身份迁移：保留 legacy agentId 映射
-- ---------------------------------------------------------------------------
-- M2 全量身份迁移后，agents.id 改为 canonical (0x8004A169) 上的新 tokenId；
-- 旧 ID 必须保留，用于老链接跳转、审计与回滚对账。
-- ---------------------------------------------------------------------------

ALTER TABLE agents ADD COLUMN IF NOT EXISTS legacy_agent_id integer;

CREATE UNIQUE INDEX IF NOT EXISTS agents_chain_legacy_agent_id_key
  ON agents (chain, legacy_agent_id)
  WHERE legacy_agent_id IS NOT NULL;

COMMENT ON COLUMN agents.legacy_agent_id IS
  'M2 canonical 身份迁移前的 legacy agentId（0xeF96/0x37f3）；NULL 表示未迁移或原生 canonical agent';
