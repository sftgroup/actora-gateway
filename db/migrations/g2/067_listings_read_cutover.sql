-- ---------------------------------------------------------------------------
-- 067_listings_read_cutover.sql — 上架 / 端点读路径切换到共用底座
-- ---------------------------------------------------------------------------
-- 067 之后的事实源划分：
--   agents          链上索引的实时元数据（索引器写入）
--   agent_specs     对外描述快照（含 tags；上架标签转 declared）
--   agent_endpoints 端点 + 协议 + 探活状态 + 24h 冷却  ← 唯一事实源
--   agent_listings  上架意图：visibility / pricing_type / price_wei（无 status 语义）
--
-- 本迁移**不删列**：
--   端点 / 探活 / tags 全部继续与 agent_listings 双写，回滚到旧镜像仍可工作；
--   DROP COLUMN 留给 068（观察一轮确认没有旧读者后再执行）。
--
-- 迁移只做三件事：
--   1) 对账：只存在于 agent_listings、尚未进 agent_endpoints 的端点补写；
--   2) 合并：agent_listings.tags 补进尚未声明过的 agent_specs 行；
--   3) 加索引：支撑可见性判定的「有 live 主端点」子查询。
-- ---------------------------------------------------------------------------

-- 1) 端点对账（幂等）。is_primary 只在同 kind 还没有主端点时置 true，
--    否则会撞 uq_agent_endpoints_primary。
INSERT INTO agent_endpoints
  (chain, agent_id, kind, url, is_primary, status, probe_result, probed_at, retry_after)
SELECT
  l.chain,
  l.agent_id,
  CASE WHEN l.protocol IN ('a2a', 'mcp') THEN l.protocol ELSE 'a2a' END,
  l.endpoint,
  NOT EXISTS (
    SELECT 1 FROM agent_endpoints e
     WHERE e.chain = l.chain
       AND e.agent_id = l.agent_id
       AND e.kind = CASE WHEN l.protocol IN ('a2a', 'mcp') THEN l.protocol ELSE 'a2a' END
       AND e.is_primary
  ),
  CASE WHEN l.status IN ('pending', 'live', 'failed', 'delisted') THEN l.status ELSE 'pending' END,
  l.probe_result,
  l.probed_at,
  l.retry_after
FROM agent_listings l
WHERE l.endpoint <> ''
ON CONFLICT (chain, agent_id, kind, url) DO NOTHING;

-- 2) 上架标签并入描述快照：只在 derived 且尚无标签时补，绝不覆盖开发者已声明的 tags。
UPDATE agent_specs s
   SET tags = l.tags,
       updated_at = NOW()
  FROM agent_listings l
 WHERE s.chain = l.chain
   AND s.agent_id = l.agent_id
   AND s.origin = 'derived'
   AND cardinality(s.tags) = 0
   AND cardinality(l.tags) > 0;

-- 3) 可见性判定：public 上架 + 存在 live 主端点。
CREATE INDEX IF NOT EXISTS idx_agent_endpoints_live_primary
  ON agent_endpoints(chain, agent_id) WHERE is_primary AND status = 'live';
