-- ---------------------------------------------------------------------------
-- 097: x402 结算配额
-- ---------------------------------------------------------------------------
-- 开发者自带 payTo 直收，平台只出 Keel 代播次数。这里建立：
--   · plans.x402_settlements_monthly：套餐每月包含的成功结算次数（用完即停）；
--   · tenants.x402_*：开发者收款地址与 Keel listing 绑定；
--   · x402_settlement_usage / reservations / events：预占、扣减、对账；
--   · a2a_pay_log.collector：区分开发者直收与平台自营。
-- ---------------------------------------------------------------------------

ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS x402_settlements_monthly BIGINT NOT NULL DEFAULT 0;

UPDATE plans
SET x402_settlements_monthly = CASE slug
  WHEN 'free' THEN 20
  WHEN 'pro' THEN 2000
  WHEN 'enterprise' THEN 20000
  ELSE x402_settlements_monthly
END;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS x402_pay_to TEXT,
  ADD COLUMN IF NOT EXISTS x402_pay_to_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS x402_listing_id TEXT,
  ADD COLUMN IF NOT EXISTS x402_listing_status TEXT,
  ADD COLUMN IF NOT EXISTS x402_service_name TEXT,
  ADD COLUMN IF NOT EXISTS x402_relay_mode TEXT NOT NULL DEFAULT 'platform',
  ADD COLUMN IF NOT EXISTS x402_keel_key_enc BYTEA;

CREATE TABLE IF NOT EXISTS x402_settlement_usage (
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  period_start  DATE NOT NULL,
  included      BIGINT NOT NULL DEFAULT 0,
  used          BIGINT NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, period_start)
);

-- 预占行；60s 过期，过期后不计入占用，由下一次预占惰性清理。
CREATE TABLE IF NOT EXISTS x402_settlement_reservations (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  period_start  DATE NOT NULL,
  agent_id      INTEGER NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_x402_reservations_scope
  ON x402_settlement_reservations (tenant_id, period_start, expires_at);

CREATE TABLE IF NOT EXISTS x402_settlement_events (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id    INTEGER NOT NULL,
  chain       TEXT NOT NULL,
  tx_hash     TEXT NOT NULL,
  payer       TEXT NOT NULL,
  pay_to      TEXT NOT NULL,
  amount_wei  TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'included',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tx_hash)
);

CREATE INDEX IF NOT EXISTS idx_x402_settlement_events_tenant
  ON x402_settlement_events (tenant_id, created_at DESC);

ALTER TABLE a2a_pay_log
  ADD COLUMN IF NOT EXISTS collector TEXT NOT NULL DEFAULT 'developer';

CREATE INDEX IF NOT EXISTS idx_a2a_pay_log_collector
  ON a2a_pay_log (collector, created_at DESC);
