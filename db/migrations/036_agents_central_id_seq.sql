-- ---------------------------------------------------------------------------
-- 036_agents_central_id_seq.sql — 补齐中心化 Agent 的负 ID 序列
-- ---------------------------------------------------------------------------
-- 034_agents_central.sql 确立了「中心化 Agent 用负 ID」的方案
-- （agents-central.ts 写入 `VALUES (-NEXTVAL('agents_id_seq'), …)`），
-- 但该迁移只建了 central_plans 表，**从未创建 agents_id_seq 序列** ——
-- 而 agents.id 在 002_agents.sql 里是裸 INTEGER PRIMARY KEY（无 default/identity）。
--
-- 后果：`POST /api/v1/agents/central` 必然 500
--   {"error":"relation \"agents_id_seq\" does not exist"}
-- 生产（2026-09-19 实测）已复现：agents 表 69 行全部为链上索引 agent，
-- central_agents = 0、central_plans = 0，即该接口从未成功过一次。
--
-- 本迁移补齐序列：起始 1 → 生成 -1 / -2 / …，与链上正 ID 永不相撞。
-- 幂等：IF NOT EXISTS；可重跑。
-- ---------------------------------------------------------------------------

CREATE SEQUENCE IF NOT EXISTS agents_id_seq;
