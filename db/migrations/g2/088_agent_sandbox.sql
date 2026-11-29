-- 088_agent_sandbox.sql
-- 沙盒 Agent（M1）：不上链的试用身份，chain='sandbox'、source='sandbox'，
-- 与中心化 Agent 一样使用负 ID（-NEXTVAL('agents_id_seq')）。
--   superseded_by：沙盒上线后指向真实行（链上正 ID 或 central 负 ID）。
--   sandbox_state：{ endpoint, protocol, probe:{ ok, errorCode, ... } }
-- 注意：agents.source / agents.chain 均为 VARCHAR(16) 且无 CHECK，写入
-- 'sandbox' 不需要改约束。

ALTER TABLE agents ADD COLUMN IF NOT EXISTS superseded_by INTEGER;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS sandbox_state JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_agents_sandbox_owner
  ON agents (LOWER(owner))
  WHERE source = 'sandbox';
