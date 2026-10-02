// ---------------------------------------------------------------------------
// Actora Gateway — Payment intent orchestration (P3-6)
// ---------------------------------------------------------------------------
// `POST /api/v1/payments` 的业务分支（purpose 分发：tenant-plan / token-pack /
// agent-subscription；method 分发：fiat / chain / x402 / mpp / a2a）从路由层
// 下沉到服务层，路由只负责参数解析与 HTTP 响应映射。业务编排涉及：
//   - paymentsService   （fiat / chain / mpp 通用引擎调用）
//   - paymentsBridge    （x402 订阅注册、平台套餐绑定）
//   - buyTokenPack      （token 包激活）
//   - a2aPeriodService  （a2a intent）
// ---------------------------------------------------------------------------

import type { ChainKey, PaymentPeriod } from '@0xinfrax/payments'
import { config } from '../config'
import { getPool } from '../lib/db'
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

/**
 * 中心化 Agent（负 ID）的计划只存在于 `central_plans`（无链上 plan），通用引擎的
 * fiat 自动定价（读链上 getPlan）必然失败 → 网关按 `price_wei × FIAT_TOKEN_USD_PRICE`
 * 折算成美分后显式传给引擎（换算口径与引擎 `_fiatCheckout` 的自动定价一致）。
 * @returns 美分；计划不存在 / 未启用 / 价格非正时返回 null。
 */
async function resolveCentralPlanAmountCents(agentId: number, planId: number): Promise<number | null> {
  const { rows } = await getPool().query(
    `SELECT price_wei FROM central_plans WHERE id = $1 AND agent_id = $2 AND active = true`,
    [planId, agentId]
  )
  if (!rows.length) return null
  const priceWei = BigInt(String(rows[0].price_wei))
  if (priceWei <= BigInt(0)) return null
  const nativeTokens = Number(priceWei) / 1e18
  return Math.max(1, Math.round(nativeTokens * config.fiatTokenUsdPrice * 100))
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
      const result = await paymentsService.createPayment({
        method: 'fiat',
        subscriber,
        period: period ?? 'month',
        currency: currency ?? 'usd',
        chain,
        amountCents: amountCents !== undefined ? Number(amountCents) : undefined,
        metadata: { purpose, tenantPlanId, resourceLabel: `tenant plan ${tenantPlanId}` },
        clientReference: `${subscriber}|0|${tenantPlanId}|tenant-plan`,
        successUrl,
        cancelUrl,
      })
      if (result.method !== 'fiat') throw new Error('Unexpected fiat payment result')
      return { kind: 'fiat', purpose, paymentId: result.paymentId, sessionUrl: result.sessionUrl, sessionId: result.sessionId }
    }
    if (method !== 'chain' && method !== 'x402') {
      throw new PaymentIntentError(400, 'tenant-plan: unsupported method (use fiat | chain | x402)')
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
      if (!subscriber || !agentId || (!amountCents && planId === undefined)) {
        throw new PaymentIntentError(400, 'fiat: subscriber, agentId and amountCents (or planId for auto-pricing) are required')
      }
      // 中心化 Agent（负 ID）无链上计划 → 引擎无法自动定价，网关按 central_plans 折算美分。
      let resolvedAmountCents = amountCents !== undefined ? Number(amountCents) : undefined
      if (resolvedAmountCents === undefined && planId !== undefined && agentId < 0) {
        const cents = await resolveCentralPlanAmountCents(agentId, planId)
        if (cents === null) throw new PaymentIntentError(404, `central plan #${planId} not found or inactive`)
        resolvedAmountCents = cents
      }
      const result = await paymentsService.createPayment({
        method: 'fiat',
        subscriber,
        period: period ?? 'month',
        currency: currency ?? 'usd',
        chain,
        amountCents: resolvedAmountCents,
        // 已按 central_plans 折算时不再传 planId，避免引擎重复走链上自动定价。
        pricing: planId !== undefined && resolvedAmountCents === undefined ? { planId } : undefined,
        metadata: { agentId, planId, resourceLabel: `agent #${agentId}` },
        clientReference: `${subscriber}|${agentId}|${planId ?? ''}`,
        successUrl,
        cancelUrl,
      })
      if (result.method !== 'fiat') throw new Error('Unexpected fiat payment result')
      return { kind: 'fiat', purpose, paymentId: result.paymentId, sessionUrl: result.sessionUrl, sessionId: result.sessionId }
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
      const depositWei = valueWei !== undefined ? valueWei : metadata?.valueWei
      if (!subscriber || !depositWei || !salt || !txHash) {
        throw new PaymentIntentError(400, 'mpp: subscriber, valueWei (deposit), salt and txHash are required')
      }
      const result = await paymentsService.createPayment({
        method: 'mpp',
        subscriber,
        valueWei: String(depositWei),
        salt: String(salt),
        txHash: String(txHash),
        chain,
        metadata,
      })
      if (result.method !== 'mpp') throw new Error('Unexpected mpp payment result')
      return { kind: 'mpp', channelId: result.channelId, depositWei: result.depositWei, payee: result.payee }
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
      throw new PaymentIntentError(400, `Unsupported payment method "${method}" (use fiat | chain | x402 | mpp | a2a)`)
  }
}
