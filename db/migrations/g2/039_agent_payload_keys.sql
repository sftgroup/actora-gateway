-- ---------------------------------------------------------------------------
-- 039_agent_payload_keys.sql — 平台托管 Agent payload 密钥（每个 Agent 一把）
-- ---------------------------------------------------------------------------
-- 背景：Studio 此前的链上发布会把 AES 密钥明文写进 NFT 元数据（`aes_key_hex`），
-- 导致 IPFS 上的加密载荷形同虚设。本表承载「平台托管私钥」方案：
--
--   1. 服务端为**每次发布**生成一把独立的 secp256k1 密钥对（每个 Agent 一把）；
--   2. 私钥用环境主密钥（PAYLOAD_KEY_KEK）经 AES-256-GCM 封装后落库
--      （`private_key_ct`），明文永不落盘、也绝不回传；
--   3. 发布时用公钥 ECIES 包裹 AES key，只把密文写入链上属性
--      `eciesEncryptedKey`（替代原来的明文 `aes_key_hex`）；
--   4. 作者把本表的 `key_id` 写进链上属性 `payload_key_id`，因此
--      agentId → keyId → 公钥 的绑定在链上永久可查，无需第二笔交易。
--
-- 字段：
--   key_id           网关生成的 UUID（对外主键；发布时写进 payload_key_id 属性）
--   owner_address    申领时登录钱包（导出鉴权 + 归属过滤）
--   public_key       04 前缀未压缩公钥（130 hex，无 0x；与 SDK eciesEncrypt 入参一致）
--   private_key_ct   AES-256-GCM(KEK) 密文，格式 <kekId>:<iv>:<tag>:<ct>（全 hex）
--   kek_id           KEK 版本标识，便于将来轮换主密钥
--   payload_key_mode 'hosted'（平台托管；不同于 v1/v2/v3 的客户端派生）
--   chain, agent_id  铸造后由索引器按链上 payload_key_id 回填（best-effort）
--   export_count / last_exported_at  导出审计（可重复导出，逐次计数）
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_payload_keys (
  key_id            UUID PRIMARY KEY,
  owner_address     VARCHAR(42) NOT NULL,
  public_key        TEXT NOT NULL,
  private_key_ct    TEXT NOT NULL,
  kek_id            VARCHAR(32) NOT NULL,
  payload_key_mode  VARCHAR(32) NOT NULL DEFAULT 'hosted',
  chain             VARCHAR(16),
  agent_id          INTEGER,
  export_count      INTEGER NOT NULL DEFAULT 0,
  last_exported_at  TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 归属查询按小写地址比较（与 agents.owner 的既有比较方式一致）
CREATE INDEX IF NOT EXISTS idx_agent_payload_keys_owner ON agent_payload_keys(LOWER(owner_address));

-- 每个 Agent 至多一把密钥；未回填（agent_id IS NULL）的行不受约束
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_payload_keys_agent
  ON agent_payload_keys(chain, agent_id) WHERE agent_id IS NOT NULL;

-- 回填后与 agents 复合主键 (chain, id) 对齐；两个列均可为 NULL，
-- 按 MATCH SIMPLE 语义（任一列为 NULL 则不校验）不影响待绑定的新行。
ALTER TABLE agent_payload_keys DROP CONSTRAINT IF EXISTS agent_payload_keys_agent_fkey;
ALTER TABLE agent_payload_keys ADD CONSTRAINT agent_payload_keys_agent_fkey
  FOREIGN KEY (chain, agent_id) REFERENCES agents(chain, id);
