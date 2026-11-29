-- 033_token_packs.sql
-- 超额 token 包 addon（AGENTX_CHARGING_PLAN §7.1，2026-08-29）
-- 套餐每日配额耗尽后，已购 token 包继续放行平台 LLM 对话。
-- 扣费顺序：套餐配额 quota_daily → token 包（先到期先用）→ 429 daily_quota

CREATE TABLE IF NOT EXISTS token_packs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  tokens       BIGINT NOT NULL CHECK (tokens > 0),          -- 包总量（token）
  used_tokens  BIGINT NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'expired', 'consumed')),
  expires_at   TIMESTAMPTZ NOT NULL,                          -- 购买日 + 30 天
  reference    TEXT UNIQUE,                                   -- 支付参考（防重复激活）
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 余额查询 / 消耗按租户活跃包检索
CREATE INDEX IF NOT EXISTS idx_token_packs_tenant_status
  ON token_packs(tenant_id, status);
