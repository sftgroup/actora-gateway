-- ---------------------------------------------------------------------------
-- 034_agents_central.sql — 中心化市场（C-6）
-- ---------------------------------------------------------------------------
-- 支持「不发布在链上」的中心化 Agent 注册：
--   agents.source        : 'chain'（链上索引，默认） | 'central'（中心化注册）
--   central_plans        : 中心化 Agent 的订阅计划（价格/周期由作者定义），
--                          与链上 subscription_plans 并存；订阅写入
--                          fiat_subscriptions（provider='x402'）后，
--                          resolveAccess 无感放行（同一付费通道）。
-- 中心化 Agent 使用负 ID（-NEXTVAL('agents_id_seq')），与链上正 ID 永不相撞。
-- ---------------------------------------------------------------------------

ALTER TABLE agents ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'chain';
CREATE INDEX IF NOT EXISTS idx_agents_source ON agents(source);

CREATE TABLE IF NOT EXISTS central_plans (
  id SERIAL PRIMARY KEY,
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  price_wei NUMERIC(40,0) NOT NULL,
  period VARCHAR(10) NOT NULL DEFAULT 'month',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_central_plans_agent ON central_plans(agent_id);
