-- ---------------------------------------------------------------------------
-- 113_rm_agent_listing_prices.sql — G2 agent_listings 定价列的 G4 只读副本
-- ---------------------------------------------------------------------------
-- 背景（P2-3b）：G4 的按次调用（agent-x402 / agent-access-pay）需要读
-- `agent_listings.price_usd_cents`，此前跨域直读 G2 表。按 P2 拍板结论改为
-- 「同库触发器复制到 G4 只读副本」。
--
-- 归属：源表 agent_listings@G2；副本 rm_agent_listing_prices 归 G4
--   （R4：迁移目录 = 建表归属组）。G4 只读，禁止应用侧写入；
--   源表结构不变，本文件不含任何对 agent_listings 的 ALTER。
--
-- 机制：
--   * 唯一写入口是触发器 fn_agent_listing_prices_rm_sync()，TS 侧不得写入本表；
--   * 副本只取定价四列（chain / agent_id / price_usd_cents / pricing_type），
--     不复制 endpoint、status 等其它字段；
--   * DELETE 按 OLD (chain, agent_id) 删副本（当前 DELETE 路由只置 delisted，
--     该分支为防御性保留）；
--   * UPDATE 改主键时先删 OLD 再 upsert NEW；
--   * price_version = 源表 updated_at 的微秒时间戳（单调，供读方比对版本）；
--   * synced_at = GREATEST(NOW(), NEW.updated_at)：NOW() 是事务开始时间，
--     若写入方用 clock_timestamp() / 应用侧 Date，NEW.updated_at 可能更晚，
--     取较大值避免副本被判 stale（钱路径误 503）；外部手工写副本仍可被
--     synced_at < source_updated_at 检出。
--
-- 源侧写约定（G2 一致性契约，见 docs/P2_TASKS.md §5）：任何新增的、直接
--   UPDATE agent_listings 的路径必须同时 SET updated_at = NOW()，否则
--   price_version 不前进。
--
-- 首次全量回填 + 重复执行安全（本文件可多次执行）。
-- ---------------------------------------------------------------------------

-- ── 只读副本表 ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS rm_agent_listing_prices (
  chain             TEXT        NOT NULL,
  agent_id          INTEGER     NOT NULL,
  price_usd_cents   INTEGER,
  pricing_type      VARCHAR(16),
  price_version     BIGINT      NOT NULL,
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

-- ── 同步触发器 ─────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION fn_agent_listing_prices_rm_sync()
RETURNS trigger
LANGUAGE plpgsql
-- 收紧 search_path：避免调用方 search_path 影响函数内的表解析
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM rm_agent_listing_prices
     WHERE chain = OLD.chain
       AND agent_id = OLD.agent_id;
    RETURN OLD;
  END IF;

  -- UPDATE 改主键：先按 OLD 清理，再按 NEW 重新 upsert，避免留下孤儿副本行
  IF TG_OP = 'UPDATE'
     AND (OLD.chain IS DISTINCT FROM NEW.chain
          OR OLD.agent_id IS DISTINCT FROM NEW.agent_id) THEN
    DELETE FROM rm_agent_listing_prices
     WHERE chain = OLD.chain
       AND agent_id = OLD.agent_id;
  END IF;

  INSERT INTO rm_agent_listing_prices
    (chain, agent_id, price_usd_cents, pricing_type, price_version, source_updated_at, synced_at)
  VALUES (
    NEW.chain,
    NEW.agent_id,
    NEW.price_usd_cents,
    NEW.pricing_type,
    (EXTRACT(EPOCH FROM NEW.updated_at) * 1000000)::bigint,
    NEW.updated_at,
    GREATEST(NOW(), NEW.updated_at)
  )
  ON CONFLICT (chain, agent_id) DO UPDATE
    SET price_usd_cents   = EXCLUDED.price_usd_cents,
        pricing_type      = EXCLUDED.pricing_type,
        price_version     = EXCLUDED.price_version,
        source_updated_at = EXCLUDED.source_updated_at,
        synced_at         = GREATEST(NOW(), EXCLUDED.source_updated_at);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_listing_prices_rm_sync ON agent_listings;
CREATE TRIGGER trg_agent_listing_prices_rm_sync
AFTER INSERT OR UPDATE OR DELETE ON agent_listings
FOR EACH ROW EXECUTE FUNCTION fn_agent_listing_prices_rm_sync();

-- ── 首次全量回填（幂等：重复执行只刷新价与版本） ───────────────────────────

INSERT INTO rm_agent_listing_prices
  (chain, agent_id, price_usd_cents, pricing_type, price_version, source_updated_at, synced_at)
SELECT chain,
       agent_id,
       price_usd_cents,
       pricing_type,
       (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint,
       updated_at,
       GREATEST(NOW(), updated_at)
  FROM agent_listings
ON CONFLICT (chain, agent_id) DO UPDATE
  SET price_usd_cents   = EXCLUDED.price_usd_cents,
      pricing_type      = EXCLUDED.pricing_type,
      price_version     = EXCLUDED.price_version,
      source_updated_at = EXCLUDED.source_updated_at,
      synced_at         = GREATEST(NOW(), EXCLUDED.source_updated_at);
