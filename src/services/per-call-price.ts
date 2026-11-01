// ---------------------------------------------------------------------------
// Actora Gateway — 按次调用单价（开发者在上架记录里声明的价格）
// ---------------------------------------------------------------------------
// 402 报价优先级：`agent_listings.price_wei`（仅 pricing_type='per_call'）
//                 → 未声明 / 非法 → 平台全局单价 `X402_PRICE_WEI`。
//
// 只认「链上 Agent」：listing 的 `price_wei` 单位是该链原生币，而中心化 Agent
// （负 ID，listing chain='central'）的 `price_wei` 是平台内部计价单位，两者不能
// 混用；跨链同理（按 agentId 会串到别的链的同 ID Agent）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

/**
 * 读该 Agent 声明的按次单价（wei）。没有声明 / 非按次 / 非正数 / 读失败 → null，
 * 调用方据此回退全局单价（读失败不能让交易链路直接挂掉）。
 */
export async function resolvePerCallPriceWei(agentId: number, chain: string): Promise<bigint | null> {
  if (!Number.isInteger(agentId) || agentId <= 0) return null

  try {
    const { rows } = await getPool().query(
      `SELECT price_wei FROM agent_listings
        WHERE chain = $1 AND agent_id = $2 AND pricing_type = 'per_call'
        LIMIT 1`,
      [chain, agentId],
    )
    const raw = rows[0]?.price_wei
    if (raw === null || raw === undefined || raw === '') return null

    let price: bigint
    try {
      price = BigInt(String(raw))
    } catch {
      log.warn(`resolvePerCallPriceWei: price_wei 不是整数（agent=${agentId} chain=${chain}）`)
      return null
    }
    return price > 0n ? price : null
  } catch (err) {
    log.warn(
      `resolvePerCallPriceWei failed: agent=${agentId} chain=${chain}: ${(err as Error).message}`,
    )
    return null
  }
}
