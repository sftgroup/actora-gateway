-- ---------------------------------------------------------------------------
-- 077_payload_key_revocation.sql — 托管密钥授权可撤销（加密 runtime 收口）
-- ---------------------------------------------------------------------------
-- 背景：039 的 `agent_payload_keys` 只有「创建 / 导出」，没有「撤销」——
-- 一旦绑定，平台就永久持有该 agent 的托管私钥（KEK 信封）。这与「开发者随时
-- 可收回平台的运行授权」冲突，也无法表达 `runtime='self'`（开发者自己运行）。
--
-- 本迁移：
--   1. 增加 `revoked_at` / `revoked_by`：撤销时**同时清空 `private_key_ct`**，
--      平台在物理上不再具备解密能力（不是仅打标记）。
--   2. 把「每个 Agent 至多一把」的唯一索引收窄为「至多一把**未撤销**」，
--      使撤销后可重新申领（重新发布）新密钥。
--   3. 为解密路径增加「有效密钥」部分索引，避免每次查询都过滤全表。
--
-- 语义：
--   - 撤销是不可逆的：密文已删除，审计行保留（谁在何时撤销）。
--   - 撤销后 `decryptAgentPayload` 返回 409 `authorization_revoked`，
--     链上 `payload_key_id` 仍指向旧 keyId，但平台已无法解封。
-- ---------------------------------------------------------------------------

ALTER TABLE agent_payload_keys
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_by VARCHAR(42);

-- 旧唯一索引把「已撤销」也算作占用，撤销后无法重新申领 → 换成仅约束未撤销行。
DROP INDEX IF EXISTS idx_agent_payload_keys_agent;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_payload_keys_agent
  ON agent_payload_keys(chain, agent_id)
  WHERE agent_id IS NOT NULL AND revoked_at IS NULL;

-- 解密 / 导出路径：只取未撤销且仍有密文的行。
CREATE INDEX IF NOT EXISTS idx_agent_payload_keys_active
  ON agent_payload_keys(chain, agent_id)
  WHERE agent_id IS NOT NULL AND revoked_at IS NULL;
