// ---------------------------------------------------------------------------
// Actora Gateway — Stripe Checkout / webhook（法币订阅轨）
// ---------------------------------------------------------------------------
// 2026-10-20 的 payments 0.3.0 移除了内置 Stripe rail，法币订阅随之下线；
// 2026-11-01 按产品要求重新接回，但**不引入第三方 SDK**：只用 Stripe REST +
// 官方 webhook 签名方案（`t=…,v1=…` 的 HMAC-SHA256），便于测试与审计。
//
// 职责边界：
//   - 本文件只做协议层（创建 Checkout Session、验签、解析事件）
//   - 业务落账（tenant-plan 绑定）在 fiat-webhook / payments-bridge
//   - 定价在 payment-intents（读 `plans.price_monthly` 的美分，绝不信任客户端金额）
// ---------------------------------------------------------------------------

import { createHmac, timingSafeEqual } from 'crypto'
import { config } from '../config'
import { log } from './chain-data-reader'

/** 法币轨是否可用：只要求 secret key；webhook secret 缺失时能收款但无法激活，故另判。 */
export function stripeConfigured(): boolean {
  return Boolean(config.stripeSecretKey)
}

/** webhook 是否可验签（缺 secret 时端点返回 503，避免伪造事件落账）。 */
export function stripeWebhookConfigured(): boolean {
  return Boolean(config.stripeWebhookSecret)
}

export interface CheckoutSessionInput {
  amountCents: number
  currency: string
  /** day | week | month | year（Stripe recurring interval 同名字段）。 */
  period: string
  subscriber: string
  /** 订阅对象：agent 套餐（默认）或平台 B 端套餐（tenant-plan）。 */
  purpose?: 'agent-subscription' | 'tenant-plan'
  agentId?: number
  planId?: number
  /** purpose='tenant-plan' 时的平台套餐 id（`plans.id`）。 */
  tenantPlanId?: string
  chain?: string
  /** 无钱包订阅者的邮箱；写入 metadata，webhook 据此生成领取码。 */
  email?: string
  /** 商品名（缺省按 purpose 生成）。 */
  productName?: string
  successUrl?: string
  cancelUrl?: string
}

export interface CheckoutSessionResult {
  sessionId: string
  url: string
}

/** 周期归一化：Stripe 只认 day / week / month / year。 */
export function normalizeInterval(period: string): { interval: string; intervalCount: number } {
  const p = String(period ?? '').toLowerCase()
  if (p === 'quarter') return { interval: 'month', intervalCount: 3 }
  if (p === 'day' || p === 'week' || p === 'month' || p === 'year') return { interval: p, intervalCount: 1 }
  return { interval: 'month', intervalCount: 1 }
}

/**
 * 创建订阅型 Checkout Session（内联 price_data，免先在 Dashboard 建价格）。
 * 所有业务标识都进 metadata：webhook 直接据此落账，不解析客户端提供的任何字段。
 */
export async function createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
  const { interval, intervalCount } = normalizeInterval(input.period)
  const purpose = input.purpose ?? 'agent-subscription'
  const body = new URLSearchParams()
  body.set('mode', 'subscription')
  body.set('client_reference_id', `${input.subscriber}|${purpose}|${input.agentId ?? ''}|${input.tenantPlanId ?? input.planId ?? ''}|${input.chain ?? ''}`)
  body.set('line_items[0][quantity]', '1')
  body.set('line_items[0][price_data][currency]', input.currency.toLowerCase())
  body.set('line_items[0][price_data][unit_amount]', String(input.amountCents))
  body.set('line_items[0][price_data][recurring][interval]', interval)
  body.set('line_items[0][price_data][recurring][interval_count]', String(intervalCount))
  body.set(
    'line_items[0][price_data][product_data][name]',
    input.productName ?? (purpose === 'tenant-plan' ? 'Actora tenant plan' : `Agent #${input.agentId} subscription`),
  )
  const metadata: Record<string, string> = {
    purpose,
    subscriber: input.subscriber,
    period: input.period,
  }
  if (purpose === 'tenant-plan') {
    metadata.tenant_plan_id = String(input.tenantPlanId ?? '')
  } else {
    metadata.agent_id = String(input.agentId ?? '')
    metadata.plan_id = String(input.planId ?? '')
    metadata.chain = String(input.chain ?? '')
  }
  if (input.email) metadata.email = input.email
  for (const [k, v] of Object.entries(metadata)) {
    body.set(`metadata[${k}]`, v)
    // 转发到 Subscription 对象：invoice.* / customer.subscription.* 事件也能读到归属。
    body.set(`subscription_data[metadata][${k}]`, v)
  }
  if (input.successUrl) body.set('success_url', input.successUrl)
  if (input.cancelUrl) body.set('cancel_url', input.cancelUrl)

  const resp = await fetch(`${config.stripeApiBase}/checkout/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.stripeSecretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  })
  const data = (await resp.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } }
  if (!resp.ok || !data.id || !data.url) {
    log.error(`stripe checkout failed (${resp.status}): ${JSON.stringify(data).slice(0, 300)}`)
    throw new Error(`Stripe checkout failed (${resp.status}): ${data.error?.message ?? 'no session url'}`)
  }
  log.info(`stripe checkout session created: ${data.id} (agent=${input.agentId}, plan=${input.planId}, cents=${input.amountCents})`)
  return { sessionId: data.id, url: data.url }
}

/**
 * 读取 Checkout Session（成功页领取 API Key 时校验 session 真实性）。
 * 不信任 URL 上的任何客户端字段，归属与支付状态全部以 Stripe 返回为准。
 */
export async function retrieveCheckoutSession(sessionId: string): Promise<Record<string, any> | null> {
  if (!config.stripeSecretKey || !sessionId) return null
  const resp = await fetch(
    `${config.stripeApiBase}/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { headers: { Authorization: `Bearer ${config.stripeSecretKey}` } }
  )
  if (!resp.ok) {
    log.warn(`stripe session retrieve failed (${resp.status}) for ${sessionId}`)
    return null
  }
  return (await resp.json().catch(() => null)) as Record<string, any> | null
}

/**
 * Stripe webhook 验签：`Stripe-Signature: t=<unix>,v1=<hex>`，签名内容为
 * `${t}.${rawBody}` 的 HMAC-SHA256。比较用定长安全比较，避免时序侧信道。
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  secret: string = config.stripeWebhookSecret,
  toleranceSeconds = 300,
): boolean {
  if (!secret || !signatureHeader) return false
  const parts: Record<string, string> = {}
  for (const pair of signatureHeader.split(',')) {
    const idx = pair.indexOf('=')
    if (idx > 0) parts[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim()
  }
  const timestamp = parts.t
  const signature = (parts.v1 ?? '').toLowerCase()
  if (!timestamp || !signature) return false
  // 重放保护：时间戳超出容忍窗口直接拒绝（与 Stripe 官方 SDK 默认一致）。
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp))
  if (!Number.isFinite(age) || age > toleranceSeconds) return false
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signature, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface StripeEvent {
  id: string
  type: string
  object: Record<string, any>
}

/** 解析事件体；非法 JSON 抛错（由路由映射成 400）。 */
export function parseStripeEvent(rawBody: string): StripeEvent {
  const parsed = JSON.parse(rawBody) as { id?: string; type?: string; data?: { object?: Record<string, any> } }
  return {
    id: String(parsed.id ?? ''),
    type: String(parsed.type ?? ''),
    object: parsed.data?.object ?? {},
  }
}

