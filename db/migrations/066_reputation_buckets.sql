-- ---------------------------------------------------------------------------
-- 066_reputation_buckets.sql — 声誉三态（verified / limited / unobserved）
-- ---------------------------------------------------------------------------
-- 口径（2026-10-30 定案）：三态描述「我们掌握了多少可信观测」，**不是好坏**。
--   * unobserved —— 没有任何观测（回执 / 结算 / 评价都为 0）。表里不落行，读时默认
--                   unobserved：前端显示「暂无数据」，**绝不显示 0 分**。
--   * limited    —— 有观测但样本量 < 20，分数仅供参考。
--   * verified   —— 观测样本量 ≥ 20，分数可以对外背书。
-- 具体阈值只在 `services/reputation-buckets.ts` 里实现一次（本表只存结果）。
--
-- 观测来源：
--   receipts（065）                 → 调用次数 / 成功率 / 延迟 / 最近活动
--   reputation_mirrors（046）       → Oracle 累计结算笔数
--   reputation_feedback（046）      → 未撤销的用户评价条数
--
-- 不建 agents 外键：与 receipts 同理，声誉是历史事实，agent 下架后仍需可读。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_reputation_buckets (
  chain             VARCHAR(16) NOT NULL,
  agent_id          INTEGER     NOT NULL,
  state             VARCHAR(16) NOT NULL DEFAULT 'unobserved',
  observation_count INTEGER     NOT NULL DEFAULT 0,
  receipt_count     INTEGER     NOT NULL DEFAULT 0,
  ok_count          INTEGER     NOT NULL DEFAULT 0,
  error_count       INTEGER     NOT NULL DEFAULT 0,
  settlement_count  INTEGER     NOT NULL DEFAULT 0,
  feedback_count    INTEGER     NOT NULL DEFAULT 0,
  success_rate      NUMERIC(6,4),
  avg_latency_ms    INTEGER,
  last_activity_at  TIMESTAMPTZ,
  computed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

ALTER TABLE agent_reputation_buckets DROP CONSTRAINT IF EXISTS chk_reputation_buckets_state;
ALTER TABLE agent_reputation_buckets ADD CONSTRAINT chk_reputation_buckets_state
  CHECK (state IN ('verified', 'limited', 'unobserved'));

CREATE INDEX IF NOT EXISTS idx_reputation_buckets_state
  ON agent_reputation_buckets(chain, state);
CREATE INDEX IF NOT EXISTS idx_reputation_buckets_activity
  ON agent_reputation_buckets(last_activity_at DESC NULLS LAST);
