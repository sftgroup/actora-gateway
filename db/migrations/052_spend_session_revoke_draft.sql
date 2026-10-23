-- ---------------------------------------------------------------------------
-- 052_spend_session_revoke_draft.sql — 按次 session 的撤销草稿
-- ---------------------------------------------------------------------------
-- 与 aa_auto_renew.revoke_draft_json 同一口径：Keel v1 的撤销 UserOp 是
-- 「uninstallModule(1,validator) + uninstallModule(4,hook,sessionId)」两段 batch，
-- 其 userOpHash 绑定 nonce 与 gas → **必须在返回 digest 时冻结整份 op**，
-- owner 签的就是这份 op 的哈希；提交时原样回传，重建会得到不同哈希（签名失配）。
-- ---------------------------------------------------------------------------

ALTER TABLE aa_spend_sessions ADD COLUMN IF NOT EXISTS revoke_draft_json JSONB;
