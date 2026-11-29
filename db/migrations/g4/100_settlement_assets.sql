-- ---------------------------------------------------------------------------
-- 100: 结算资产注册表
-- ---------------------------------------------------------------------------
-- 单一事实源：chain × symbol → 地址 / 精度 / 可用角色 / 单笔最小额。
--   · per_call_402：仅 Base / Solana 的 x402 exact（USDC）；
--   · direct      ：直转 + txHash 核销（订阅、按次 txHash 轨）；
--   · plan        ：平台套餐链上付款；
--   · pack        ：结算次数包 / token 包付款。
-- USDT（BSC / ETH）：地址与精度已于 2026-11-12 用两个独立 RPC 调
-- `symbol()` / `decimals()` / `name()` 核实（BSC 为 Binance-Peg，18 位；
-- ETH 为原生 Tether，6 位）。USDT 不支持 EIP-3009，故不授予 per_call_402。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS settlement_assets (
  chain      TEXT NOT NULL,
  symbol     TEXT NOT NULL,
  address    TEXT NOT NULL,
  decimals   INT  NOT NULL,
  min_units  NUMERIC NOT NULL DEFAULT 0,
  roles      TEXT[] NOT NULL,
  enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, symbol),
  CONSTRAINT settlement_assets_chain_check CHECK (chain IN ('bsc', 'ethereum', 'base')),
  CONSTRAINT settlement_assets_decimals_check CHECK (decimals BETWEEN 0 AND 36),
  CONSTRAINT settlement_assets_address_check CHECK (address = lower(address))
);

INSERT INTO settlement_assets (chain, symbol, address, decimals, roles)
VALUES
  ('base',     'USDC', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 6,
   ARRAY['per_call_402', 'direct', 'plan', 'pack']),
  ('bsc',      'USDC', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', 18,
   ARRAY['direct', 'plan', 'pack']),
  ('ethereum', 'USDC', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 6,
   ARRAY['direct', 'plan', 'pack']),
  -- USDT：不支持 EIP-3009，只走「直转 + txHash 核销」，不得出现 per_call_402。
  ('bsc',      'USDT', '0x55d398326f99059ff775485246999027b3197955', 18,
   ARRAY['direct', 'plan', 'pack']),
  ('ethereum', 'USDT', '0xdac17f958d2ee523a2206206994597c13d831ec7', 6,
   ARRAY['direct', 'plan', 'pack']),
  ('base',     'NATIVE', '0x0000000000000000000000000000000000000000', 18,
   ARRAY['direct']),
  ('bsc',      'NATIVE', '0x0000000000000000000000000000000000000000', 18,
   ARRAY['direct']),
  ('ethereum', 'NATIVE', '0x0000000000000000000000000000000000000000', 18,
   ARRAY['direct'])
ON CONFLICT (chain, symbol) DO NOTHING;
