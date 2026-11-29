-- 089_sandbox_test_runs.sql
-- 沙盒自测留痕（M4）：每次实际出网的自测（tools/list / tools/call）都记一行，
-- 用于上线预检里的「自测成功 ≥3 次」。
--   · 只记录真的发到上游的调用（本地校验失败不记）；
--   · 上线后**不删除**：沙盒行通过 superseded_by 指向新 Agent，日志按 agent_id 保留，
--     M5 的调用流水页与线上调用共用同一份数据。
CREATE TABLE IF NOT EXISTS sandbox_test_runs (
  id BIGSERIAL PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  method TEXT NOT NULL,
  tool TEXT,
  ok BOOLEAN NOT NULL,
  latency_ms INTEGER,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sandbox_test_runs_owner_agent
  ON sandbox_test_runs (LOWER(owner), agent_id, created_at DESC);
