// ---------------------------------------------------------------------------
// Actora Gateway — A2A 访问边界（订阅制）
// ---------------------------------------------------------------------------
// 2026-11-08：按次自动代扣（ERC-4337 session key）随 AA 一并下线。网关不再
// 代用户签名、不再代付、不再记账，口径收敛为：
//
//   canAccessAgentOrPay(sub, agentId)
//     ① 拥有 / 订阅 → 放行（mode='subscription'），不扣费；
//     ② 未订阅 → 返回 402 载荷（payTo = 开发者 payout_address / USDC 单价），
//        由调用方决定订阅，或由外部 x402 客户端自行付款。
//
// 平台只做护照 / 回执 / 声誉 / 运维，不碰钱、不抽成。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { log } from './chain-data-reader'
import { parseAgentChain } from '../platform/lib/agent-chain-key'
import { agentAccessPort, agentPayeePort, type AgentPayGatePort } from '../shared/contracts'
import { usdCentsToTokenUnits } from '../platform/lib/money'
import { getPerCallPriceForPay } from './x402-per-call-price-rm'
import { usdcFor } from '../lib/stablecoins'

/** 按次 402 载荷：结算资产固定为 USDC（082 口径）。 */
export interface PerCallPayment {
  payTo: string
  /** USDC 最小单位（沿用旧字段名，兼容既有 402 消费方）。 */
  priceWei: string
  /** USDC 合约地址（小写）。 */
  token: string
  tokenSymbol: 'USDC'
  tokenDecimals: number
  /** 权威单价（美元美分），与计划定价同一单位。 */
  priceUsdCents: number
  /** 按次定价副本版本（源表 updated_at 的微秒时间戳），用于回显与排障。 */
  priceVersion?: string
  network?: string
}

export interface A2AAccessResult {
  allowed: boolean
  /** 'subscription' | 'denied' */
  mode: 'subscription' | 'denied'
  /** 本次调用金额（订阅放行为 0）。 */
  amountWei: string
  /** 需要付款 / 未订阅时为 true（调用方据此返回 402）。 */
  insufficient?: boolean
  /** 未订阅时的收款方与单价（USDC，见 PerCallPayment）。 */
  payment?: PerCallPayment
  reason?: string
  /** 拒绝码（对客户端稳定）：SUBSCRIPTION_REQUIRED / PER_CALL_PRICE_NOT_CONFIGURED / PAYOUT_NOT_CONFIGURED。 */
  spendCode?: string
}

function denied(reason: string): A2AAccessResult {
  return { allowed: false, mode: 'denied', amountWei: '0', reason }
}

/**
 * A2A 委派访问边界：拥有 / 订阅 → 放行；否则返回 402 付款要求（不代付）。
 * @param opts.chain 结算链（缺省 config.perCallChain）
 */
export async function canAccessAgentOrPay(
  subscriber: string,
  agentId: number,
  opts?: { refId?: string; chain?: string },
): Promise<A2AAccessResult> {
  const sub = (subscriber || '').toLowerCase()
  if (!sub || sub === 'unknown') return denied('unknown subscriber')

  const rawChain = opts?.chain ?? config.perCallChain
  const chain = parseAgentChain(rawChain)
  if (!chain) return denied(`不支持的结算链：${rawChain}`)

  // 1. 拥有 / 订阅 → 放行，不扣费。
  try {
    if (await agentAccessPort().canAccess(sub, agentId, chain)) {
      return { allowed: true, mode: 'subscription', amountWei: '0' }
    }
  } catch (err) {
    log.warn(`canAccessAgentOrPay: canAccessAgent failed: ${(err as Error).message}`)
  }

  // 2. 解析 402 challenge 的价格与收款方（082：单价 = 美元美分，结算 = USDC）。
  //    收款方 = agents.payout_address（**直达开发者**，平台不代收）。未配置则
  //    不生成 402 —— 宁可拒绝，也不把钱收进平台账户再二次出金。
  const price = await getPerCallPriceForPay(chain, agentId)
  if (!price.ok) {
    // stale / error 不新增对外 code（保持既有契约），仅日志区分原因
    if (price.reason !== 'missing') {
      log.warn(
        `canAccessAgentOrPay: per-call price ${price.reason} (agent=${agentId} chain=${chain})`,
      )
    }
    return {
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      reason: `Agent #${agentId} 未设置按次价（需开发者按 USDC 定价）`,
      spendCode: 'PER_CALL_PRICE_NOT_CONFIGURED',
    }
  }
  const priceUsdCents = price.cents

  let usdc: { address: string; decimals: number; symbol: 'USDC' }
  try {
    usdc = usdcFor(chain)
  } catch (err) {
    log.warn(`canAccessAgentOrPay: USDC not configured on ${chain}: ${(err as Error).message}`)
    return denied(`链 ${chain} 未配置 USDC 结算资产`)
  }

  const payout = await agentPayeePort().payee(agentId, chain)
  if (!payout) {
    return {
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      reason: `Agent #${agentId} 未配置收款地址（payout_address）`,
      spendCode: 'PAYOUT_NOT_CONFIGURED',
    }
  }

  return {
    allowed: false,
    mode: 'denied',
    amountWei: '0',
    insufficient: true,
    payment: {
      payTo: payout.payTo,
      priceWei: usdCentsToTokenUnits(priceUsdCents, usdc.decimals).toString(),
      token: usdc.address,
      tokenSymbol: usdc.symbol,
      tokenDecimals: usdc.decimals,
      priceUsdCents,
      priceVersion: price.priceVersion,
    },
    reason: `Agent #${agentId} 需要订阅后才能调用`,
    spendCode: 'SUBSCRIPTION_REQUIRED',
  }
}

/** P3-2d：G2 → G4 端口薄绑定（A2AAccessResult 与 A2AAccessResultLite 结构等价，直连不裁剪）。 */
export const agentPayGatePort: AgentPayGatePort = { canAccessOrPay: canAccessAgentOrPay }
