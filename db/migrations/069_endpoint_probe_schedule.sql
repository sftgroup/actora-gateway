-- ---------------------------------------------------------------------------
-- 069_endpoint_probe_schedule.sql — 端点探活调度（后台重探）
-- ---------------------------------------------------------------------------
-- 068 之后端点与探活只有 `agent_endpoints` 一个事实源，但探活只在开发者
-- 上架 / 手动重探时发生。069 起由后台调度器定期重探：
--   live   ：每 30 分钟重探一次（probed_at 过期）；
--   failed ：retry_after 到期后重探，成功自动回 live。
--
-- 本迁移只加一个支撑调度查询的部分索引，不改表结构。
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_agent_endpoints_probe_due
  ON agent_endpoints(probed_at NULLS FIRST)
  WHERE kind IN ('a2a', 'mcp') AND status IN ('live', 'failed');
