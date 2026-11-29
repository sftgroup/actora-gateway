-- 099 — x402 防滥用：Free 额度收紧 + 监控索引 + collector 语义
--
-- 1) Free 套餐每月只含 2 次成功结算（测试期），降低「自买自卖」套利空间；
--    需要更多次数只能升级套餐或由管理员设置 x402_settlements_override。
-- 2) 为单 Agent RPM、单租户日上限、异常循环检测补查询索引。
-- 3) a2a_pay_log.collector 不再默认 'developer'：非 x402 轨（订阅扣费占位）
--    不应被统计成开发者直收；x402 记账路径显式写入 developer / platform。

UPDATE plans SET x402_settlements_monthly = 2 WHERE slug = 'free';

ALTER TABLE a2a_pay_log ALTER COLUMN collector DROP DEFAULT;
ALTER TABLE a2a_pay_log ALTER COLUMN collector DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_x402_settlement_events_agent_created
  ON x402_settlement_events (agent_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_x402_settlement_events_tenant_created
  ON x402_settlement_events (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_x402_settlement_events_payer_created
  ON x402_settlement_events (lower(payer), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_x402_settlement_reservations_agent_created
  ON x402_settlement_reservations (agent_id, created_at DESC);
