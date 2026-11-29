-- 107 — Keel listing 增量对账游标
--
-- 开发者撤回/改价由 Gateway 主动 PATCH/DELETE，本地状态权威；但条目也可能在
-- Keel 侧被运营删除或改状态。定时任务用 `GET /market/listings/mine?since=`
-- 拉增量（含墓碑），把本地失效的 payee 回落平台代收。
--
-- 单行表：id 恒为 TRUE，since 为上一次已处理窗口的上界（ISO8601 由应用写入）。

CREATE TABLE IF NOT EXISTS x402_listing_cursor (
  id boolean PRIMARY KEY DEFAULT TRUE CHECK (id),
  since timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
