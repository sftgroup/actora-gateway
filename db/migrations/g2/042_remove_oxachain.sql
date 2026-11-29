-- ---------------------------------------------------------------------------
-- 042_remove_oxachain.sql — 下线 OxaChain（chainId 19505）
-- ---------------------------------------------------------------------------
-- 2026-10-20 决定：不再支持 OxaChain，默认链改为 BSC 主网（chainId 56）。
--   1. 各表 chain 列默认值 'oxachain' → 'bsc'（新代码均显式传链，默认值仅兜底）；
--   2. 存量 OxaChain 行直接删除（用户确认「直接移除」，不做归档/迁移）。
--
-- 删除顺序按外键依赖：订阅记录 → 计划 → 钱包 → agents。
-- 幂等：ALTER 与 DELETE 均可安全重跑。
-- ---------------------------------------------------------------------------

ALTER TABLE agents ALTER COLUMN chain SET DEFAULT 'bsc';
ALTER TABLE subscription_plans ALTER COLUMN chain SET DEFAULT 'bsc';
ALTER TABLE chain_subscriptions ALTER COLUMN chain SET DEFAULT 'bsc';
ALTER TABLE aa_auto_renew ALTER COLUMN chain SET DEFAULT 'bsc';
ALTER TABLE agent_payer_wallets ALTER COLUMN chain SET DEFAULT 'bsc';

DELETE FROM aa_auto_renew        WHERE chain = 'oxachain';
DELETE FROM chain_subscriptions  WHERE chain = 'oxachain';
DELETE FROM subscription_plans   WHERE chain = 'oxachain';
DELETE FROM agent_payer_wallets  WHERE chain = 'oxachain';
DELETE FROM agent_payload_keys   WHERE chain = 'oxachain';
DELETE FROM payment_settlements  WHERE chain = 'oxachain';
DELETE FROM fiat_payouts         WHERE payout_chain = 'oxachain';
DELETE FROM fiat_subscriptions   WHERE chain = 'oxachain';
DELETE FROM aa_escrow_events     WHERE chain_id = 19505;
DELETE FROM agents               WHERE chain = 'oxachain';
