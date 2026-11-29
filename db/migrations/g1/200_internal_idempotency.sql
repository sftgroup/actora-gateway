-- 108 — /internal/v1 幂等台账
--
-- G1 契约（docs/INTERNAL_API.md §4）：幂等记录必须落库，与业务写入同事务，
-- 禁止只放进程内存（重启后仍然生效）。
--
-- 作用域 = 调用方 + 端点路径；同一 (scope, idem_key) 只允许一条。
-- request_hash 用于判定「同键异体」：不一致时返回 409 IDEMPOTENCY_MISMATCH，
-- 且不执行副作用。response 保存首次响应，供重放原样返回。

CREATE TABLE IF NOT EXISTS internal_idempotency (
  scope         TEXT NOT NULL,
  idem_key      TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER NOT NULL DEFAULT 0,
  response      JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope, idem_key)
);

CREATE INDEX IF NOT EXISTS idx_internal_idempotency_created_at
  ON internal_idempotency(created_at DESC);
