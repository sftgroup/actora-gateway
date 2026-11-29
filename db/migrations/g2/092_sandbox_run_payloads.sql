-- 092_sandbox_run_payloads.sql
-- 沙盒调用留痕（2.5）：为每次真实出网调用保留入参 / 出参，供开发者在调用流水里
-- 排查「为什么这次调用失败」。写入前统一做敏感键脱敏 + 长度截断
-- （见 services/sandbox-runs.ts），不落完整响应体。
ALTER TABLE sandbox_test_runs ADD COLUMN IF NOT EXISTS request TEXT;
ALTER TABLE sandbox_test_runs ADD COLUMN IF NOT EXISTS response TEXT;
