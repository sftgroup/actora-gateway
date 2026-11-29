-- 085_plan_max_agents.sql
-- T6 托管套餐：按档位限制托管（中心化 Agent）数量。
-- Free 1 / Pro 5 / Enterprise 20。未订阅套餐（plan_id NULL）在代码侧按 Free 档兜底。

ALTER TABLE plans ADD COLUMN IF NOT EXISTS max_agents INT NOT NULL DEFAULT 1;

UPDATE plans SET max_agents = 1  WHERE slug = 'free';
UPDATE plans SET max_agents = 5  WHERE slug = 'pro';
UPDATE plans SET max_agents = 20 WHERE slug = 'enterprise';
