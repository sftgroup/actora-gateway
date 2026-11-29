-- ---------------------------------------------------------------------------
-- 078_entitlement_quota.sql — 调用权次数配额
-- ---------------------------------------------------------------------------
-- 061 的 entitlements 只有「时间窗」：一旦发放，窗口内可无限调用。免费额度
-- （`free_quota`）与按次凭证（`x402_per_call`）需要**次数**语义，否则「送 10 次」
-- 无法表达。
--
--   quota  NULL = 不限次（保持现有时间窗语义）；>= 0 = 总次数上限
--   used   已消耗次数；判权要求 used < quota（quota 为 NULL 时不看 used）
--
-- 扣减是单条 UPDATE 的原子自增（`used = used + 1 ... WHERE used < quota`），
-- 因此并发调用不会超发。重新发放同一幂等键**不重置** used（补量请调大 quota
-- 或换 reference 发新的一条）。
-- ---------------------------------------------------------------------------

ALTER TABLE entitlements
  ADD COLUMN IF NOT EXISTS quota INTEGER,
  ADD COLUMN IF NOT EXISTS used  INTEGER NOT NULL DEFAULT 0;

ALTER TABLE entitlements DROP CONSTRAINT IF EXISTS chk_entitlements_quota;
ALTER TABLE entitlements ADD  CONSTRAINT chk_entitlements_quota
  CHECK (quota IS NULL OR quota >= 0);

ALTER TABLE entitlements DROP CONSTRAINT IF EXISTS chk_entitlements_used;
ALTER TABLE entitlements ADD  CONSTRAINT chk_entitlements_used
  CHECK (used >= 0);

-- 判权热路径改为「未撤销 + 未过期 + 未用尽」的部分索引，
-- 用尽的行不再参与索引扫描。
DROP INDEX IF EXISTS idx_entitlements_active;
CREATE INDEX IF NOT EXISTS idx_entitlements_active
  ON entitlements (chain, agent_id, subject)
  WHERE revoked_at IS NULL AND (quota IS NULL OR used < quota);
