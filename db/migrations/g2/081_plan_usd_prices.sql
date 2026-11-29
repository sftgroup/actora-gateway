-- 081: 订阅计划的美元定价（定价基准 = 美元）
-- ---------------------------------------------------------------------------
-- 背景：此前计划价只以 wei 存储，法币轨下单时才用汇率（PAYOUT_USD_PRICE_<CHAIN> /
-- FIAT_TOKEN_USD_PRICE）现算美元，导致同一计划的卡支付金额随行情漂移、续期金额不一致。
--
-- 现在：作者以「美元」定价（price_usd_cents 为权威值），法币实收**直接**取该值；
-- 链上合约已冻结、仍按 wei 收款，因此链上计划只是多一份美元镜像（不改合约）。
-- 未写入本表的计划保持旧的「wei × 汇率」折算，行为不回归。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS plan_usd_prices (
  chain         TEXT        NOT NULL,
  agent_id      INTEGER     NOT NULL,
  plan_id       BIGINT      NOT NULL,
  price_usd_cents INTEGER   NOT NULL CHECK (price_usd_cents >= 0),
  updated_by    TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id, plan_id)
);

COMMENT ON TABLE plan_usd_prices IS
  '订阅计划的美元定价（美分）。法币下单优先取此值；缺失时回退 wei×汇率。';
