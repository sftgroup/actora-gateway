-- ---------------------------------------------------------------------------
-- 096_agent_runs.sql — 单次 Agent 调用（run）生命周期
-- ---------------------------------------------------------------------------
-- 背景：
--   一次「对话调用」= 一条 run。gateway 目前只在流结束后写 usage_logs（计费）
--   与 receipts（可验签凭证），缺「这次调用从开始到结束发生了什么」的记录，
--   排障时无法回答：失败原因、端到端延迟、用的哪个模型、流是否中断。
--
-- 设计要点：
--   * 只存元数据，不存 message / prompt / output 正文（隐私 + 体积）。
--   * 不建 tenants / agents 外键 —— 调用流水是历史观测数据，租户与 agent
--     变更/注销后仍需保留（与 receipts 同一原则）。
--   * status：running（调用中）→ ok | error。进程重启遗留的 running 行由
--     idx_agent_runs_running 支撑的巡检脚本/人工清理，不在本表做 TTL。
--   * llm_source 为空表示尚未确定（流中断在 llmSource 下发之前）。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_runs (
  run_id            UUID         PRIMARY KEY,
  tenant_id         UUID,
  tenant_address    VARCHAR(128) NOT NULL DEFAULT '',
  subject           VARCHAR(128) NOT NULL DEFAULT '',
  end_user_id       VARCHAR(128),
  chain             VARCHAR(16)  NOT NULL DEFAULT '',
  agent_id          INTEGER,
  status            VARCHAR(16)  NOT NULL DEFAULT 'running',
  llm_source        VARCHAR(16)  NOT NULL DEFAULT '',
  model             VARCHAR(64),
  prompt_tokens     INTEGER      NOT NULL DEFAULT 0,
  completion_tokens INTEGER      NOT NULL DEFAULT 0,
  total_tokens      INTEGER      NOT NULL DEFAULT 0,
  tool_calls        INTEGER      NOT NULL DEFAULT 0,
  latency_ms        INTEGER,
  message_chars     INTEGER      NOT NULL DEFAULT 0,
  idempotency_key   TEXT         NOT NULL DEFAULT '',
  error             TEXT         NOT NULL DEFAULT '',
  started_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  finished_at       TIMESTAMPTZ,
  meta              JSONB        NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS chk_agent_runs_status;
ALTER TABLE agent_runs ADD CONSTRAINT chk_agent_runs_status
  CHECK (status IN ('running', 'ok', 'error'));

ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS chk_agent_runs_llm_source;
ALTER TABLE agent_runs ADD CONSTRAINT chk_agent_runs_llm_source
  CHECK (llm_source IN ('', 'platform', 'byok'));

CREATE INDEX IF NOT EXISTS idx_agent_runs_started
  ON agent_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant
  ON agent_runs(tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent
  ON agent_runs(chain, agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_subject
  ON agent_runs(LOWER(subject), started_at DESC);
-- 调用中的行（进程重启会留下 running）：供巡检/清理按时间扫。
CREATE INDEX IF NOT EXISTS idx_agent_runs_running
  ON agent_runs(started_at) WHERE status = 'running';
