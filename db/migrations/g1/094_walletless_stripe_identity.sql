-- 094_walletless_stripe_identity.sql
-- 无钱包调用者：邮箱身份 + 一次性领取的 MCP API Key。
--
-- 背景：Stripe 订阅者可能完全没有加密钱包。平台不能为其创建链上地址，
-- 因此用 `stripe:<sha256(email)>` 作为租户的稳定身份串（tenants.wallet_address
-- 仍是 NOT NULL，仅语义上不再是 EVM 地址），并把邮箱单独记录到
-- tenant_identities，便于后续换邮箱 / 合并身份。
--
-- 访问密钥与登录租户的主 API Key 分开存放：一个租户可以有多把 MCP Key，
-- 撤销单把不影响其他客户端；`tenants.api_key_hash` 保持原样。

CREATE TABLE IF NOT EXISTS tenant_identities (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,              -- 目前仅 'email'
  value       TEXT NOT NULL,              -- 归一化后的值（邮箱小写）
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (kind, value)
);

CREATE INDEX IF NOT EXISTS idx_tenant_identities_tenant ON tenant_identities(tenant_id);

CREATE TABLE IF NOT EXISTS tenant_access_keys (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  label       TEXT,
  key_hash    TEXT NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_tenant_access_keys_tenant ON tenant_access_keys(tenant_id);

-- 一次性领取码：支付成功后生成，用户在 /claim 页面用它换取 API Key。
-- 只存 hash；领取时生成明文并只返回一次。tenant-plan 走 session_id 关联，
-- 发布者 BYO Stripe 走 code 关联。
CREATE TABLE IF NOT EXISTS stripe_claim_codes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash    TEXT NOT NULL UNIQUE,
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  purpose      TEXT NOT NULL,             -- 'tenant-plan' | 'agent-subscription'
  session_id   TEXT,
  agent_id     INTEGER,
  chain        TEXT,
  email        TEXT NOT NULL,
  consumed_at  TIMESTAMPTZ,
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stripe_claim_codes_session
  ON stripe_claim_codes(session_id);

-- 发布者法币订阅的邮箱（subscriber 仍是身份串，邮箱仅用于展示/对账）。
ALTER TABLE fiat_subscriptions
  ADD COLUMN IF NOT EXISTS subscriber_email TEXT;
