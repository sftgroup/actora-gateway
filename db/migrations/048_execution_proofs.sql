-- ---------------------------------------------------------------------------
-- 048_execution_proofs.sql — P5.4 执行证明记录 + ValidationRegistry 请求/响应
-- ---------------------------------------------------------------------------
-- execution_proofs：signed-manifest-v1 证明包落库（GET /api/v1/proofs/:proofId）。
--   proof_id      调用方定义的稳定 ID；payload 保存完整证明包（含 manifest/签名）。
--   manifest_hash 执行后哈希（= 链上 validationResponse 的 responseHash）。
-- validation_requests：链上 ValidationRegistry 的本地镜像（幂等键 chain+request_hash）。
--   status: requested（已发 requestValidation）/ responded（已发 validationResponse）。
--   tx_hash / response_tx_hash 分别记录两次写入的交易哈希。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS execution_proofs (
  proof_id       VARCHAR(128) PRIMARY KEY,
  agent_id       INTEGER NOT NULL,
  chain          VARCHAR(16) NOT NULL,
  manifest_hash  VARCHAR(66) NOT NULL,
  signer         VARCHAR(42) NOT NULL,
  payload        JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_execution_proofs_agent
  ON execution_proofs(chain, agent_id);

CREATE TABLE IF NOT EXISTS validation_requests (
  chain             VARCHAR(16) NOT NULL,
  request_hash      VARCHAR(66) NOT NULL,
  agent_id          INTEGER NOT NULL DEFAULT 0,
  proof_id          VARCHAR(128),
  status            VARCHAR(16) NOT NULL DEFAULT 'requested',
  tx_hash           VARCHAR(66),
  request_uri       TEXT NOT NULL DEFAULT '',
  response          SMALLINT,
  response_uri      TEXT NOT NULL DEFAULT '',
  response_hash     VARCHAR(66),
  response_tx_hash  VARCHAR(66),
  tag               TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain, request_hash)
);

CREATE INDEX IF NOT EXISTS idx_validation_requests_agent
  ON validation_requests(chain, agent_id);
CREATE INDEX IF NOT EXISTS idx_validation_requests_proof
  ON validation_requests(proof_id);
