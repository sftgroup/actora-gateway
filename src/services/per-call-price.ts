// ---------------------------------------------------------------------------
// Actora Gateway — 按次单价（美元美分为权威值，USDC 结算）
// ---------------------------------------------------------------------------
// 2026-11-01 口径（迁移 082）：x402 生态的按次支付事实标准是 USDC，因此
//   · 单价以 **美元美分** 存 `agent_listings.price_usd_cents`，与 081 订阅计划同单位；
//   · 结算把美分折算成该链 USDC 的最小单位（BSC 18 位、ETH/Base 6 位）；
//   · **没有全局兜底价**：未设置 = 不开放按次调用（由调用方返回 409 引导定价）。
//
// 中心化 Agent（负 ID）同样取 `chain='central'` 的上架行：美分是跨链统一口径，
// 不存在「内部计价单位 vs 原生币」的单位歧义。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

/** 单次按次价上限 10 万美元（防手滑写成百万）。 */
export const MAX_PER_CALL_USD_CENTS = 10_000_000

export function isValidPerCallUsdCents(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_PER_CALL_USD_CENTS
}

/**
 * 读该 Agent 的按次单价（美分）。
 * @returns null = 未设置 / 非按次 / 读失败 —— 调用方须判定「未开放按次调用」。
 */
export async function resolvePerCallUsdCents(agentId: number, chain: string): Promise<number | null> {
  if (!Number.isInteger(agentId) || agentId === 0) return null
  const listingChain = agentId < 0 ? 'central' : chain

  try {
    const { rows } = await getPool().query(
      `SELECT price_usd_cents FROM agent_listings
        WHERE chain = $1 AND agent_id = $2 AND pricing_type = 'per_call'
        LIMIT 1`,
      [listingChain, agentId],
    )
    const raw = rows[0]?.price_usd_cents
    if (raw === null || raw === undefined) return null
    const cents = Number(raw)
    return isValidPerCallUsdCents(cents) ? cents : null
  } catch (err) {
    log.warn(
      `resolvePerCallUsdCents failed: agent=${agentId} chain=${listingChain}: ${(err as Error).message}`,
    )
    return null
  }
}

/**
 * 美分 → 代币最小单位。USDC 的 $0.01 = 10^(decimals-2) 个最小单位
 * （6 位链为 1e4，BSC 的 18 位为 1e16）。
 */
export function usdCentsToTokenUnits(cents: number, decimals: number): bigint {
  if (!Number.isInteger(cents) || cents <= 0) return 0n
  if (!Number.isInteger(decimals) || decimals < 2 || decimals > 36) {
    throw new Error(`unsupported token decimals: ${decimals}`)
  }
  return BigInt(cents) * 10n ** BigInt(decimals - 2)
}
