-- 058_drop_legacy_tables.sql
-- 清理已退役、且没有任何生产代码读写的表：
--   chat_messages           → 会话历史已迁移到 conversation-service
--   developer_applications  → 开发者人工申请流程 R19.5 已下线
--   agent_payer_wallets     → Agent 自主 MPC 钱包已下线
--   payment_vouchers        → MPP 通道凭证，MPP rail 已移除
--   payment_sessions        → MPP 通道会话，MPP rail 已移除
--
-- 保留：fiat_subscriptions / fiat_payouts（/api/v1/fiat 只读查询仍在用）、
--       jobs / job_milestones（发行扩展位，暂未启用）。

DROP TABLE IF EXISTS payment_vouchers CASCADE;
DROP TABLE IF EXISTS payment_sessions CASCADE;
DROP TABLE IF EXISTS agent_payer_wallets CASCADE;
DROP TABLE IF EXISTS developer_applications CASCADE;
DROP TABLE IF EXISTS chat_messages CASCADE;
