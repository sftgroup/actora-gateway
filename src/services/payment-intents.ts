// ---------------------------------------------------------------------------
// Actora Gateway — Payment intent orchestration (P3-6)
// ---------------------------------------------------------------------------
// `POST /api/v1/payments` 的业务分支（purpose 分发：tenant-plan / token-pack /
// agent-subscription；method 分发：chain / x402 / a2a；fiat 与 mpp 已于
// payments 0.3.0 退役，调用返回 410）从路由层
// 下沉到服务层，路由只负责参数解析与 HTTP 响应映射。业务编排涉及：
//   - paymentsService   （chain 通用引擎调用）
//   - paymentsBridge    （x402 订阅注册、平台套餐绑定）
//   - buyTokenPack      （token 包激活）
//   - a2aPeriodService  （a2a intent）
// ---------------------------------------------------------------------------

import type { ChainKey, PaymentPeriod } from '@keelcodes/payments'
import { paymentsService } from './payments'
import { paymentsBridge } from './payments-bridge'
import { a2aPeriodService } from './payments-a2a-period'
import { buyTokenPack } from './token-packs'
import { verifyAndCredit, x402Available } from './x402'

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
  packId?: string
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
  | {
      kind: 'token-pack'
      method: 'chain' | 'x402'
      purpose: 'token-pack'
      paymentId: string
      packId: string
      tokens: number
      expiresAt: string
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
    packId,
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
      // payments 0.3.0 移除 Stripe rail。
      throw new PaymentIntentError(410, 'tenant-plan: fiat (Stripe) rail was retired; use chain or x402')
    }
    if (method !== 'chain' && method !== 'x402') {
      throw new PaymentIntentError(400, 'tenant-plan: unsupported method (use chain | x402)')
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

  // ── Token pack purchases（ACTORA_CHARGING_PLAN §7.1）──────────────────────
  if (purpose === 'token-pack') {
    if (!subscriber || !packId) {
      throw new PaymentIntentError(400, 'token-pack: subscriber and packId are required')
    }
    if (method !== 'chain' && method !== 'x402') {
      throw new PaymentIntentError(400, 'token-pack: unsupported method (use chain | x402)')
    }
    if (!txHash) {
      throw new PaymentIntentError(400, 'token-pack: txHash is required (chain | x402)')
    }
    const pack = await buyTokenPack({
      subscriber,
      packId,
      txHash: String(txHash),
      chain,
      verify: verifyAndCredit,
    })
    if (!pack) {
      throw new PaymentIntentError(422, 'Transaction is not a valid payment covering this token pack price')
    }
    return {
      kind: 'token-pack',
      method: method as 'chain' | 'x402',
      purpose: 'token-pack',
      paymentId: String(txHash),
      packId,
      tokens: pack.tokens,
      expiresAt: pack.expiresAt,
    }
  }

  switch (method) {
    case 'fiat': {
      // payments 0.3.0 移除 Stripe rail。
      throw new PaymentIntentError(410, 'fiat (Stripe) rail was retired; use chain or x402')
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
        metadata: { agentId, planId },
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
      const registered = await paymentsBridge.subscribeX402({
        subscriber,
        agentId,
        planId,
        period: period ?? 'month',
        txHash: String(txHash),
        chain,
        verify: verifyAndCredit,
      })
      if (!registered) {
        throw new PaymentIntentError(422, 'Transaction is not a valid x402 payment to the platform wallet')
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
