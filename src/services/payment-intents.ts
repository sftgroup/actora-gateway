// ---------------------------------------------------------------------------
// Actora Gateway — Payment intent orchestration (P3-6)
// ---------------------------------------------------------------------------
// `POST /api/v1/payments` 的业务分支（purpose 分发：tenant-plan /
// agent-subscription；method 分发：chain / x402 / a2a / fiat；mpp 已于
// payments 0.3.0 退役，调用返回 410）。fiat 仅服务平台自营套餐（tenant-plan）；
// Agent 订阅的法币走开发者自备收款链接，平台不代收（见 agentFiatUnsupported）。
// 业务分支从路由层下沉到服务层，路由只负责参数解析与 HTTP 响应映射。业务编排涉及：
//   - paymentsService   （chain 通用引擎调用）
//   - paymentsBridge    （x402 订阅注册、平台套餐绑定）
//   - a2aPeriodService  （a2a intent）
// ---------------------------------------------------------------------------

import type { ChainKey, PaymentPeriod } from '@keelcodes/payments'
import { paymentsService } from './payments'
import { paymentsBridge } from './payments-bridge'
import { a2aPeriodService } from './payments-a2a-period'
import { verifyAndCredit, x402Available } from './x402'
import { prepareSubscriptionPayment } from './x402-subscription'
import type { ChainKey as GatewayChainKey } from './chain-config'
import { createCheckoutSession, stripeConfigured } from './stripe'
import { config } from '../config'

/** 业务校验 / 状态码错误：路由层按 status 直接返回，不再走通用 500。 */
export class PaymentIntentError extends Error {
  constructor(public status: number, message: string) {
    super(message)
    this.name = 'PaymentIntentError'
  }
}

export interface CreatePaymentIntentParams {
  method: string
  subscriber: string
  purpose: string
  agentId?: number
  planId?: number
  tenantPlanId?: string
  period?: PaymentPeriod
  currency?: string
  chain: ChainKey
  amountCents?: number
  /** body.valueWei（chain / mpp / a2a 顶层金额） */
  valueWei?: unknown
  /** body.amountWei（a2a 金额的顶层别名） */
  amountWei?: unknown
  /** body.salt ?? metadata.salt（mpp 渠道盐值） */
  salt?: unknown
  /** body.txHash ?? metadata.txHash */
  txHash?: unknown
  payee?: string
  asset?: string
  /** 可选：把本次支付归到某个 job（复杂项目/里程碑预留）。 */
  jobId?: string
  /** 可选：job 内的 milestone 序号，缺省 0。 */
  milestoneId?: number
  metadata?: Record<string, unknown>
  successUrl?: string
  cancelUrl?: string
}

export type CreatePaymentIntentResult =
  | { kind: 'fiat'; purpose: string; paymentId: string; sessionUrl: string; sessionId?: string }
  | { kind: 'chain'; paymentId: string }
  | {
      kind: 'x402'
      subscriptionId: number
      subscriber: string
      agentId: number
      period: string
      expiresAt: string
      creditedWei: string
    }
  | { kind: 'mpp'; channelId: string; depositWei: string; payee: string }
  | { kind: 'a2a'; paymentId: string; amountWei: string; payee?: string }
  | {
      kind: 'tenant-plan'
      method: 'chain' | 'x402'
      purpose: 'tenant-plan'
      paymentId: string
      tenantId: string
      planId: string
      planSlug: string
      quotaDaily: string
    }

/** Stripe 对 USD 的最小收款金额（分）；低于此值无法走卡。 */
const STRIPE_MIN_CENTS = 50

/**
 * Agent 订阅不支持平台代收法币。
 *
 * 法币（卡）轨的设计是「开发者自备收款链接」：上架时填 `payment_link_url`，
 * 前端只做跳转（详见 agent-listings）。平台**不持有** Agent 订阅的资金，因此
 * 也不存在「先收后转」的出金与汇率折算。
 */
function agentFiatUnsupported(): never {
  throw new PaymentIntentError(
    409,
    'fiat: agent subscriptions are paid through the publisher\'s own payment link ' +
      '(agent list → payment_link_url); the platform does not collect card payments',
  )
}

/**
 * 统一支付意图创建：按 purpose 与 method 分发到对应 rail，返回判别结果。
 * 业务校验错误以 PaymentIntentError 抛出（携带 HTTP status），路由层直返。
 */
export async function createPaymentIntent(p: CreatePaymentIntentParams): Promise<CreatePaymentIntentResult> {
  const {
    method,
    subscriber,
    purpose,
    agentId,
    planId,
    tenantPlanId,
    period,
    currency,
    chain,
    amountCents,
    valueWei,
    amountWei,
    salt,
    txHash,
    payee,
    asset,
    jobId,
    milestoneId,
    metadata,
    successUrl,
    cancelUrl,
  } = p

  // ── R19.3 / D11: tenant-plan purchases（平台订阅套餐）──────────────────────
  if (purpose === 'tenant-plan') {
    if (!subscriber || !tenantPlanId) {
      throw new PaymentIntentError(400, 'tenant-plan: subscriber and tenantPlanId are required')
    }
    if (method === 'fiat') {
      // 2026-11-01：B 端套餐的法币轨随网关自建 Stripe 一起接回（此前 410）。
      if (!stripeConfigured()) {
        throw new PaymentIntentError(503, 'tenant-plan: fiat (Stripe) is not configured (STRIPE_SECRET_KEY missing)')
      }
      const plan = await paymentsBridge.resolveTenantPlanFiatCents(tenantPlanId)
      if (!plan) {
        throw new PaymentIntentError(404, `tenant-plan: plan ${tenantPlanId} not found or inactive`)
      }
      if (plan.cents < STRIPE_MIN_CENTS) {
        throw new PaymentIntentError(422, `tenant-plan: plan price (${plan.cents}¢) is below Stripe minimum (${STRIPE_MIN_CENTS}¢)`)
      }
      const session = await createCheckoutSession({
        amountCents: plan.cents,
        currency: currency ?? 'usd',
        // 平台套餐按月售卖；`plans.price_monthly` 是唯一计价口径。
        period: 'month',
        subscriber,
        purpose: 'tenant-plan',
        tenantPlanId,
        productName: `Actora plan: ${plan.slug}`,
        successUrl,
        cancelUrl,
      })
      return { kind: 'fiat', purpose: 'tenant-plan', paymentId: session.sessionId, sessionUrl: session.url, sessionId: session.sessionId }
    }
    if (method !== 'chain' && method !== 'x402') {
      throw new PaymentIntentError(400, 'tenant-plan: unsupported method (use chain | x402 | fiat)')
    }
    if (!txHash) {
      throw new PaymentIntentError(400, 'tenant-plan: txHash is required (chain | x402)')
    }
    // T9-4 定价守卫：未显式配置 FIAT_TOKEN_USD_PRICE 时，套餐的 USD 价无法换算成
    // 链上金额（缺省会 1:1 → $29 收成 29 个原生币）。此时直接拒绝链上轨，
    // 让 B 端走银行卡 / 线下开通。
    if (!config.fiatTokenUsdPriceConfigured) {
      throw new PaymentIntentError(503, 'tenant-plan: on-chain pricing is disabled (FIAT_TOKEN_USD_PRICE not configured); use fiat (card) or plan request')
    }
    const bound = await paymentsBridge.buyTenantPlan({
      subscriber,
      planId: tenantPlanId,
      txHash: String(txHash),
      chain,
      verify: verifyAndCredit,
    })
    if (!bound) {
      throw new PaymentIntentError(422, 'Transaction is not a valid payment covering this plan price')
    }
    return {
      kind: 'tenant-plan',
      method: method as 'chain' | 'x402',
      purpose: 'tenant-plan',
      paymentId: String(txHash),
      tenantId: bound.tenantId,
      planId: tenantPlanId,
      planSlug: bound.planSlug,
      quotaDaily: bound.quotaDaily,
    }
  }

  switch (method) {
    case 'fiat': {
      // 法币轨只服务平台自营套餐（tenant-plan，见上）；Agent 订阅一律走开发者
      // 自备的收款链接，平台不代收、不出金。
      return agentFiatUnsupported()
    }
    case 'chain': {
      if (!subscriber || planId === undefined) {
        throw new PaymentIntentError(400, 'chain: subscriber and planId are required')
      }
      const result = await paymentsService.createPayment({
        method: 'chain',
        subscriber,
        chain,
        valueWei: valueWei !== undefined ? String(valueWei) : undefined,
        pricing: { planId },
        metadata: {
          agentId,
          planId,
          ...(jobId ? { jobId } : {}),
          ...(milestoneId !== undefined ? { milestoneId } : {}),
        },
      })
      if (result.method !== 'chain') throw new Error('Unexpected chain payment result')
      return { kind: 'chain', paymentId: result.paymentId }
    }
    case 'x402': {
      if (!x402Available()) {
        throw new PaymentIntentError(503, 'x402 is not configured (X402_ENABLED / X402_PAY_TO missing)')
      }
      if (!subscriber || !agentId || planId === undefined || !txHash) {
        throw new PaymentIntentError(400, 'x402: subscriber, agentId, planId and txHash are required')
      }
      // 收款通道与结算资产：
      //   rail=escrow → 付进 x402 托管金库；asset=USDC → ERC-20 直付。
      //   默认 direct + 原生币：钱直达开发者的 payout_address。
      const isNativeAsset = !asset || /^0x0{40}$/i.test(asset)
      const prepared = await prepareSubscriptionPayment({
        agentId,
        planId,
        chain: chain as GatewayChainKey,
        token: isNativeAsset ? undefined : String(asset),
        rail: metadata?.rail !== undefined ? String(metadata.rail) : undefined,
      })
      if (!prepared.ok) {
        throw new PaymentIntentError(prepared.status, `${prepared.code}: ${prepared.message}`)
      }
      const payment = prepared.payment
      const registered = await paymentsBridge.subscribeX402({
        subscriber,
        agentId,
        planId,
        period: period ?? 'month',
        txHash: String(txHash),
        chain,
        jobId,
        milestoneId,
        expectedUnits: payment.expectedUnits,
        // 校验绑定收款方（payout / escrow）与金额下限；chain 已解析。
        verify: (tx, ch) => payment.verify(tx, ch as unknown as Parameters<typeof payment.verify>[1]),
      })
      if (!registered) {
        throw new PaymentIntentError(422, 'Transaction is not a valid x402 payment for this subscription')
      }
      return {
        kind: 'x402',
        subscriptionId: registered.subscriptionId,
        subscriber: subscriber.toLowerCase(),
        agentId,
        period: period ?? 'month',
        expiresAt: registered.expiresAt,
        creditedWei: registered.creditedWei,
      }
    }
    case 'mpp': {
      // payments 0.3.0 移除 MPP rail。
      throw new PaymentIntentError(410, 'mpp rail was retired; use chain or x402')
    }
    case 'a2a': {
      const a2aAmount = valueWei ?? metadata?.valueWei ?? amountWei
      if (!subscriber || !a2aAmount) {
        throw new PaymentIntentError(400, 'a2a: subscriber and valueWei are required')
      }
      const result = await a2aPeriodService.createA2AIntent({
        payer: subscriber,
        amountWei: String(a2aAmount),
        payee,
        asset,
        chain,
        metadata,
      })
      return { kind: 'a2a', paymentId: result.paymentId, amountWei: result.amountWei, payee: result.payee }
    }
    default:
      throw new PaymentIntentError(400, `Unsupported payment method "${method}" (use chain | x402 | a2a)`)
  }
}
