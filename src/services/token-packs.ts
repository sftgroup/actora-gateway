// ---------------------------------------------------------------------------
// AgentX Gateway — Token Packs service
// ---------------------------------------------------------------------------
// 超额 token 包 addon（AGENTX_CHARGING_PLAN §7.1）：
// 套餐每日配额（quota_daily）耗尽后，已购 token 包继续放行平台 LLM 对话。
// 扣费顺序：套餐配额 → token 包（先到期先用）→ 429 daily_quota。
// 购买链路与 tenant-plan 订阅一致（零经手）：用户向 payTo 转账 → 引擎验证 →
// buyTokenPack 激活（reference 幂等防重复）。余额/消耗全部走 DB 持久化。
// ---------------------------------------------------------------------------

import type { ChainKey } from '@0xinfrax/payments'
import { getPool } from '../lib/db'
import { config } from '../config'
import { log } from './chain-data-reader'

export interface TokenPackSpec {
  id: string
  label: string
  tokens: number
  priceUsd: number
}

/** 平台 token 包规格（与 AGENTX_CHARGING_PLAN §7.1 定价一致） */
export const TOKEN_PACK_SPECS: TokenPackSpec[] = [
  { id: '5m', label: '5M', tokens: 5_000_000, priceUsd: 9.9 },
  { id: '20m', label: '20M', tokens: 20_000_000, priceUsd: 29.9 },
  { id: '100m', label: '100M', tokens: 100_000_000, priceUsd: 99.9 },
]

export const TOKEN_PACK_VALID_DAYS = 30

export function getTokenPackSpec(packId: string): TokenPackSpec | null {
  return TOKEN_PACK_SPECS.find((s) => s.id === packId) ?? null
}

/** USD 定价 → OXA wei（复用平台美元汇率，同 resolveTenantPlanAmountWei） */
export async function resolveTokenPackAmountWei(packId: string): Promise<bigint | null> {
  const spec = getTokenPackSpec(packId)
  if (!spec) return null
  return BigInt(Math.round((spec.priceUsd / config.fiatTokenUsdPrice) * 1e18))
}

/**
 * 惰性过期 + 返回租户活跃 token 包剩余总量。
 * 已到期（expires_at < now）的 active 包先置为 expired，再求活跃包剩余。
 */
export async function getActiveTokenPackBalance(tenantId: string): Promise<number> {
  const pool = getPool()
  await pool.query(
    `UPDATE token_packs SET status = 'expired'
     WHERE tenant_id = $1 AND status = 'active' AND expires_at < NOW()`,
    [tenantId]
  )
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(tokens - used_tokens), 0)::int AS remaining
     FROM token_packs
     WHERE tenant_id = $1 AND status = 'active' AND used_tokens < tokens`,
    [tenantId]
  )
  return Number(rows[0]?.remaining ?? 0)
}

/**
 * 原子扣减 token 包余额（先到期先用，可跨包）。
 * 单个包的扣减是原子的（LEAST 防超扣）；包扣满自动置 consumed。
 * @returns 实际扣减的 token 数（余额不足时扣到 0 为止）
 */
export async function consumeTokenPacks(tenantId: string, tokens: number): Promise<number> {
  if (tokens <= 0) return 0
  const pool = getPool()
  let remaining = Math.floor(tokens)
  let consumed = 0
  // 最多 20 个包（规格上限足够），每轮扣一个最早到期的包
  for (let guard = 0; guard < 20 && remaining > 0; guard++) {
    const { rows } = await pool.query(
      `UPDATE token_packs t
       SET used_tokens = used_tokens + LEAST($2, t.tokens - t.used_tokens),
           status = CASE
             WHEN used_tokens + LEAST($2, t.tokens - t.used_tokens) >= t.tokens THEN 'consumed'
             ELSE status END
       WHERE t.id = (
         SELECT id FROM token_packs
         WHERE tenant_id = $1 AND status = 'active' AND used_tokens < tokens AND expires_at > NOW()
         ORDER BY expires_at ASC, created_at ASC
         LIMIT 1
       )
       RETURNING LEAST($2, t.tokens - t.used_tokens) AS deducted`,
      [tenantId, remaining]
    )
    if (!rows.length) break
    const deduct = Number(rows[0].deducted)
    if (deduct <= 0) break
    consumed += deduct
    remaining -= deduct
  }
  if (consumed > 0) {
    log.info(`consumeTokenPacks(tenant=${tenantId}, tokens=${tokens}) → consumed=${consumed}`)
  }
  return consumed
}

/**
 * 激活 token 包（chain / x402 轨）：验证支付金额覆盖包价、付款方为租户钱包，
 * 然后写入一个 active 包（30 天滚动）。reference（txHash）幂等防重复激活。
 * @returns 激活的包信息，或 null（非有效支付 / 包不存在 / 重复）
 */
export async function buyTokenPack(input: {
  subscriber: string
  packId: string
  txHash: string
  chain: ChainKey
  verify: (txHash: string, chain: ChainKey) => Promise<bigint | null>
}): Promise<{ packId: string; tokens: number; expiresAt: string } | null> {
  const spec = getTokenPackSpec(input.packId)
  if (!spec) return null
  const amountWei = await resolveTokenPackAmountWei(input.packId)
  if (amountWei === null) return null

  const credited = await input.verify(input.txHash, input.chain)
  if (credited === null || credited < amountWei) return null

  const { rows: payRows } = await getPool().query(
    'SELECT from_address FROM x402_payments WHERE tx_hash = $1',
    [input.txHash.toLowerCase()]
  )
  const from = (payRows[0]?.from_address ?? '').toLowerCase()
  if (!from || from !== input.subscriber.toLowerCase()) return null

  const { rows } = await getPool().query(
    `INSERT INTO token_packs (tenant_id, tokens, expires_at, reference)
     SELECT t.id, $2, NOW() + ($3 || ' days')::interval, $4
     FROM tenants t
     WHERE t.wallet_address = $1
     ON CONFLICT (reference) DO NOTHING
     RETURNING id, tokens, expires_at`,
    [from.toLowerCase(), spec.tokens, TOKEN_PACK_VALID_DAYS, input.txHash.toLowerCase()]
  )
  if (!rows.length) return null // 租户不存在或 reference 已激活过
  log.info(`buyTokenPack(subscriber=${from}, pack=${input.packId}, tx=${input.txHash}) → pack=${rows[0].id}`)
  return {
    packId: input.packId,
    tokens: Number(rows[0].tokens),
    expiresAt: new Date(rows[0].expires_at).toISOString(),
  }
}

/** 租户已购 token 包列表（Billing 页展示） */
export async function listTokenPacks(tenantId: string): Promise<unknown[]> {
  const { rows } = await getPool().query(
    `SELECT id, tokens, used_tokens, status, expires_at, created_at
     FROM token_packs
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [tenantId]
  )
  return rows.map((r) => ({
    id: r.id,
    tokens: Number(r.tokens),
    usedTokens: Number(r.used_tokens),
    remaining: Number(r.tokens) - Number(r.used_tokens),
    status: r.status,
    expiresAt: new Date(r.expires_at).toISOString(),
    createdAt: new Date(r.created_at).toISOString(),
  }))
}
