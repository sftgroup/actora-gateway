-- ---------------------------------------------------------------------------
-- 102: 结算资产补充 USDT（BSC / ETH）
-- ---------------------------------------------------------------------------
-- 100 在部分环境已执行过（当时刻意未填 USDT，等待链上核实）。本迁移单独补种，
-- 幂等 upsert，便于已有环境直接重跑。
--
-- 核实记录（2026-11-12，两个独立 RPC 交叉验证 symbol() / decimals() / name()）：
--   BSC     0x55d398326f99059ff775485246999027b3197955  USDT / Tether USD  18 位
--   ETH     0xdac17f958d2ee523a2206206994597c13d831ec7  USDT / Tether USD   6 位
-- USDT 不实现 EIP-3009，只能走「直转 + txHash 核销」，故 roles 不含 per_call_402。
-- Base 按产品决策只做 USDC，不插入 USDT。
-- ---------------------------------------------------------------------------

INSERT INTO settlement_assets (chain, symbol, address, decimals, roles)
VALUES
  ('bsc',      'USDT', '0x55d398326f99059ff775485246999027b3197955', 18,
   ARRAY['direct', 'plan', 'pack']),
  ('ethereum', 'USDT', '0xdac17f958d2ee523a2206206994597c13d831ec7', 6,
   ARRAY['direct', 'plan', 'pack'])
ON CONFLICT (chain, symbol) DO UPDATE
  SET address    = EXCLUDED.address,
      decimals   = EXCLUDED.decimals,
      roles      = EXCLUDED.roles,
      enabled    = TRUE,
      updated_at = NOW();
