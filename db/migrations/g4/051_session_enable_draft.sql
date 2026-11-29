-- ---------------------------------------------------------------------------
-- 051_session_enable_draft.sql — v1（KeelSessionValidator）会话的 enable 草稿
-- ---------------------------------------------------------------------------
-- owner enable 的 userOpHash 绑定 nonce 与 gas，**必须在 enable 时冻结整份 op**，
-- 用户签的就是这份 op 的哈希；confirm 时重新估算会得到不同的哈希 → 签名失配。
--   ① module_version：'v1' = KeelSessionValidator；'v0' = 旧 session module
--      （无 slot，链上定位不到，Keel 口径只能让用户重新授权一次）；
--   ② slot：validator 副本下标（v1 用 0，与 Keel 内置 sessionValidatorCopies 对齐）；
--   ③ enable_draft_json：{ account, op, userOpHash }，bigint 已字符串化。
-- ---------------------------------------------------------------------------

ALTER TABLE aa_auto_renew ADD COLUMN IF NOT EXISTS module_version VARCHAR(8) NOT NULL DEFAULT 'v0';
ALTER TABLE aa_auto_renew ADD COLUMN IF NOT EXISTS slot INTEGER NOT NULL DEFAULT 0;
ALTER TABLE aa_auto_renew ADD COLUMN IF NOT EXISTS enable_draft_json JSONB;
-- disable 返回的撤销草稿（relay /disable 的 draft 或本地两段 batch）：owner 签名前冻结，
-- revoke 时原样回传 —— 撤销 hash 同样绑定 nonce/gas，重新构造会失配。
ALTER TABLE aa_auto_renew ADD COLUMN IF NOT EXISTS revoke_draft_json JSONB;

ALTER TABLE aa_spend_sessions ADD COLUMN IF NOT EXISTS enable_draft_json JSONB;

-- 续订扫描只认 v1 行（v0 行在 v1 下无法定位链上副本）
CREATE INDEX IF NOT EXISTS idx_aa_auto_renew_v1
  ON aa_auto_renew(chain, renew_status) WHERE module_version = 'v1';
