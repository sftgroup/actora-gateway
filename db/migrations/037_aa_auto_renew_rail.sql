-- AgentX — 自动续订支持 x402（escrow 托管）轨道
-- ---------------------------------------------------------------------------
-- 背景：现有续订引擎只服务**链上订阅**（SubscriptionManager.subscribe）——订阅锚点
-- 取自 chain_subscriptions，扣款用 session key 发 UserOp 调 subscribe(planId)。
-- 但 App 内的原生币套餐订阅走的是另一条轨道：escrow 充值（deposit()）+ 链下
-- 记账（fiat_subscriptions，provider='x402'），这条订阅**不在 chain_subscriptions
-- 里**，因此原有的 resolveCurrentSubscription / renewOne 完全看不到它，用户无法
-- 对 App 内订阅开启自动续订。
--
-- 本次为同一张登记表增加轨道维度（表结构复用 session / policy / 失败护栏 / 资金巡检）：
--   * rail：'chain'（默认，行为不变）| 'x402'（escrow 充值 + 链下续期）；
--   * current_fiat_subscription_id：x402 轨道的续订锚点（当前生效的
--     fiat_subscriptions.id），续订成功后前移，语义与 chain 轨道的
--     current_subscription_id 对称。
--
-- 注意：PRIMARY KEY 仍是 (subscriber, agent_id, plan_id) —— 同一 (用户, Agent, 套餐)
-- 同时只保留一条登记；同一套餐换轨道（chain ⇄ x402）会覆盖旧登记（旧的链上 session
-- 仍需要用 disable/revoke 显式撤销）。
-- ---------------------------------------------------------------------------

ALTER TABLE aa_auto_renew ADD COLUMN IF NOT EXISTS rail TEXT NOT NULL DEFAULT 'chain';
ALTER TABLE aa_auto_renew ADD COLUMN IF NOT EXISTS current_fiat_subscription_id INTEGER;

-- 引擎按 renew_status 全表扫描，x402 轨道还需按锚点回查 fiat_subscriptions
CREATE INDEX IF NOT EXISTS idx_aa_auto_renew_fiat_sub
  ON aa_auto_renew(current_fiat_subscription_id) WHERE current_fiat_subscription_id IS NOT NULL;
