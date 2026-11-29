-- 056_chain_subscription_plan_id.sql
-- chain_subscriptions 记录该订阅所引用的链上套餐 id。
--
-- 背景：SubscriptionManager.getSubscription 返回的 Subscription 结构体本身带 planId，
-- 但 indexer 之前只落了 agent/价格/周期。App 端「开启自动续订」的锚点是
-- chain_subscriptions.subscription_id，而网关 createAutoRenew 还需要 planId
-- （按 (chain, plan_id) 校验套餐价格与归属）。缺这一列时客户端只能按价格反查，
-- 多套餐同价时无法确定。
--
-- 历史行由 indexer 启动时的 syncSubscriptionHistory 全量重扫回填（upsert 会写入本列）。

ALTER TABLE chain_subscriptions ADD COLUMN IF NOT EXISTS plan_id INTEGER;
