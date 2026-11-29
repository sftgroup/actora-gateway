-- ---------------------------------------------------------------------------
-- 091: 限次试用链接（M3）
-- ---------------------------------------------------------------------------
-- 开发者给内测用户生成一条不可猜的链接（token 即凭证），直连沙盒 Agent：
--   · 每次 tools/call 消耗 1 次，tools/list 免费（只暴露只读工具）；
--   · 固定 20 次、7 天过期、可随时撤销；
--   · 公开调用不要求登录，token 失效/过期/用完都返回可读错误。
--
-- sandbox_test_runs 补 `source`：区分开发者自测（self，计入上线预检）与
-- 外部试用（trial，不计入预检），两者都进入 M5 调用流水。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sandbox_trial_links (
  id                BIGSERIAL PRIMARY KEY,
  token             TEXT NOT NULL UNIQUE,
  sandbox_agent_id  INTEGER NOT NULL,
  owner             TEXT NOT NULL,
  max_calls         INTEGER NOT NULL DEFAULT 20 CHECK (max_calls > 0),
  used_calls        INTEGER NOT NULL DEFAULT 0 CHECK (used_calls >= 0),
  expires_at        TIMESTAMPTZ NOT NULL,
  revoked_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sandbox_trial_links_owner_agent
  ON sandbox_trial_links (LOWER(owner), sandbox_agent_id, created_at DESC);

ALTER TABLE sandbox_test_runs
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'self';

CREATE INDEX IF NOT EXISTS idx_sandbox_test_runs_agent_source
  ON sandbox_test_runs (agent_id, source, created_at DESC);

COMMENT ON COLUMN sandbox_trial_links.token IS
  '试用链接凭证（base64url，不可猜）。公开端点 /api/v1/trial/:token 直接使用。';
COMMENT ON COLUMN sandbox_test_runs.source IS
  'self = 开发者自测（计入上线预检）；trial = 外部试用链接调用（不计入预检）。';
