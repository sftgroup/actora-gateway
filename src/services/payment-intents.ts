// ---------------------------------------------------------------------------
// Actora Gateway — Payment intent orchestration (P3-6)
// ---------------------------------------------------------------------------
// `POST /api/v1/payments` 的业务分支（purpose 分发：tenant-plan /
// agent-subscription；method 分发：chain / x402 / a2a / fiat；mpp 已于
// payments 0.3.0 退役，调用返回 410；fiat 自 2026-11-01 起由网关自建接回，
// 见 services/stripe.ts）从路由层
// 下沉到服务层，路由只负责参数解析与 HTTP 响应映射。业务编排涉及：
//   - paymentsService   （chain 通用引擎调用）
//   - paymentsBridge    （x402 订阅注册、平台套餐绑定）
//   - a2aPeriodService  （a2a intent）
// ---------------------------------------------------------------------------

import type { ChainKey, PaymentPeriod } from '@keelcodes/payments'
import { paymentsService } from './payments'
import { paymentsBridge } from './payments-bridge'
import { a2aPeriodService } from './payments-a2a-period'
import { verifyAndCredit, x402Available } from './x402'
import type { ChainKey as GatewayChainKey } from './chain-config'
import { chainDataReader } from './chain-data-reader'
import { prepareSubscriptionPayment } from './x402-subscription'
import { createCheckoutSession, stripeConfigured, weiToCents } from './stripe'
import { getPlanUsdCents } from './plan-usd-prices'
import { nativeUsdPrice } from './payout'
import { config } from '../config'
import { getPool } from '../lib/db'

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
 * 法币定价（服务端唯一口径）。**不使用客户端传来的金额**。
 *
 * 定价基准自 2026-11-01 起是**美元**：
 *   1. 计划有 `plan_usd_prices` 记录 → 直接收该美元价（价格稳定，不随行情漂移）；
 *   2. 没有 → 回退旧口径（wei × 汇率）：中心化用 `FIAT_TOKEN_USD_PRICE`，
 *      链上用该链原生币美元价 `PAYOUT_USD_PRICE_<CHAIN>`。
 * @returns null = 计划不存在；0 = 免费计划；缺汇率且无美元价 → 503（宁可不收，不猜汇率）
 */
export async function resolveFiatAmountCents(agentId: number, planId: number, chain: ChainKey): Promise<number | null> {
  const usdCents = await getPlanUsdCents(String(chain), agentId, planId)

  if (agentId < 0) {
    const { rows } = await getPool().query(
      `SELECT price_wei FROM central_plans WHERE id = $1 AND agent_id = $2 AND active = true`,
      [planId, agentId]
    )
    if (!rows.length) return null
    if (usdCents !== null) return usdCents
    const cents = weiToCents(BigInt(String(rows[0].price_wei)), config.fiatTokenUsdPrice)
    // 计划存在但汇率没配：是「服务不可用」，不能退化成 404（会误导成计划不存在）。
    if (cents === null) {
      throw new PaymentIntentError(503, 'fiat: FIAT_TOKEN_USD_PRICE is not configured for central (off-chain) plans')
    }
    return cents
  }

  let priceWei: bigint
  try {
    const plan = await chainDataReader.getPlan(chain as GatewayChainKey, planId)
    priceWei = plan.price
  } catch {
    return null
  }
  if (usdCents !== null) return usdCents
  const cents = weiToCents(priceWei, nativeUsdPrice(String(chain)))
  if (cents === null) {
    throw new PaymentIntentError(
      503,
      `fiat: USD price for chain "${String(chain)}" is not configured (set PAYOUT_USD_PRICE_${String(chain).toUpperCase()})`
    )
  }
  return cents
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
      // 2026-11-01：Stripe 法币订阅重新接回（网关自建，见 services/stripe.ts）。
      if (!stripeConfigured()) {
        throw new PaymentIntentError(503, 'fiat (Stripe) is not configured (STRIPE_SECRET_KEY missing)')
      }
      if (!subscriber || !agentId || planId === undefined) {
        throw new PaymentIntentError(400, 'fiat: subscriber, agentId and planId are required')
      }
      // 定价只认服务端：客户端即使传 amountCents 也一律忽略（防篡改）。
      const cents = await resolveFiatAmountCents(agentId, planId, chain)
      if (cents === null) {
        throw new PaymentIntentError(404, `fiat: plan #${planId} not found for agent ${agentId}`)
      }
      if (cents <= 0) {
        throw new PaymentIntentError(409, 'fiat: plan is free — no card payment needed')
      }
      if (cents < STRIPE_MIN_CENTS) {
        throw new PaymentIntentError(422, `fiat: plan price (${cents}¢) is below Stripe minimum (${STRIPE_MIN_CENTS}¢)`)
      }
      const session = await createCheckoutSession({
        amountCents: cents,
        currency: currency ?? 'usd',
        period: period ?? 'month',
        subscriber,
        agentId,
        planId,
        chain: String(chain),
        successUrl,
        cancelUrl,
      })
      return { kind: 'fiat', purpose, paymentId: session.sessionId, sessionUrl: session.url, sessionId: session.sessionId }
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
