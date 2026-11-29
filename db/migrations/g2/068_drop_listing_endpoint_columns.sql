-- ---------------------------------------------------------------------------
-- 068_drop_listing_endpoint_columns.sql — 删除 agent_listings 中已被接管的列
-- ---------------------------------------------------------------------------
-- 前置：067 已执行且已上线（读路径切到 agent_endpoints / agent_specs，写路径双写）。
-- 067 之后 agent_listings 只表达「上架意图」：
--   chain, agent_id, visibility, pricing_type, price_wei, created_at, updated_at
-- 以下列的事实源已迁到 agent_endpoints / agent_specs，本迁移把它们删掉：
--   endpoint / protocol         → agent_endpoints(kind, url, is_primary)
--   status / probe_result /
--   probed_at / retry_after     → agent_endpoints(status, probe_result, probed_at, retry_after)
--   tags                        → agent_specs.tags
--
-- ⚠️ 不可逆：执行后回滚到 067 之前的镜像会因缺列报错；回滚须连同本迁移一起回滚。
--    建议执行前 pg_dump -t agent_listings 留档。
-- ---------------------------------------------------------------------------

-- 依赖待删列的索引先显式删除（DROP COLUMN 也会级联，这里只是让意图清晰）。
DROP INDEX IF EXISTS idx_agent_listings_live;
DROP INDEX IF EXISTS idx_agent_listings_tags;

ALTER TABLE agent_listings DROP COLUMN IF EXISTS endpoint;
ALTER TABLE agent_listings DROP COLUMN IF EXISTS protocol;
ALTER TABLE agent_listings DROP COLUMN IF EXISTS tags;
ALTER TABLE agent_listings DROP COLUMN IF EXISTS status;
ALTER TABLE agent_listings DROP COLUMN IF EXISTS probe_result;
ALTER TABLE agent_listings DROP COLUMN IF EXISTS probed_at;
ALTER TABLE agent_listings DROP COLUMN IF EXISTS retry_after;
