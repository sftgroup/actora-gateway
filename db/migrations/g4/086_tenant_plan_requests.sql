-- ---------------------------------------------------------------------------
-- 086_tenant_plan_requests.sql — B 端套餐「链下开通」申请单（T9-2）
-- ---------------------------------------------------------------------------
-- 背景：生产未接入 Stripe（平台套餐法币轨不可用），且链上轨在
-- `FIAT_TOKEN_USD_PRICE` 未配置时被定价守卫拒绝。B 端需要一个可闭环的开通
-- 路径：提交申请 → 平台审批（线下对公收款）→ 审批通过即落套餐与限额。
--
-- 状态机：pending → approved | rejected | cancelled
-- 同一租户最多一条 pending（部分唯一索引兜底）。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS tenant_plan_requests (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id       UUID NOT NULL REFERENCES plans(id),
  status        TEXT NOT NULL DEFAULT 'pending',
  contact       TEXT,
  note          TEXT,
  decision_note TEXT,
  decided_by    TEXT,
  decided_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE tenant_plan_requests DROP CONSTRAINT IF EXISTS tenant_plan_requests_status_ck;
ALTER TABLE tenant_plan_requests ADD CONSTRAINT tenant_plan_requests_status_ck
  CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_tenant_plan_requests_status
  ON tenant_plan_requests(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tenant_plan_requests_tenant
  ON tenant_plan_requests(tenant_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_plan_requests_pending
  ON tenant_plan_requests(tenant_id) WHERE status = 'pending';

COMMENT ON TABLE tenant_plan_requests IS 'B 端套餐链下开通申请（审批通过后套用套餐并同步限额）';
