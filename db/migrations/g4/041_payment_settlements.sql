-- Actora Gateway — payment settlements（Keel 支付契约 v1 的结算记录）
-- ---------------------------------------------------------------------------
-- PC-4：`GET /api/v1/payment/settlement/{reference}` 的持久化底座。
--
-- 语义（与 Keel 2026-10-20 答复一致）：
--   * reference 由调用方生成（<= 100 字符），唯一标识一次业务写操作；
--     链上写操作可直接用 txHash 作 reference（x402 即如此）。
--   * 相同 reference 重复提交不重复入账，返回首次结果。
--   * 契约响应字段：reference / chainId / payer / amountWei / asset /
--     method? / metadata? / settledAt —— **不含 txHash**。
--   * tx_hash 仅作内部留存（链上交叉核验），不出现在 API 响应中。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS payment_settlements (
  reference   TEXT PRIMARY KEY CHECK (char_length(reference) BETWEEN 1 AND 100),
  chain_id    INTEGER NOT NULL,
  chain       TEXT NOT NULL,
  payer       TEXT NOT NULL,
  amount_wei  TEXT NOT NULL,
  asset       TEXT NOT NULL,
  method      TEXT,
  metadata    JSONB,
  tx_hash     TEXT,
  settled_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_settlements_payer ON payment_settlements (payer);
CREATE INDEX IF NOT EXISTS idx_payment_settlements_settled_at ON payment_settlements (settled_at DESC);
