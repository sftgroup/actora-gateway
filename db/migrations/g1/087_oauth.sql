-- ---------------------------------------------------------------------------
-- 087_oauth.sql — MCP OAuth 2.0 授权服务器（Claude 目录前置）
-- ---------------------------------------------------------------------------
-- 目标：让目录型客户端（Claude Connectors）通过标准 OAuth 2.0 授权码 + PKCE
-- 拿到与网页登录同一套 JWT，从而访问写工具。现有 Bearer JWT 链路不变。
--
-- 设计要点：
--   1. public client（token_endpoint_auth_method = none），安全边界由 PKCE S256
--      保证，不存 client secret。
--   2. 授权码 / refresh token 只存 SHA-256 哈希，明文仅在响应中出现一次。
--   3. refresh 每次轮换；同一 family 的旧 token 被复用即视为泄漏并整族撤销。
--   4. access token 是自包含 JWT，撤销走 jti 黑名单（按 exp 自动过期）。
-- 由 gw_deploy.py 的 schema_migrations 台账自动执行（编号 087）。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS oauth_clients (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id                  TEXT NOT NULL UNIQUE,
  client_name                TEXT NOT NULL,
  redirect_uris              TEXT[] NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at               TIMESTAMPTZ,
  disabled_at                TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_oauth_clients_created
  ON oauth_clients(created_at DESC);

CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  scope          TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource       TEXT,
  expires_at     TIMESTAMPTZ NOT NULL,
  consumed_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expires
  ON oauth_auth_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  family_id  UUID NOT NULL,
  client_id  TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family
  ON oauth_refresh_tokens(family_id);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tenant
  ON oauth_refresh_tokens(tenant_id, created_at DESC);

-- access token 撤销：JWT 自包含，只登记需要提前作废的 jti；过期后天然失效。
CREATE TABLE IF NOT EXISTS oauth_revoked_jti (
  jti        TEXT PRIMARY KEY,
  client_id  TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_revoked_jti_expires
  ON oauth_revoked_jti(expires_at);

COMMENT ON TABLE oauth_clients IS 'MCP OAuth 动态注册的客户端（public client + PKCE）';
COMMENT ON TABLE oauth_auth_codes IS 'OAuth 授权码（仅存哈希，60 秒有效、一次性）';
COMMENT ON TABLE oauth_refresh_tokens IS 'OAuth 刷新令牌（仅存哈希，轮换 + 整族撤销）';
COMMENT ON TABLE oauth_revoked_jti IS '提前撤销的 access token jti 黑名单';
