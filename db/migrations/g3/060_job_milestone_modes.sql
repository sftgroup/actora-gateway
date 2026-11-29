-- Actora Gateway — 里程碑字段锁（H3 预留）
-- ---------------------------------------------------------------------------
-- 只定稿两个字段的语义，不启用分期结算、不改行数模型：
--   funding_mode   prepaid（先付后做，默认）| escrow（资金托管）
--   validator_kind buyer（买方验收，默认）| platform | third_party
--
-- 注意：**不加** `milestone_index = 0` 约束。
-- 057 已约定「未来分阶段结算只需插入更多 job_milestones 行，不改表结构」，
-- 锁死 index 会破坏这条扩展路径。本迁移只锁「字段取值」，不锁「行数」。
-- ---------------------------------------------------------------------------

ALTER TABLE job_milestones
  ADD COLUMN IF NOT EXISTS funding_mode   VARCHAR(16) NOT NULL DEFAULT 'prepaid',
  ADD COLUMN IF NOT EXISTS validator_kind VARCHAR(16) NOT NULL DEFAULT 'buyer';

-- 与本目录其他迁移同口径：先 DROP IF EXISTS 再 ADD，保证可重复执行。
ALTER TABLE job_milestones DROP CONSTRAINT IF EXISTS chk_funding_mode;
ALTER TABLE job_milestones ADD  CONSTRAINT chk_funding_mode   CHECK (funding_mode   IN ('prepaid', 'escrow'));

ALTER TABLE job_milestones DROP CONSTRAINT IF EXISTS chk_validator_kind;
ALTER TABLE job_milestones ADD  CONSTRAINT chk_validator_kind CHECK (validator_kind IN ('buyer', 'platform', 'third_party'));
