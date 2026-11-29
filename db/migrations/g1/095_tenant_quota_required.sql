-- 095_tenant_quota_required.sql
-- 取消「quota = 0 表示不限」的语义：所有租户与套餐都必须有正数限额。
--
-- 背景：quota_daily / quota_monthly 的 0 同时被当作「不限」和「无平台权限」，
-- 导致 partner 与无套餐租户在限流层被跳过检查。现统一为：无套餐租户继承
-- Free 档（5000 token/日、150k token/月），schema 层禁止 0 与负数。

-- 1) 无套餐租户（partner / 邮箱身份 / 历史数据）绑定 Free 档
UPDATE tenants t
SET plan_id = p.id,
    quota_daily = p.quota_daily,
    updated_at = NOW()
FROM plans p
WHERE p.slug = 'free'
  AND t.plan_id IS NULL;

-- 2) 兜底：Free 档自身或其它套餐若仍为 0（新库只跑了 001、未跑 032）
UPDATE plans SET quota_daily = 5000 WHERE quota_daily <= 0;
UPDATE plans SET quota_monthly = 150000 WHERE quota_monthly <= 0;
UPDATE tenants SET quota_daily = 5000, updated_at = NOW() WHERE quota_daily <= 0;

-- 3) 已绑套餐但生效值与套餐不一致的租户，按套餐对齐
UPDATE tenants t
SET quota_daily = p.quota_daily,
    updated_at = NOW()
FROM plans p
WHERE t.plan_id = p.id
  AND t.quota_daily <> p.quota_daily;

-- 4) 默认值：新建租户 / 套餐不再落到 0
ALTER TABLE tenants ALTER COLUMN quota_daily SET DEFAULT 5000;
ALTER TABLE plans ALTER COLUMN quota_daily SET DEFAULT 5000;
ALTER TABLE plans ALTER COLUMN quota_monthly SET DEFAULT 150000;

-- 5) 约束：从 schema 层禁止 0 与负数
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_quota_daily_positive;
ALTER TABLE tenants ADD CONSTRAINT tenants_quota_daily_positive CHECK (quota_daily > 0);

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_quota_daily_positive;
ALTER TABLE plans ADD CONSTRAINT plans_quota_daily_positive CHECK (quota_daily > 0);

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_quota_monthly_positive;
ALTER TABLE plans ADD CONSTRAINT plans_quota_monthly_positive CHECK (quota_monthly > 0);
