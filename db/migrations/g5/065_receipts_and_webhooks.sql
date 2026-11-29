-- ---------------------------------------------------------------------------
-- 065_receipts_and_webhooks.sql — 调用回执 + 开发者 Webhook 订阅
-- ---------------------------------------------------------------------------
-- 回执（receipts）是平台的核心凭证之一：一次 agent 调用结束后，由平台签发一张
-- 可独立校验的凭据（谁、何时、调用了哪个 agent、走哪条通道、耗时/用量、结果状态），
-- 用 EIP-712 签名（domain `ActoraReceipt`），任何人拿 receipt_id 即可回查并验签。
--
-- 设计要点：
--   * 不建到 agents 的外键 —— 回执是历史凭证，agent 被删除/下架后仍必须可验证。
--   * `idempotency_key` 用于「同一笔调用只出一张回执」：由调用方给稳定键
--     （如 taskId / txHash / run 幂等键），空串表示不参与去重。
--   * `issuer` / `signature` 为空表示签发时未配置平台签名私钥（回执仍落库，
--     接口返回 signed=false），配置后可回溯补签（离线脚本）。
--
-- Webhook：
--   * webhook_endpoints   开发者订阅（owner + url 唯一；`chain='*'` / `agent_id NULL` 表示不限）。
--                          `secret` 只在创建时返回一次，用于 HMAC-SHA256 验签。
--   * webhook_deliveries  投递日志与重试队列（payload_hash 唯一 → 事件幂等）。
-- ---------------------------------------------------------------------------

-- ── 调用回执 ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS receipts (
  receipt_id      UUID         PRIMARY KEY,
  chain           VARCHAR(16)  NOT NULL,
  agent_id        INTEGER      NOT NULL,
  kind            VARCHAR(16)  NOT NULL DEFAULT 'run',
  subject         VARCHAR(128) NOT NULL DEFAULT '',
  rail            VARCHAR(16)  NOT NULL DEFAULT 'none',
  reference       TEXT         NOT NULL DEFAULT '',
  amount_wei      NUMERIC(40,0) NOT NULL DEFAULT 0,
  pay_to          VARCHAR(42)  NOT NULL DEFAULT '',
  status          VARCHAR(16)  NOT NULL DEFAULT 'ok',
  request_hash    VARCHAR(66)  NOT NULL DEFAULT '',
  response_hash   VARCHAR(66)  NOT NULL DEFAULT '',
  latency_ms      INTEGER,
  idempotency_key TEXT         NOT NULL DEFAULT '',
  meta            JSONB        NOT NULL DEFAULT '{}'::jsonb,
  issuer          VARCHAR(42)  NOT NULL DEFAULT '',
  signature       TEXT         NOT NULL DEFAULT '',
  issued_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

ALTER TABLE receipts DROP CONSTRAINT IF EXISTS chk_receipts_kind;
ALTER TABLE receipts ADD CONSTRAINT chk_receipts_kind
  CHECK (kind IN ('run', 'task', 'a2a'));

ALTER TABLE receipts DROP CONSTRAINT IF EXISTS chk_receipts_rail;
ALTER TABLE receipts ADD CONSTRAINT chk_receipts_rail
  CHECK (rail IN ('none', 'owner', 'entitlement', 'subscription', 'per_call'));

ALTER TABLE receipts DROP CONSTRAINT IF EXISTS chk_receipts_status;
ALTER TABLE receipts ADD CONSTRAINT chk_receipts_status
  CHECK (status IN ('ok', 'error'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_receipts_idempotency
  ON receipts(idempotency_key) WHERE idempotency_key <> '';
CREATE INDEX IF NOT EXISTS idx_receipts_agent
  ON receipts(chain, agent_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_receipts_subject
  ON receipts(LOWER(subject), issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_receipts_reference
  ON receipts(reference) WHERE reference <> '';

-- ── Webhook 订阅 ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id              UUID        PRIMARY KEY,
  owner           VARCHAR(128) NOT NULL,
  chain           VARCHAR(16) NOT NULL DEFAULT '*',
  agent_id        INTEGER,
  url             TEXT        NOT NULL,
  secret          TEXT        NOT NULL,
  events          TEXT[]      NOT NULL DEFAULT '{receipt.created}',
  active          BOOLEAN     NOT NULL DEFAULT true,
  failure_count   INTEGER     NOT NULL DEFAULT 0,
  last_error      TEXT        NOT NULL DEFAULT '',
  last_success_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_webhook_endpoints_owner_url
  ON webhook_endpoints(LOWER(owner), url);
CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_active
  ON webhook_endpoints(active) WHERE active;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id               BIGSERIAL   PRIMARY KEY,
  endpoint_id      UUID        NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event            VARCHAR(64) NOT NULL,
  payload_hash     VARCHAR(66) NOT NULL DEFAULT '',
  payload          JSONB       NOT NULL,
  status           VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts         INTEGER     NOT NULL DEFAULT 0,
  last_status_code INTEGER,
  last_error       TEXT        NOT NULL DEFAULT '',
  next_retry_at    TIMESTAMPTZ,
  delivered_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE webhook_deliveries DROP CONSTRAINT IF EXISTS chk_webhook_deliveries_status;
ALTER TABLE webhook_deliveries ADD CONSTRAINT chk_webhook_deliveries_status
  CHECK (status IN ('pending', 'delivered', 'failed'));

-- 同一 endpoint 对同一事件载荷只投递一次（事件幂等）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_webhook_deliveries_event
  ON webhook_deliveries(endpoint_id, event, payload_hash);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON webhook_deliveries(next_retry_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint
  ON webhook_deliveries(endpoint_id, created_at DESC);
