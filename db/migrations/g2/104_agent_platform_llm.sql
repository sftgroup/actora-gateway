-- 104: 平台 LLM 兜底（P6）
-- 开发者未配置默认 BYOK Key 时，可按 Agent 开关改用平台 LLM Key 执行；
-- 模型 token 计入 Agent 所有者租户（usage_logs.key_source='platform_agent'），
-- 并在收费（x402 402）/ 执行前做额度与 Agent 日上限闸门。
ALTER TABLE agents ADD COLUMN IF NOT EXISTS use_platform_llm BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS platform_llm_model TEXT;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS platform_llm_daily_limit INTEGER NOT NULL DEFAULT 500;
