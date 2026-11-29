-- ---------------------------------------------------------------------------
-- 106: Keel WaaS 入账 webhook 投递台账
-- ---------------------------------------------------------------------------
-- Keel 以 at-least-once 语义推送 WaaS 事件（deposit.* / sweep.*）。本表以
-- `delivery_id` 为幂等键，保证同一投递只执行业务一次：
--   · processing：正在处理（首次插入或失败后重投）；
--   · done      ：已成功处理，后续同 delivery_id 的重投直接回 200 忽略；
--   · failed    ：业务处理失败，保留 last_error；Keel 重投时 attempts+1 并重试。
-- `payload` 保留原始事件体，便于排障与事后补偿；`received_at` 用于按时间巡检。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS keel_webhook_events (
  delivery_id TEXT PRIMARY KEY,
  event_id    TEXT,
  event_type  TEXT,
  status      TEXT NOT NULL DEFAULT 'processing',  -- processing | done | failed
  attempts    INT NOT NULL DEFAULT 1,
  last_error  TEXT,
  payload     JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_keel_webhook_events_received
  ON keel_webhook_events (received_at DESC);
