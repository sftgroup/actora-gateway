-- ---------------------------------------------------------------------------
-- 101: 平台额度包（结算次数 / token）+ 平台订单字段
-- ---------------------------------------------------------------------------
-- 月度套餐额度按月清零；包额度必须独立记账，否则跨月会丢失。
--   · tenant_credits：不过期额度账本（消耗顺序：先到期先消耗，NULL 最后）；
--   · pack_skus     ：包目录，价格 = 成本 × 3（2026-11-12 定价）；
--   · payment_intents：补齐 purpose / sku / 资产 / 过期 / 核销字段。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS tenant_credits (
  id         BIGSERIAL PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  units      BIGINT NOT NULL,
  remaining  BIGINT NOT NULL,
  source     TEXT NOT NULL DEFAULT 'pack',
  intent_id  TEXT UNIQUE REFERENCES payment_intents(intent_id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tenant_credits_kind_check CHECK (kind IN ('tokens', 'x402_settle')),
  CONSTRAINT tenant_credits_units_check CHECK (units > 0),
  CONSTRAINT tenant_credits_remaining_check CHECK (remaining >= 0 AND remaining <= units)
);

CREATE INDEX IF NOT EXISTS idx_tenant_credits_scope
  ON tenant_credits (tenant_id, kind, expires_at)
  WHERE remaining > 0;

CREATE TABLE IF NOT EXISTS pack_skus (
  sku            TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  units          BIGINT NOT NULL,
  price_usd_cents INTEGER NOT NULL,
  enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  sort           INT NOT NULL DEFAULT 0,
  features       JSONB NOT NULL DEFAULT '{}',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pack_skus_kind_check CHECK (kind IN ('tokens', 'x402_settle')),
  CONSTRAINT pack_skus_units_check CHECK (units > 0),
  CONSTRAINT pack_skus_price_check CHECK (price_usd_cents > 0)
);

-- 定价：成本 × 3（见 docs/PAYMENT_ASSETS_AND_PACKS_DESIGN.md §3.3.1）。
--   结算包成本 500/$3、2000/$10、10000/$40 → 售价 $9 / $30 / $120；
--   token 包按 deepseek-flash 峰值 + 无缓存命中上限 $0.525/M → 售价 $1.60/M。
INSERT INTO pack_skus (sku, kind, units, price_usd_cents, sort)
VALUES
  ('pack:settle_500',   'x402_settle', 500,    900,   10),
  ('pack:settle_2000',  'x402_settle', 2000,   3000,  20),
  ('pack:settle_10000', 'x402_settle', 10000,  12000, 30),
  ('pack:tokens_1m',    'tokens',      1000000, 160,  110),
  ('pack:tokens_5m',    'tokens',      5000000, 800,  120),
  ('pack:tokens_20m',   'tokens',      20000000, 3200, 130)
ON CONFLICT (sku) DO NOTHING;

ALTER TABLE payment_intents
  ADD COLUMN IF NOT EXISTS tenant_id      UUID REFERENCES tenants(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS purpose        TEXT,
  ADD COLUMN IF NOT EXISTS sku            TEXT,
  ADD COLUMN IF NOT EXISTS asset_symbol   TEXT,
  ADD COLUMN IF NOT EXISTS asset_decimals INT,
  ADD COLUMN IF NOT EXISTS expected_units NUMERIC,
  ADD COLUMN IF NOT EXISTS expires_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paid_tx        TEXT,
  ADD COLUMN IF NOT EXISTS paid_at        TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_payment_intents_purpose
  ON payment_intents (purpose, status);

CREATE INDEX IF NOT EXISTS idx_payment_intents_tenant
  ON payment_intents (tenant_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_intents_paid_tx
  ON payment_intents (paid_tx)
  WHERE paid_tx IS NOT NULL;

-- 预占区分「套餐额度」与「包额度」：包在预占时即扣减，失败释放时退回。
ALTER TABLE x402_settlement_reservations
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'included';

