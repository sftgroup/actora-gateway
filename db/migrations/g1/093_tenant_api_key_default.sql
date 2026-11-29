-- 093_tenant_api_key_default.sql
-- 显式默认 LLM Key：游客 / x402 调用只使用开发者指定的默认 Key，
-- 不再依赖「最新创建的 active Key」这一隐式规则。

ALTER TABLE tenant_api_keys
  ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false;

-- 存量回填：每个租户把最新的 active Key 设为默认；已有默认的租户不覆盖。
UPDATE tenant_api_keys k
   SET is_default = true
 WHERE k.id IN (
   SELECT DISTINCT ON (t.tenant_id) t.id
     FROM tenant_api_keys t
    WHERE t.is_active = true
      AND NOT EXISTS (
        SELECT 1 FROM tenant_api_keys d
         WHERE d.tenant_id = t.tenant_id AND d.is_default = true
      )
    ORDER BY t.tenant_id, t.created_at DESC
 );

-- 每个租户最多一个默认 Key。
CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_api_keys_one_default
  ON tenant_api_keys (tenant_id)
  WHERE is_default = true;
