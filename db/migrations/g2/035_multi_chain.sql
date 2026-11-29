-- ---------------------------------------------------------------------------
-- 035_multi_chain.sql — 多链市场（BSC 主网开通，2026-09-09）
-- ---------------------------------------------------------------------------
-- agents / subscription_plans / chain_subscriptions 增加 chain 维度，
-- 主键改为 (chain, id)：BSC 与 oxachain 的 agent/token 编号各自从 0 独立递增，
-- 单链主键必然冲突。存量 oxachain 数据 chain 默认 'oxachain'，无需回填；
-- 中心化 agent（负 ID，source='central'）归入 chain='central' 与链上隔离。
--
-- 幂等：全部使用 IF NOT EXISTS / 重复执行安全；可重跑。
-- 注意顺序：依赖 agents(id) 的外键必须先 DROP 才能重建复合主键。
--
-- 历史迁移：chain 默认值 'oxachain' 已由 042_remove_oxachain.sql 改为 'bsc'，
-- 且存量 OxaChain 行已删除。
-- ---------------------------------------------------------------------------

-- 1. agents 多链化
ALTER TABLE agents ADD COLUMN IF NOT EXISTS chain VARCHAR(16) NOT NULL DEFAULT 'oxachain';
UPDATE agents SET chain = 'central' WHERE source = 'central' AND chain <> 'central';

-- 2. 依赖 agents(id) 的外键先拆除（顺序必须先于 agents 主键重建）
ALTER TABLE central_plans DROP CONSTRAINT IF EXISTS central_plans_agent_id_fkey;
ALTER TABLE central_plans DROP CONSTRAINT IF EXISTS central_plans_agent_fkey;
ALTER TABLE agent_payer_wallets DROP CONSTRAINT IF EXISTS agent_payer_wallets_agent_id_fkey;
ALTER TABLE agent_payer_wallets DROP CONSTRAINT IF EXISTS agent_payer_wallets_agent_fkey;

-- 3. agents 主键重建为复合主键 (chain, id)
ALTER TABLE agents DROP CONSTRAINT IF EXISTS agents_pkey;
ALTER TABLE agents ADD PRIMARY KEY (chain, id);
CREATE INDEX IF NOT EXISTS idx_agents_chain ON agents(chain);

-- 4. central_plans 外键适配（central 计划按 chain='central' 关联）
ALTER TABLE central_plans ADD COLUMN IF NOT EXISTS chain VARCHAR(16) NOT NULL DEFAULT 'central';
ALTER TABLE central_plans ADD CONSTRAINT central_plans_agent_fkey
  FOREIGN KEY (chain, agent_id) REFERENCES agents(chain, id);
CREATE INDEX IF NOT EXISTS idx_central_plans_chain ON central_plans(chain);

-- 4b. agent_payer_wallets 外键适配（表已有 chain 列，默认 'oxachain'；
--     先清理指向已不存在 agent 的孤儿行，否则复合外键无法建立）
DELETE FROM agent_payer_wallets w
  WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.chain = w.chain AND a.id = w.agent_id);
ALTER TABLE agent_payer_wallets ADD CONSTRAINT agent_payer_wallets_agent_fkey
  FOREIGN KEY (chain, agent_id) REFERENCES agents(chain, id);

-- 5. subscription_plans（链上订阅计划）多链化
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS chain VARCHAR(16) NOT NULL DEFAULT 'oxachain';
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_pkey;
ALTER TABLE subscription_plans ADD PRIMARY KEY (chain, plan_id);
CREATE INDEX IF NOT EXISTS idx_subscription_plans_chain ON subscription_plans(chain);

-- 6. chain_subscriptions（链上订阅记录）多链化
ALTER TABLE chain_subscriptions ADD COLUMN IF NOT EXISTS chain VARCHAR(16) NOT NULL DEFAULT 'oxachain';
ALTER TABLE chain_subscriptions DROP CONSTRAINT IF EXISTS chain_subscriptions_pkey;
ALTER TABLE chain_subscriptions ADD PRIMARY KEY (chain, subscription_id);
CREATE INDEX IF NOT EXISTS idx_chain_subscriptions_chain ON chain_subscriptions(chain);
