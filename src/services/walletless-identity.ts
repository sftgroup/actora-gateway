// ---------------------------------------------------------------------------
// Actora Gateway — 无钱包身份（邮箱）
// ---------------------------------------------------------------------------
// Stripe 订阅者可以完全没有加密钱包。平台不为其创建链上地址，而是用
// `stripe:<sha256(email)>` 作为 tenant 的稳定身份串：
//   - tenants.wallet_address 仍保持 NOT NULL（历史代码大量依赖非空字符串）
//   - 邮箱存 tenant_identities，便于对账与后续合并身份
//   - 该身份不能发起链上支付，只能订阅 / 使用 Mint 的 API Key 调用 MCP
// ---------------------------------------------------------------------------

import crypto from 'crypto'
import { getPool } from '../lib/db'
import { upsertWalletlessTenant } from '../platform/services/tenant-store'
import { log } from './chain-data-reader'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX_EMAIL_LEN = 254

/** 归一化邮箱；非法返回 null（不做 DNS / 投递校验）。 */
export function normalizeEmail(raw: unknown): string | null {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!value || value.length > MAX_EMAIL_LEN || !EMAIL_RE.test(value)) return null
  return value
}

/** 邮箱 → 稳定身份串（同一邮箱永远得到同一个 tenant）。 */
export function syntheticAddressForEmail(email: string): string {
  const digest = crypto.createHash('sha256').update(email).digest('hex').slice(0, 40)
  return `stripe:${digest}`
}

/** 是否为本模块创建的无钱包身份。 */
export function isWalletlessAddress(address: string | null | undefined): boolean {
  return typeof address === 'string' && address.startsWith('stripe:')
}

export interface WalletlessTenant {
  tenantId: string
  address: string
}

/**
 * 按邮箱查找或创建租户。并发安全：依赖 wallet_address 的唯一约束。
 * 新租户继承 Free 档限额（plan_id + 正数 quota），0 不再表示「不限」；
 * 购买 tenant-plan 后由 bindTenantPlan 正常提档。
 */
export async function ensureWalletlessTenant(email: string): Promise<WalletlessTenant> {
  const address = syntheticAddressForEmail(email)
  const pool = getPool()

  const existing = await pool.query('SELECT id FROM tenants WHERE wallet_address = $1', [address])
  let tenantId = existing.rows[0]?.id as string | undefined

  if (!tenantId) {
    const freePlan = await pool.query(
      `SELECT id, quota_daily FROM plans WHERE slug = 'free' LIMIT 1`
    )
    const planId = freePlan.rows[0]?.id ?? null
    const quotaDaily = Number(freePlan.rows[0]?.quota_daily ?? 5000)
    const inserted = await upsertWalletlessTenant(address, planId, quotaDaily)
    tenantId = inserted.id as string
    log.info(`walletless tenant created: ${address}`)
  }

  await pool.query(
    `INSERT INTO tenant_identities (tenant_id, kind, value)
     VALUES ($1, 'email', $2)
     ON CONFLICT (kind, value) DO NOTHING`,
    [tenantId, email]
  )

  return { tenantId, address }
}

/** 邮箱 → 租户 id（不创建）。 */
export async function findTenantIdByEmail(email: string): Promise<string | null> {
  const { rows } = await getPool().query(
    `SELECT tenant_id FROM tenant_identities WHERE kind = 'email' AND value = $1`,
    [email]
  )
  return (rows[0]?.tenant_id as string) ?? null
}

/** 租户 id → 绑定邮箱（链上付款成功后发领取码用）。 */
export async function findEmailByTenantId(tenantId: string): Promise<string | null> {
  const { rows } = await getPool().query(
    `SELECT value FROM tenant_identities WHERE tenant_id = $1 AND kind = 'email' LIMIT 1`,
    [tenantId]
  )
  return (rows[0]?.value as string) ?? null
}

/** 身份串 → 租户 id（无钱包用户与普通钱包用户通用）。 */
export async function findTenantIdByAddress(address: string): Promise<string | null> {
  const { rows } = await getPool().query(
    'SELECT id FROM tenants WHERE wallet_address = $1',
    [address.toLowerCase()]
  )
  return (rows[0]?.id as string) ?? null
}
