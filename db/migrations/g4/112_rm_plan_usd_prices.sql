-- ---------------------------------------------------------------------------
-- 112_rm_plan_usd_prices.sql — G2 plan_usd_prices 的 G4 只读副本（同库触发器复制）
-- ---------------------------------------------------------------------------
-- 背景（P2 盘点，见 docs/P2_TASKS.md §读模型复制）：
--   G4 的 x402 订阅（x402-subscription）需要读计划美元价；此前是跨域直读
--   G2 表 plan_usd_prices。按 P2 拍板结论改为「同库触发器复制到 G4 只读副本」，
--   消除该跨域读边。
--
-- 归属：源表 plan_usd_prices@G2；副本 rm_plan_usd_prices 归 G4
--   （R4：迁移目录 = 建表归属组）。G4 只读，禁止应用侧写入；
--   源表结构不变，本文件不含任何对 plan_usd_prices 的 ALTER。
--
-- 机制：
--   * 唯一写入口是触发器 fn_plan_usd_prices_rm_sync()，TS 侧不得写入本表；
--   * 触发器只写 rm_plan_usd_prices，不写回 plan_usd_prices；
--   * DELETE 按 OLD 三列主键删副本；UPDATE 改主键时先删 OLD 再 upsert NEW；
--   * price_version = 源表 updated_at 的微秒时间戳（单调，供调用方比对版本）；
--   * 首次全量回填 + 重复执行安全（本文件可多次执行）。
--
-- 源侧写约定（G2 一致性契约，见 docs/P2_TASKS.md §5）：任何直接写 plan_usd_prices
--   的路径必须 SET updated_at = NOW()，否则 price_version 不前进；
--   同一事务内多次写同一行版本不变（批量改价需逐行独立事务）。
-- ---------------------------------------------------------------------------

-- ── 只读副本表 ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS rm_plan_usd_prices (
  chain             TEXT        NOT NULL,
  agent_id          INTEGER     NOT NULL,
  plan_id           BIGINT      NOT NULL,
  price_usd_cents   INTEGER     NOT NULL,
  price_version     BIGINT      NOT NULL,
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id, plan_id)
);

-- ── 同步触发器 ─────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION fn_plan_usd_prices_rm_sync()
RETURNS trigger
LANGUAGE plpgsql
-- 收紧 search_path：避免调用方 search_path 影响函数内的表解析
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM rm_plan_usd_prices
     WHERE chain = OLD.chain
       AND agent_id = OLD.agent_id
       AND plan_id = OLD.plan_id;
    RETURN OLD;
  END IF;

  -- UPDATE 改主键：先按 OLD 清理，再按 NEW 重新 upsert，避免留下孤儿副本行
  IF TG_OP = 'UPDATE'
     AND (OLD.chain IS DISTINCT FROM NEW.chain
          OR OLD.agent_id IS DISTINCT FROM NEW.agent_id
          OR OLD.plan_id IS DISTINCT FROM NEW.plan_id) THEN
    DELETE FROM rm_plan_usd_prices
     WHERE chain = OLD.chain
       AND agent_id = OLD.agent_id
       AND plan_id = OLD.plan_id;
  END IF;

  INSERT INTO rm_plan_usd_prices
    (chain, agent_id, plan_id, price_usd_cents, price_version, source_updated_at, synced_at)
  VALUES (
    NEW.chain,
    NEW.agent_id,
    NEW.plan_id,
    NEW.price_usd_cents,
    (EXTRACT(EPOCH FROM NEW.updated_at) * 1000000)::bigint,
    NEW.updated_at,
    -- NOW() 是事务开始时间；若写入方用 clock_timestamp() / 应用侧 Date，
    -- NEW.updated_at 可能晚于 NOW()，会让副本命中 synced_at < source_updated_at
    -- 而被判 stale（钱路径 503）。取两者较大值保持自洽不变式；
    -- 外部手工写副本（不经过触发器）仍可能被检出，检测能力不降。
    GREATEST(NOW(), NEW.updated_at)
  )
  ON CONFLICT (chain, agent_id, plan_id) DO UPDATE
    SET price_usd_cents   = EXCLUDED.price_usd_cents,
        price_version     = EXCLUDED.price_version,
        source_updated_at = EXCLUDED.source_updated_at,
        synced_at         = GREATEST(NOW(), EXCLUDED.source_updated_at);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_plan_usd_prices_rm_sync ON plan_usd_prices;
CREATE TRIGGER trg_plan_usd_prices_rm_sync
AFTER INSERT OR UPDATE OR DELETE ON plan_usd_prices
FOR EACH ROW EXECUTE FUNCTION fn_plan_usd_prices_rm_sync();

-- ── 首次全量回填（幂等：重复执行只刷新价与版本） ───────────────────────────

INSERT INTO rm_plan_usd_prices
  (chain, agent_id, plan_id, price_usd_cents, price_version, source_updated_at, synced_at)
SELECT chain,
       agent_id,
       plan_id,
       price_usd_cents,
       (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint,
       updated_at,
       GREATEST(NOW(), updated_at)
  FROM plan_usd_prices
ON CONFLICT (chain, agent_id, plan_id) DO UPDATE
  SET price_usd_cents   = EXCLUDED.price_usd_cents,
      price_version     = EXCLUDED.price_version,
      source_updated_at = EXCLUDED.source_updated_at,
      synced_at         = GREATEST(NOW(), EXCLUDED.source_updated_at);
