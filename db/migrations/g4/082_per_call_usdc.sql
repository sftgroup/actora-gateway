-- ---------------------------------------------------------------------------
-- 082: 按次定价改为美元/USDC 基准
-- ---------------------------------------------------------------------------
-- 背景（2026-11-01 口径）：x402 生态的按次支付以 USDC 为事实标准，原生币按次
-- 单价既不符合市场，也无法在跨链/中心化之间统一。改为：
--
--   · `agent_listings.price_usd_cents` = **权威按次单价**（美分整数）。
--     未设置（NULL）= 该 Agent 不开放按次调用（不再有全局兜底价）。
--     中心化 Agent 同样适用（`chain='central'`），单位歧义随之消失。
--   · `agent_listings.price_wei` 保留为历史列，不再参与计费，也不参与展示。
--   · 审计表补 `token`：区分原生币（NULL）与 USDC（合约地址），否则按次金额
--     无法与周期额度对账（6/18 位精度差异同样需要币种标识）。
-- ---------------------------------------------------------------------------

ALTER TABLE agent_listings
  ADD COLUMN IF NOT EXISTS price_usd_cents INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_listings_price_usd_cents_check'
  ) THEN
    ALTER TABLE agent_listings
      ADD CONSTRAINT agent_listings_price_usd_cents_check
      CHECK (price_usd_cents IS NULL OR price_usd_cents > 0);
  END IF;
END $$;

COMMENT ON COLUMN agent_listings.price_usd_cents IS
  '按次单价（美元美分，权威值）。NULL = 不开放按次调用；结算按链 USDC 精度折算最小单位。';
COMMENT ON COLUMN agent_listings.price_wei IS
  '历史列（081 之前的原生币按次价），082 起不再参与计费与展示。';

ALTER TABLE spend_events
  ADD COLUMN IF NOT EXISTS token TEXT;

ALTER TABLE a2a_pay_log
  ADD COLUMN IF NOT EXISTS token TEXT;

-- 任务挂起时下发给前端的付款信息（SSE 重放也要能显示 USDC）。
ALTER TABLE a2a_task_results
  ADD COLUMN IF NOT EXISTS payment_token TEXT,
  ADD COLUMN IF NOT EXISTS payment_price_usd_cents INTEGER;

COMMENT ON COLUMN spend_events.token IS
  'ERC-20 合约地址（小写）。NULL = 原生币；按次 USDC 支付时用于按币种统计周期额度。';
COMMENT ON COLUMN a2a_pay_log.token IS
  'ERC-20 合约地址（小写）。NULL = 原生币；按次审计按币种区分金额口径。';
COMMENT ON COLUMN a2a_task_results.payment_token IS
  'awaiting_payment 的结算代币合约地址（082 起为 USDC）；NULL = 历史原生币。';
COMMENT ON COLUMN a2a_task_results.payment_price_usd_cents IS
  'awaiting_payment 的权威单价（美元美分），供前端直接展示。';
