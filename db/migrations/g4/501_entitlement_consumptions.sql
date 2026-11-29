-- ---------------------------------------------------------------------------
-- 501_entitlement_consumptions.sql — 调用权消耗幂等台账
-- ---------------------------------------------------------------------------
-- 背景（P6-2 G-7）：`/internal/v1/pay/entitlement-consume` 需要「整条幂等」，
-- 键 = runId。同一 runId 重复投递只扣一次配额，且允许安全重放。
--
-- 设计：run_id 为主键（一次 run 只允许消耗一次）。消耗流程在同一事务内：
--   1. INSERT ... ON CONFLICT (run_id) DO NOTHING RETURNING id
--      有返回 = 首次消耗，继续 UPDATE entitlements used+1；
--      无返回 = 重放，读取本行 consumed 直接返回结果（不再扣减）。
--   2. 首次消耗成功写 consumed = TRUE。
--
-- 台账只记「是否扣减成功」，不镜像 entitlements.used（唯一权威仍是 entitlements）。
-- 保留审计痕迹：谁（subject）、对哪个 agent、哪条链、何时。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS entitlement_consumptions (
  -- 幂等键：一次 agent run 只允许消耗一次配额
  run_id     TEXT PRIMARY KEY,
  subject    TEXT NOT NULL,
  agent_id   BIGINT NOT NULL,
  chain      TEXT NOT NULL DEFAULT 'central',
  -- TRUE = 该次消耗实际扣减成功；FALSE = 无可用配额（重放时据此返回同一结果）
  consumed   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 运营排查：按主体 / agent 回溯消耗记录
CREATE INDEX IF NOT EXISTS idx_entitlement_consumptions_subject
  ON entitlement_consumptions (subject, agent_id, chain);
