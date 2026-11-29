-- ---------------------------------------------------------------------------
-- 111_rm_agent_specs.sql — G2 agent_specs 的 G4 只读副本（同库触发器复制）
-- ---------------------------------------------------------------------------
-- 背景（P2 盘点，见 docs/P2_TASKS.md §读模型复制）：
--   G4 的 free-quota 需要读 agent_specs；此前是跨域直读 G2 表。
--   按 P2 拍板结论改为「同库触发器复制到 G4 只读副本」，消除跨域写/读边。
--
-- 结构：
--   rm_agent_specs  源表 agent_specs 的只读副本，仅复制 4 列
--                   （chain / agent_id / card / spec_version）+
--                   source_updated_at（= 源表 updated_at）+ synced_at（副本同步时间）
--
-- 机制：
--   * 唯一写入口是触发器 fn_agent_specs_rm_sync()，TS 侧不得写入本表；
--   * 触发器只写 rm_agent_specs，不写回 agent_specs；
--   * DELETE 按 OLD 主键删副本；UPDATE 改主键时先删 OLD 再 upsert NEW；
--   * 首次全量回填 + 重复执行安全（本文件可多次执行）。
--
-- 归属：副本表 rm_agent_specs 登记为 G4（R4：迁移目录 = 建表归属组）；
--   唯一写入口是挂在 G2 的 agent_specs 上的触发器，G4 只读消费。
-- ---------------------------------------------------------------------------

-- ── 只读副本表 ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS rm_agent_specs (
  chain             VARCHAR(16) NOT NULL,
  agent_id          INTEGER     NOT NULL,
  card              JSONB       NOT NULL DEFAULT '{}'::jsonb,
  spec_version      VARCHAR(16) NOT NULL DEFAULT '1.0',
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain, agent_id)
);

-- ── 同步触发器 ─────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION fn_agent_specs_rm_sync()
RETURNS trigger
LANGUAGE plpgsql
-- 收紧 search_path：避免调用方 search_path 影响函数内的表解析
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM rm_agent_specs
     WHERE chain = OLD.chain
       AND agent_id = OLD.agent_id;
    RETURN OLD;
  END IF;

  -- UPDATE 改主键：先按 OLD 清理，再按 NEW 重新 upsert，避免留下孤儿副本行
  IF TG_OP = 'UPDATE'
     AND (OLD.chain IS DISTINCT FROM NEW.chain
          OR OLD.agent_id IS DISTINCT FROM NEW.agent_id) THEN
    DELETE FROM rm_agent_specs
     WHERE chain = OLD.chain
       AND agent_id = OLD.agent_id;
  END IF;

  INSERT INTO rm_agent_specs (chain, agent_id, card, spec_version, source_updated_at, synced_at)
  VALUES (NEW.chain, NEW.agent_id, NEW.card, NEW.spec_version, NEW.updated_at, NOW())
  ON CONFLICT (chain, agent_id) DO UPDATE
    SET card              = EXCLUDED.card,
        spec_version      = EXCLUDED.spec_version,
        source_updated_at = EXCLUDED.source_updated_at,
        synced_at         = NOW();

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_specs_rm_sync ON agent_specs;
CREATE TRIGGER trg_agent_specs_rm_sync
AFTER INSERT OR UPDATE OR DELETE ON agent_specs
FOR EACH ROW EXECUTE FUNCTION fn_agent_specs_rm_sync();

-- ── 首次全量回填（幂等：重复执行只刷新 card / spec_version / source_updated_at） ──

INSERT INTO rm_agent_specs (chain, agent_id, card, spec_version, source_updated_at, synced_at)
SELECT chain, agent_id, card, spec_version, updated_at, NOW()
  FROM agent_specs
ON CONFLICT (chain, agent_id) DO UPDATE
  SET card              = EXCLUDED.card,
      spec_version      = EXCLUDED.spec_version,
      source_updated_at = EXCLUDED.source_updated_at,
      synced_at         = NOW();
