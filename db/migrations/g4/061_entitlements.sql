-- 061_entitlements.sql
-- Actora Gateway — 平台侧调用权（entitlements）
-- ---------------------------------------------------------------------------
-- 定位：**只记平台自己发放的调用权**，不做链上订阅的镜像。
--   source = 'central_plan'  中心化 agent 套餐（fiat/x402 订阅平台侧计划）
--   source = 'x402_per_call' 按次付费凭证对应的调用权（时间窗内有效）
--   source = 'free_quota'    免费额度 / 试用批次
--   source = 'manual'        运营手动发放（补偿、白名单）
-- 链上订阅（SubscriptionManager）仍由 agent-access 实时读链，不落本表，
-- 避免出现「表里说有效、链上已过期」的双写不一致。
--
-- 幂等键 (chain, agent_id, subject, source, reference)：同一来源同一凭证
-- 重复发放只更新有效期，不会产生重复行。
-- 撤销用 revoked_at 软删（保留审计痕迹），判权只看「未撤销且未过期」。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS entitlements (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chain       TEXT NOT NULL DEFAULT 'central',
  agent_id    BIGINT NOT NULL,
  -- 调用方主体：小写钱包地址；平台内部发放可用 tenants.id 等字符串
  subject     TEXT NOT NULL,
  source      TEXT NOT NULL,
  -- 来源凭证：订阅 id / 支付 reference / 额度批次号；无凭证时为空串（唯一键参与列）
  reference   TEXT NOT NULL DEFAULT '',
  expires_at  TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ,
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE entitlements DROP CONSTRAINT IF EXISTS chk_entitlements_source;
ALTER TABLE entitlements ADD  CONSTRAINT chk_entitlements_source
  CHECK (source IN ('central_plan', 'x402_per_call', 'free_quota', 'manual'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_entitlements_grant
  ON entitlements (chain, agent_id, subject, source, reference);

-- 判权热路径：(chain, agent_id, subject) 命中活跃行
CREATE INDEX IF NOT EXISTS idx_entitlements_active
  ON entitlements (chain, agent_id, subject)
  WHERE revoked_at IS NULL;

-- 到期清理任务用（可选，未配置时靠查询条件过滤）
CREATE INDEX IF NOT EXISTS idx_entitlements_expiry
  ON entitlements (expires_at)
  WHERE revoked_at IS NULL AND expires_at IS NOT NULL;
