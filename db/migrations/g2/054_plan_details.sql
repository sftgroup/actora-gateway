-- 054: 链上套餐明细字段
--
-- 背景：2026-10-24 付费层换代后，SubscriptionManager.createPlan 带 10 个参数，
-- 其中 name / description / planType / usagePrice / maxUsage / totalUsageLimit /
-- platformFeePercentage 在旧表（仅有 price / period / pay_token / trial_days）里
-- 无处可存，导致网关 API 与市场页拿不到套餐名和用量信息。
--
-- 约定：
-- - uint256 统一存 text（与 price 一致，避免 JS number 精度丢失）；
-- - plan_type 对应合约枚举 0=Subscription / 1=UsageBased / 2=Hybrid；
-- - 旧数据留空（NULL），读取端回退到默认文案，不做回填猜测。

ALTER TABLE subscription_plans
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS plan_type smallint,
  ADD COLUMN IF NOT EXISTS usage_price text,
  ADD COLUMN IF NOT EXISTS max_usage text,
  ADD COLUMN IF NOT EXISTS total_usage_limit text,
  ADD COLUMN IF NOT EXISTS platform_fee_bps integer;
