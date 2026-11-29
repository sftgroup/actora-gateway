-- 032_c_free_limited.sql
-- C 端 Free 限量：免费档每日 5k token（≈10 次对话）免费试用，超出 429（daily_quota）引导升级。
-- 用户决策 2026-08-29（对照 AItrader CHARGING_PLAN_V2 / PAYMENT_ARCHITECTURE 两线分离）。
-- 现状缺口修复：free plan quota_daily=0 + 无平台模型 + 不在平台 key plan_ids 中
--   → C 端 free 用户走平台模式直接 400/500，无试用、无升级引导。

-- 1) Free plan：每日 5k token + 月配额 150k 兜底 + 挂平台模型 deepseek-chat
UPDATE plans
SET quota_daily    = 5000,
    quota_monthly  = 150000,
    platform_models = '[{"provider":"deepseek","model":"deepseek-chat"}]'::jsonb
WHERE slug = 'free';

-- 2) 平台 deepseek key 放行 free plan（否则 C 端 free 对话报 "No platform API key available"）
UPDATE platform_api_keys
SET plan_ids = plan_ids || ARRAY[(SELECT id FROM plans WHERE slug = 'free')]
WHERE provider = 'deepseek'
  AND NOT EXISTS (SELECT 1 FROM plans p WHERE p.slug = 'free' AND p.id = ANY(plan_ids));

-- 3) 存量 C 端（kind=user）活跃租户：quota_daily 0 → 5000（激活免费试用额度）
UPDATE tenants
SET quota_daily = 5000
WHERE kind = 'user'
  AND status = 'active'
  AND quota_daily = 0;

-- 4) 对齐已绑定付费套餐（pro/enterprise）的 C 端用户配额——继承套餐 quota_daily，
--    避免「注册时写死 0 + 套餐绑定未覆盖」导致配额与套餐不一致
UPDATE tenants t
SET quota_daily = p.quota_daily
FROM plans p
WHERE t.plan_id = p.id
  AND t.kind = 'user'
  AND p.slug <> 'free'
  AND t.quota_daily <> p.quota_daily;
