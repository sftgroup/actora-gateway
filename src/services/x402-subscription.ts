// ---------------------------------------------------------------------------
// Actora Gateway — x402 订阅的收款通道装配
// ---------------------------------------------------------------------------
// 订阅走 x402 直付通道：
//   direct + native : 直付 agent 的 payout_address（默认）
//   direct + ERC-20 : 按 `settlement_assets` 注册表（roles 含 direct）直付，
//                     金额按计划美元价折算成代币最小单位
//                     （BSC / ETH 的 USDC 与 USDT；Base 只有 USDC）
//
// escrow 收款轨（平台托管金库）已下线：平台不经手资金，钱直达开发者。
//
// 本模块只做「收款方 + 金额下限 + 校验函数」的装配，落账仍由
// payments-bridge.subscribeX402 负责（付款方一致性、订阅幂等）。
// ---------------------------------------------------------------------------

import { isSettlementChain, type SettlementChain } from '../lib/stablecoins'
import { isEvmAddress } from '../lib/address'
import type { ChainKey } from './chain-config'
import { agentPayeePort, type SubscriptionQuotePort } from '../shared/contracts'
import { getPlanPriceForPay } from './x402-plan-price-rm'
import { usdCentsToTokenUnits } from '../platform/lib/money'
import { listSettlementAssets } from './settlement-assets'
import { verifyErc20PaymentTo, verifyNativePaymentTo } from './x402-direct'

export type SubscriptionRail = 'direct'
/** 结算资产：`native` 或注册表符号的小写形式（usdc / usdt）。 */
export type SubscriptionAsset = 'native' | string

export interface SubscriptionAssetOption {
  symbol: string
  address: string
  decimals: number
}

export interface SubscriptionPayment {
  rail: SubscriptionRail
  asset: SubscriptionAsset
  /** 实际收款地址（= agent payout）。 */
  payee: string
  /** ERC-20 时：计划价折算后的最少到账数量（最小单位）。 */
  expectedUnits?: bigint
  /** 人类可读金额，便于回显（如 "$5.00 USDC"）。 */
  amountDisplay?: string
  /** 美元价副本版本（源表 updated_at 的微秒时间戳），用于回显与排障。 */
  priceVersion?: string
  verify: (txHash: string, chain: ChainKey) => Promise<bigint | null>
}

export type SubscriptionPaymentResult =
  | { ok: true; payment: SubscriptionPayment }
  | { ok: false; status: number; code: string; message: string }

/** 预付款发现面：每个可收款资产的最小单位金额。 */
export interface SubscriptionAccept {
  asset: string
  token: string
  decimals: number
  amount: string
  amountDisplay: string
}

/**
 * 该链可用的订阅 ERC-20 资产（注册表 roles 含 `direct`，排除原生币）。
 * sepolia / 未注册链返回空数组。
 */
export async function listSubscriptionAssets(chain: ChainKey): Promise<SubscriptionAssetOption[]> {
  if (!isSettlementChain(chain)) return []
  const assets = await listSettlementAssets(chain as SettlementChain, 'direct')
  return assets
    .filter((asset) => asset.symbol !== 'NATIVE' && isEvmAddress(asset.address))
    .map((asset) => ({ symbol: asset.symbol, address: asset.address, decimals: asset.decimals }))
}

/**
 * 同一美元价折算成各资产最小单位，供订阅页展示可选付款方式。
 * 无美元价（未定价 / 0）→ 空数组，调用方不应给出可付款金额。
 */
export async function subscriptionAccepts(
  chain: ChainKey,
  cents: number | null,
): Promise<SubscriptionAccept[]> {
  if (cents === null || cents <= 0) return []
  const options = await listSubscriptionAssets(chain)
  return options.map((option) => ({
    asset: option.symbol.toLowerCase(),
    token: option.address,
    decimals: option.decimals,
    amount: usdCentsToTokenUnits(cents, option.decimals).toString(),
    amountDisplay: `$${(cents / 100).toFixed(2)} ${option.symbol}`,
  }))
}

/**
 * 装配订阅的收款与校验。
 * @param token 结算代币：缺省 = 原生币；否则为注册表中 `roles` 含 `direct`
 *              的符号（USDC / USDT）或代币地址。
 * @param rail  收款通道：仅支持 `direct`（escrow 已下线）。
 */
export async function prepareSubscriptionPayment(input: {
  agentId: number
  planId: number
  chain: ChainKey
  token?: string
  rail?: string
}): Promise<SubscriptionPaymentResult> {
  const rail = String(input.rail ?? 'direct').toLowerCase()
  if (rail !== 'direct') {
    return { ok: false, status: 400, code: 'INVALID_RAIL', message: 'only the direct rail is supported (escrow is retired)' }
  }

  // ── direct：付给 agent 的 payout_address（钱不进平台）─────────────────
  const payee = await agentPayeePort().payee(input.agentId, input.chain)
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

  // ── direct + ERC-20（注册表驱动：USDC / USDT，按链而定）──────────────
  const options = await listSubscriptionAssets(input.chain)
  if (options.length === 0) {
    return {
      ok: false,
      status: 409,
      code: 'TOKEN_NOT_CONFIGURED',
      message: `ERC-20 tokens are not configured on ${input.chain}`,
    }
  }
  const raw = String(input.token).trim().toLowerCase()
  const asset = options.find(
    (option) => option.symbol.toLowerCase() === raw || option.address.toLowerCase() === raw,
  )
  if (!asset) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_TOKEN',
      message: `unsupported token "${input.token}" (available on ${input.chain}: ${options
        .map((option) => option.symbol)
        .join(' | ')})`,
    }
  }

  // ERC-20 订阅只按美元价结算：没有美元价就不能猜持币数量。
  const priceChain = input.agentId < 0 ? 'central' : String(input.chain)
  const price = await getPlanPriceForPay(priceChain, input.agentId, input.planId)
  if (!price.ok) {
    if (price.reason === 'missing') {
      return {
        ok: false,
        status: 409,
        code: 'PLAN_USD_PRICE_NOT_CONFIGURED',
        message: `plan #${input.planId} 未设置美元价（稳定币订阅按美元计价，请先在控制台设置）`,
      }
    }
    return {
      ok: false,
      status: 503,
      code: 'PLAN_PRICE_UNAVAILABLE',
      message: '定价副本暂不可用，请重试',
    }
  }
  const cents = price.cents
  if (cents <= 0) {
    return {
      ok: false,
      status: 409,
      code: 'PLAN_USD_PRICE_NOT_CONFIGURED',
      message: `plan #${input.planId} 未设置美元价（稳定币订阅按美元计价，请先在控制台设置）`,
    }
  }
  const units = usdCentsToTokenUnits(cents, asset.decimals)
  return {
    ok: true,
    payment: {
      rail: 'direct',
      asset: asset.symbol.toLowerCase(),
      payee: payee.payTo,
      expectedUnits: units,
      amountDisplay: `$${(cents / 100).toFixed(2)} ${asset.symbol}`,
      priceVersion: price.priceVersion,
      verify: (txHash, chain) => verifyErc20PaymentTo(txHash, chain, asset.address, payee.payTo, units),
    },
  }
}

/** P3-2d：G2 → G4 端口薄绑定（契约侧 chain 为 string，仅此一处收窄为内部 ChainKey）。 */
export const subscriptionQuotePort: SubscriptionQuotePort = {
  accepts: (chain, cents) => subscriptionAccepts(chain as ChainKey, cents),
}
