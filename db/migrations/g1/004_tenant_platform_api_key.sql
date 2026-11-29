-- ============================================================
-- Actora Gateway — Tenant Platform API Key
-- ============================================================
-- Each tenant gets an Actora platform API key for programmatic
-- access as an alternative to wallet-signature JWT auth.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS api_key TEXT UNIQUE;

-- Generate keys for existing tenants that don't have one yet.
-- Prefix unified to `actora_` (2026-09-18). This migration has already been
-- applied in production, so the change only affects freshly created databases.
UPDATE tenants
SET api_key = 'actora_' || encode(gen_random_bytes(16), 'hex')
WHERE api_key IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_api_key ON tenants(api_key)
  WHERE api_key IS NOT NULL;
