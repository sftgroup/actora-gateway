-- Actora — 自动续订按链隔离（subscription_id / plan_id 在多链下非全局唯一）
-- ---------------------------------------------------------------------------
-- 背景：migration 035 把 subscription_plans / chain_subscriptions 的主键改成
--   (chain, …)，即 subscription_id 与 plan_id 只在**链内**唯一。生产实测：
--     * subscription_id = 1 同时存在于 base / bsc / oxachain；
--     * plan_id = 1 在三条链上都有，且价格差 10 倍（0.001 vs 0.01）。
--   而 aa_auto_renew 的登记与续订查询此前都不带链，会导致：
--     a) 按**别的链**的 subscription_plans.price 计算续订金额（错价扣费）；
--     b) 在**别的链**上重放 subscribe()（重复订阅，目标链订阅照旧过期）；
--     c) 旧主键 (subscriber, agent_id, plan_id) 让同一用户在不同链上的
--        同一 plan_id 登记**互相覆盖**。
--
-- 本迁移：
--   1. 加 chain（DEFAULT 'oxachain' = 历史行语义，无需数据回填）；
--   2. 主键改为 (subscriber, agent_id, plan_id, chain) —— 同一用户可在多条链上
--      分别登记，每条链一个独立 session，策略互不越权；
--   3. 建 (chain, renew_status) 索引供续订扫描按链过滤。
--
-- ⚠️ 新代码的所有查询都带 `AND chain = $n`，故本迁移**必须先于新代码执行**
--    （gw_deploy.py 第 4 步已保证顺序）。
-- 幂等：可安全重跑（约束先删后建；无数据时无影响）。
--
-- 历史迁移：chain 默认值 'oxachain' 已由 042_remove_oxachain.sql 改为 'bsc'。
-- ---------------------------------------------------------------------------

ALTER TABLE aa_auto_renew ADD COLUMN IF NOT EXISTS chain TEXT NOT NULL DEFAULT 'oxachain';

ALTER TABLE aa_auto_renew DROP CONSTRAINT IF EXISTS aa_auto_renew_pkey;
ALTER TABLE aa_auto_renew ADD CONSTRAINT aa_auto_renew_pkey
  PRIMARY KEY (subscriber, agent_id, plan_id, chain);

CREATE INDEX IF NOT EXISTS idx_aa_auto_renew_chain ON aa_auto_renew(chain, renew_status);
