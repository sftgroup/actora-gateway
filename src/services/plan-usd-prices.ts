// ---------------------------------------------------------------------------
// Actora Gateway — 订阅计划的美元定价（定价基准 = 美元）
// ---------------------------------------------------------------------------
// 计划的权威价格是 `plan_usd_prices.price_usd_cents`（美分整数，避免浮点）。
// 法币轨直接按它收款 —— 价格稳定、下单不依赖汇率；
// 链上合约已冻结仍按 wei 收款，所以链上计划只在小表里存一份美元镜像，
// 由管理端在「作者改价」时同步，不改合约。
// 没有美元定价的历史计划走旧的「wei × 汇率」折算（见 payment-intents.ts）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

/** 单计划美元价上限（$100,000），挡住手滑多打几个 0。 */
export const MAX_USD_CENTS = 10_000_000

export function isValidUsdCents(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_USD_CENTS
}

/** 读取计划的美元定价；未设置 → null（调用方回退到汇率折算）。 */
export async function getPlanUsdCents(chain: string, agentId: number, planId: number): Promise<number | null> {
  const { rows } = await getPool().query(
    `SELECT price_usd_cents FROM plan_usd_prices
      WHERE chain = $1 AND agent_id = $2 AND plan_id = $3`,
    [chain, agentId, planId]
  )
  const value = rows[0]?.price_usd_cents
  return value === undefined || value === null ? null : Number(value)
}

/** 一次取某个 Agent 全部计划的美元定价（详情页避免 N+1）。 */
export async function listPlanUsdCents(chain: string, agentId: number): Promise<Map<number, number>> {
  const { rows } = await getPool().query(
    `SELECT plan_id, price_usd_cents FROM plan_usd_prices WHERE chain = $1 AND agent_id = $2`,
    [chain, agentId]
  )
  const map = new Map<number, number>()
  for (const row of rows) map.set(Number(row.plan_id), Number(row.price_usd_cents))
  return map
}

export async function setPlanUsdCents(input: {
  chain: string
  agentId: number
  planId: number
  priceUsdCents: number
  updatedBy?: string | null
}): Promise<void> {
  await getPool().query(
    `INSERT INTO plan_usd_prices (chain, agent_id, plan_id, price_usd_cents, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (chain, agent_id, plan_id) DO UPDATE
       SET price_usd_cents = EXCLUDED.price_usd_cents,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
    [input.chain, input.agentId, input.planId, input.priceUsdCents, input.updatedBy ?? null]
  )
}

/** 删除美元定价 → 该计划回退到「wei × 汇率」。 */
export async function clearPlanUsdCents(chain: string, agentId: number, planId: number): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `DELETE FROM plan_usd_prices WHERE chain = $1 AND agent_id = $2 AND plan_id = $3`,
    [chain, agentId, planId]
  )
  return (rowCount ?? 0) > 0
}

/**
 * 美分 → wei（向上取整），`usdPerToken` 为 1 枚原生币/内部计价单位的美元价。
 * 仅在「美元价 → 链上/内部 wei 镜像」时使用；汇率未配置返回 null。
 */
export function usdCentsToWei(priceUsdCents: number, usdPerToken: number): bigint | null {
  if (!Number.isFinite(usdPerToken) || usdPerToken <= 0) return null
  if (priceUsdCents <= 0) return 0n
  const rateMicro = BigInt(Math.round(usdPerToken * 1e6))
  if (rateMicro <= 0n) return null
  // cents/100 美元 ÷ 每枚美元价 × 1e18；rateMicro 已放大 1e6，分子同步放大。
  const numerator = BigInt(priceUsdCents) * 10n ** 24n
  const denominator = 100n * rateMicro
  return (numerator + denominator - 1n) / denominator
}
