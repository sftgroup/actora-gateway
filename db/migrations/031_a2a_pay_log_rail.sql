-- 031_a2a_pay_log_rail.sql
-- AItrader REQ-4: 扣费明细透传——审计表标注实际支付方式（rail）。
-- 值域：'x402'（预存 ledger 扣费）/ 'mpc'（Agent MPC 钱包代付）/ 'sessionKey'（Session Key 自动代付）。
-- 历史记录为 NULL（前端按「预存」或省略展示）。
ALTER TABLE a2a_pay_log ADD COLUMN IF NOT EXISTS rail TEXT;
