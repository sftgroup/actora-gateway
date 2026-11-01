// ---------------------------------------------------------------------------
// Actora Gateway — x402 订阅的收款通道装配
// ---------------------------------------------------------------------------
// 订阅有三种链上收款方式，路由不应各自拼一遍校验：
//   1. direct  + native : 直付 agent 的 payout_address（默认）
//   2. direct  + USDC   : ERC-20 直付（金额按计划美元价折算成代币最小单位）
//   3. escrow  + native : 付进 x402 托管金库（平台代收，Deposited 事件为凭据）
//
// 本模块只做「收款方 + 金额下限 + 校验函数」的装配，落账仍由
// payments-bridge.subscribeX402 负责（付款方一致性、订阅幂等）。
// ---------------------------------------------------------------------------

import { keelUsdcFor } from '../lib/aa-keel'
import type { ChainKey } from './chain-config'
import { x402EscrowFor } from './chain-config'
import { resolveAgentPayee } from './agent-payout'
import { getPlanUsdCents } from './plan-usd-prices'
import { usdCentsToTokenUnits } from './per-call-price'
import { verifyEscrowDeposit } from './x402'
import { verifyErc20PaymentTo, verifyNativePaymentTo } from './x402-direct'

export type SubscriptionRail = 'direct' | 'escrow'
export type SubscriptionAsset = 'native' | 'usdc'

export interface SubscriptionPayment {
  rail: SubscriptionRail
  asset: SubscriptionAsset
  /** 实际收款地址（direct = agent payout；escrow = 托管金库）。 */
  payee: string
  /** ERC-20 时：计划价折算后的最少到账数量（最小单位）。 */
  expectedUnits?: bigint
  /** 人类可读金额，便于回显（如 "$5.00 USDC"）。 */
  amountDisplay?: string
  verify: (txHash: string, chain: ChainKey) => Promise<bigint | null>
}

export type SubscriptionPaymentResult =
  | { ok: true; payment: SubscriptionPayment }
  | { ok: false; status: number; code: string; message: string }

/**
 * 装配订阅的收款与校验。
 * @param token 结算代币：缺省 = 原生币；`USDC`（或该链 USDC 地址）= ERC-20。
 * @param rail  收款通道：`direct`（默认）| `escrow`。
 */
export async function prepareSubscriptionPayment(input: {
  agentId: number
  planId: number
  chain: ChainKey
  token?: string
  rail?: string
}): Promise<SubscriptionPaymentResult> {
  const rail = String(input.rail ?? 'direct').toLowerCase()
  if (rail !== 'direct' && rail !== 'escrow') {
    return { ok: false, status: 400, code: 'INVALID_RAIL', message: 'rail must be one of: direct | escrow' }
  }

  // ── escrow：平台托管金库（Deposited 事件即凭据）─────────────────────────
  if (rail === 'escrow') {
    const escrow = x402EscrowFor(input.chain)
    if (!escrow) {
      return {
        ok: false,
        status: 409,
        code: 'ESCROW_NOT_CONFIGURED',
        message: `x402 escrow is not configured on ${input.chain}`,
      }
    }
    return {
      ok: true,
      payment: {
        rail: 'escrow',
        asset: 'native',
        payee: escrow,
        // 金额下限由 subscribeX402 按计划价校验；此处只要求事件归属正确。
        verify: (txHash, chain) => verifyEscrowDeposit(txHash, chain, 0n),
      },
    }
  }

  // ── direct：付给 agent 的 payout_address（钱不进平台）─────────────────
  const payee = await resolveAgentPayee(input.agentId, input.chain)
  if (!payee) {
    return {
      ok: false,
      status: 409,
      code: 'PAYOUT_NOT_CONFIGURED',
      message: `Agent ${input.agentId} 未配置收款地址（payout_address）`,
    }
  }

  if (!input.token) {
    return {
      ok: true,
      payment: {
        rail: 'direct',
        asset: 'native',
        payee: payee.payTo,
        verify: (txHash, chain) => verifyNativePaymentTo(txHash, chain, payee.payTo),
      },
    }
  }

  // ── direct + USDC ─────────────────────────────────────────────────────
  if (input.chain === 'sepolia') {
    return { ok: false, status: 409, code: 'TOKEN_NOT_CONFIGURED', message: 'USDC is not configured on sepolia' }
  }
  let usdc: { address: string; decimals: number; symbol: 'USDC' }
  try {
    usdc = keelUsdcFor(input.chain)
  } catch {
    return {
      ok: false,
      status: 409,
      code: 'TOKEN_NOT_CONFIGURED',
      message: `USDC is not configured on ${input.chain}`,
    }
  }
  const token = String(input.token).toLowerCase()
  if (token !== 'usdc' && token !== usdc.address) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_TOKEN',
      message: `unsupported token "${input.token}" (only USDC on ${input.chain})`,
    }
  }

  // ERC-20 订阅只按美元价结算：没有美元价就不能猜持币数量。
  const priceChain = input.agentId < 0 ? 'central' : String(input.chain)
  const cents = await getPlanUsdCents(priceChain, input.agentId, input.planId)
  if (cents === null || cents <= 0) {
    return {
      ok: false,
      status: 409,
      code: 'PLAN_USD_PRICE_NOT_CONFIGURED',
      message: `plan #${input.planId} 未设置美元价（USDC 订阅按美元计价，请先在控制台设置）`,
    }
  }
  const units = usdCentsToTokenUnits(cents, usdc.decimals)
  return {
    ok: true,
    payment: {
      rail: 'direct',
      asset: 'usdc',
      payee: payee.payTo,
      expectedUnits: units,
      amountDisplay: `$${(cents / 100).toFixed(2)} USDC`,
      verify: (txHash, chain) => verifyErc20PaymentTo(txHash, chain, usdc.address, payee.payTo, units),
    },
  }
}
