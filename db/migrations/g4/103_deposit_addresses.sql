-- ---------------------------------------------------------------------------
-- 103: 订单专属收款地址（Keel WaaS）+ 未匹配入账台账
-- ---------------------------------------------------------------------------
-- 仅「邮箱登录」的套餐 / 买包订单分配一次性地址（有效期 1h，见
-- docs/DEPOSIT_ADDRESS_DESIGN.md §4.1）；钱包登录订单继续用平台共享地址，
-- 不建 Keel 钱包。地址与订单 1:1，禁止复用，避免历史资金串单。
--   · deposit_addresses   ：intent_id ↔ wallet_id / address，兼归集台账；
--   · unmatched_deposits  ：少付 / 错链 / 错币 / 超期 / 重复入账，人工处理。
-- 核销仍走 payment_intents.payee + paid_tx 唯一索引，不新增订单字段。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS deposit_addresses (
  id           BIGSERIAL PRIMARY KEY,
  intent_id    TEXT NOT NULL UNIQUE REFERENCES payment_intents(intent_id) ON DELETE CASCADE,
  tenant_id    UUID REFERENCES tenants(id) ON DELETE CASCADE,
  chain        TEXT NOT NULL,
  provider     TEXT NOT NULL DEFAULT 'keel_waas',
  wallet_id    TEXT NOT NULL UNIQUE,
  address      TEXT NOT NULL,
  asset_symbol TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain, address)
);

CREATE INDEX IF NOT EXISTS idx_deposit_addresses_tenant
  ON deposit_addresses (tenant_id, created_at DESC);

-- 归集台账（每个地址一行，累加）
ALTER TABLE deposit_addresses
  ADD COLUMN IF NOT EXISTS swept_units NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS swept_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sweep_tx    TEXT;

-- 未匹配入账（少付 / 错链 / 错币 / 超期 / 重复）
CREATE TABLE IF NOT EXISTS unmatched_deposits (
  id           BIGSERIAL PRIMARY KEY,
  chain        TEXT NOT NULL,
  tx_hash      TEXT NOT NULL,
  log_index    INT  NOT NULL DEFAULT 0,
  from_address TEXT,
  to_address   TEXT NOT NULL,
  asset_symbol TEXT NOT NULL,
  units        NUMERIC NOT NULL,
  intent_id    TEXT REFERENCES payment_intents(intent_id) ON DELETE SET NULL,
  reason       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open',
  note         TEXT,
  resolved_at  TIMESTAMPTZ,
  resolved_by  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain, tx_hash, log_index, to_address),
  CONSTRAINT unmatched_deposits_reason_check
    CHECK (reason IN ('late', 'underpaid', 'wrong_chain', 'wrong_asset', 'duplicate')),
  CONSTRAINT unmatched_deposits_status_check
    CHECK (status IN ('open', 'credited', 'swept', 'dismissed'))
);

CREATE INDEX IF NOT EXISTS idx_unmatched_deposits_open
  ON unmatched_deposits (reason, created_at DESC)
  WHERE status = 'open';
