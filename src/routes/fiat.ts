// ---------------------------------------------------------------------------
// Actora Gateway — Fiat Subscriptions（只读历史 + 发布者收款回调）
// ---------------------------------------------------------------------------
// 平台已经不再代收 Agent 订阅的法币：法币走发布者自备的收款链接
// （`agent_listings.payment_link_url`），平台不持有资金、不出金。
//
// 为了让「站外付款 → 平台内可访问」闭环，发布者把自己的支付事件回传到
// `POST /publisher-webhook/:chain/:agentId`：平台只验签并落 `fiat_subscriptions`
// （provider='publisher'），不碰钱、不结汇、不抽成。
//
// 保留的只读接口：GET /subscriptions、GET /status（历史 Stripe / x402 /
// publisher 记账）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { PERIOD_SECONDS } from '../lib/constants'
import { chainDataReader, log } from '../services/chain-data-reader'
import { verifyWebhookSignature } from '../services/stripe'
import { parseListingAgentId, parseListingChain } from '../lib/listing-id'
import { claimCodesPort } from '../shared/contracts'
import { ensureWalletlessTenant, findTenantIdByAddress, normalizeEmail } from '../services/walletless-identity'

const router = Router()

/** 回调时间戳容忍窗口（秒），与 Stripe 官方 SDK 默认一致。 */
const WEBHOOK_TOLERANCE_SEC = 300

// GET /api/v1/fiat/subscriptions?subscriber= — 钱包的全部链下订阅（fiat/x402）
// 中心化 Agent（负 ID）的订阅记录在此表，供用户订阅列表无感展示与续订。
router.get('/subscriptions', async (req: Request, res: Response, next) => {
  try {
    const subscriber = String(req.query.subscriber ?? '').toLowerCase()
    if (!isEvmAddress(subscriber)) {
      res.status(400).json({ error: 'subscriber (0x wallet address) is required' })
      return
    }
    const { rows } = await getPool().query(
      `SELECT id, agent_id, plan_id, provider, provider_sub_id, status, currency,
              amount_cents, period, starts_at, expires_at, created_at, updated_at
       FROM fiat_subscriptions
       WHERE subscriber = $1
       ORDER BY created_at DESC`,
      [subscriber]
    )
    log.info(`fiat/subscriptions(subscriber=${subscriber}) → ${rows.length} records`)
    res.json({ subscriptions: rows })
  } catch (err) {
    log.error(`fiat/subscriptions failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/fiat/status?subscriber=&agentId= — active fiat subscription check
router.get('/status', async (req: Request, res: Response, next) => {
  try {
    // fiat_subscriptions.subscriber 一律按小写落库（见本文件写入路径），
    // 此处必须同样归一化，否则校验和地址会恒查不到（与 /subscriptions 口径一致）。
    const subscriber = String(req.query.subscriber ?? '').trim().toLowerCase()
    const agentId = Number(req.query.agentId)
    if (!subscriber || !agentId) {
      res.status(400).json({ error: 'subscriber and agentId are required' })
      return
    }
    const { rows } = await getPool().query(
      `SELECT * FROM fiat_subscriptions
       WHERE subscriber = $1 AND agent_id = $2 AND status = 'active'
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC LIMIT 1`,
      [subscriber, agentId]
    )
    const active = rows.length > 0
    log.info(`fiat/status(subscriber=${subscriber}, agentId=${agentId}) → active=${active}`)
    res.json({ subscriber, agentId, active, subscription: active ? rows[0] : null })
  } catch (err) {
    log.error(`fiat/status failed: ${(err as Error).message}`)
    next(err)
  }
})

// ── 发布者支付事件 → 订阅开通 / 取消 ───────────────────────────────────────

type PublisherEvent =
  | {
      kind: 'activate'
      subscriber: string
      /** 无钱包订阅者的邮箱；有值时 subscriber 由平台派生。 */
      subscriberEmail: string | null
      planId: number
      period: string
      providerSubId: string
      eventId: string
      amountCents: number | null
    }
  | { kind: 'cancel'; providerSubId: string; eventId: string }
  | { kind: 'ignore'; reason: string }

/** Stripe 字段既可能是 id 字符串，也可能是 expand 后的对象。 */
function stripeId(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof (value as any).id === 'string') return (value as any).id
  return ''
}

/**
 * 兼容两种载荷：
 *   1) Stripe 事件（`type` + `data.object`）：从 metadata 取 subscriber / plan_id；
 *   2) 通用 JSON：{ eventId, event, subscriber, planId, period?, providerSubId? }。
 * 事件 id 用于幂等（Stripe 重投不会重复续期）。
 */
function normalizePublisherEvent(body: any): PublisherEvent {
  if (typeof body?.type === 'string' && body.data?.object) {
    const eventId = String(body.id ?? '')
    const obj = body.data.object as Record<string, any>
    if (!eventId) return { kind: 'ignore', reason: 'missing event id' }

    if (body.type === 'customer.subscription.deleted') {
      const providerSubId = String(obj.id ?? '')
      if (!providerSubId) return { kind: 'ignore', reason: 'missing subscription id' }
      return { kind: 'cancel', providerSubId, eventId }
    }
    if (
      body.type !== 'checkout.session.completed' &&
      body.type !== 'checkout.session.async_payment_succeeded' &&
      body.type !== 'invoice.paid'
    ) {
      return { kind: 'ignore', reason: `unsupported event type: ${body.type}` }
    }
    const meta = (obj.metadata ?? obj.subscription_details?.metadata ?? {}) as Record<string, any>
    const amount = Number(meta.amount_cents)
    return {
      kind: 'activate',
      subscriber: String(meta.subscriber ?? '').trim().toLowerCase(),
      subscriberEmail: normalizeEmail(meta.subscriber_email ?? meta.email),
      planId: Number(meta.plan_id ?? meta.planId),
      period: String(meta.period ?? 'month').trim().toLowerCase(),
      providerSubId:
        stripeId(obj.subscription) ||
        stripeId(obj.subscription_details?.subscription) ||
        stripeId(obj.id),
      eventId,
      amountCents: Number.isFinite(amount) ? amount : null,
    }
  }

  const eventId = String(body?.eventId ?? body?.event_id ?? '')
  if (!eventId) return { kind: 'ignore', reason: 'missing eventId' }
  const providerSubId = String(body?.providerSubId ?? body?.provider_sub_id ?? '')
  if (body?.event === 'subscription.canceled' || body?.event === 'subscription.cancelled') {
    if (!providerSubId) return { kind: 'ignore', reason: 'missing providerSubId' }
    return { kind: 'cancel', providerSubId, eventId }
  }
  const amount = Number(body?.amountCents ?? body?.amount_cents)
  return {
    kind: 'activate',
    subscriber: String(body?.subscriber ?? '').trim().toLowerCase(),
    subscriberEmail: normalizeEmail(body?.subscriberEmail ?? body?.subscriber_email ?? body?.email),
    planId: Number(body?.planId ?? body?.plan_id),
    period: String(body?.period ?? 'month').trim().toLowerCase(),
    providerSubId,
    eventId,
    amountCents: Number.isFinite(amount) ? amount : null,
  }
}

/**
 * POST /api/v1/fiat/publisher-webhook/:chain/:agentId
 *
 * 发布者用自己的支付通道（Stripe / 其它）收款后，把「已支付」事件签名回传。
 * 签名：`Stripe-Signature`（或 `X-Actora-Signature`）：`t=<unix>,v1=<hex>`，
 * 内容为 `${t}.${rawBody}` 的 HMAC-SHA256，密钥是上架记录里的
 * `paymentWebhookSecret`。
 */
router.post('/publisher-webhook/:chain/:agentId', async (req: Request, res: Response, next) => {
  try {
    const chain = parseListingChain(req.params.chain)
    const agentId = chain ? parseListingAgentId(chain, req.params.agentId) : null
    if (!chain || agentId === null) {
      res.status(400).json({ error: 'invalid chain or agentId' })
      return
    }

    const pool = getPool()
    const { rows: listingRows } = await pool.query(
      `SELECT payment_webhook_secret FROM agent_listings WHERE chain = $1 AND agent_id = $2`,
      [chain, agentId]
    )
    const secret = String(listingRows[0]?.payment_webhook_secret ?? '')
    if (!secret) {
      res.status(404).json({ error: 'payment webhook is not configured for this listing' })
      return
    }

    const signature = req.headers['stripe-signature'] ?? req.headers['x-actora-signature']
    const rawBody: Buffer | undefined = (req as any).rawBody
    if (!signature || !rawBody) {
      res.status(400).json({ error: 'missing signature' })
      return
    }
    const raw = rawBody.toString('utf8')
    if (!verifyWebhookSignature(raw, String(signature), secret, WEBHOOK_TOLERANCE_SEC)) {
      log.warn(`publisher-webhook(${chain}/${agentId}) invalid signature`)
      res.status(400).json({ error: 'invalid signature' })
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      res.status(400).json({ error: 'invalid JSON' })
      return
    }
    const event = normalizePublisherEvent(parsed)
    if (event.kind === 'ignore') {
      res.json({ received: true, ignored: event.reason })
      return
    }

    if (event.kind === 'cancel') {
      const { rowCount } = await pool.query(
        `UPDATE fiat_subscriptions SET status = 'cancelled', last_event_id = $3, updated_at = NOW()
          WHERE provider = 'publisher' AND provider_sub_id = $1 AND agent_id = $2`,
        [event.providerSubId, agentId, event.eventId]
      )
      log.info(`publisher-webhook(${chain}/${agentId}) cancel sub=${event.providerSubId} → ${rowCount ?? 0} row(s)`)
      res.json({ received: true, canceled: Boolean(rowCount) })
      return
    }

    // 无钱包订阅者：用邮箱派生稳定身份串；有 EVM 地址则保持原逻辑。
    let subscriber = event.subscriber
    if (!isEvmAddress(subscriber)) {
      if (!event.subscriberEmail) {
        res.status(400).json({ error: 'subscriber must be a 0x wallet address, or provide subscriber_email' })
        return
      }
      subscriber = (await ensureWalletlessTenant(event.subscriberEmail)).address
    }
    if (!Number.isSafeInteger(event.planId) || event.planId <= 0) {
      res.status(400).json({ error: 'planId must be a positive integer' })
      return
    }
    if (!event.providerSubId) {
      res.status(400).json({ error: 'missing provider subscription id' })
      return
    }

    // 计划必须属于该 Agent，避免伪造 planId 越权开通。
    if (chain === 'central') {
      const { rows } = await pool.query(
        `SELECT 1 FROM central_plans WHERE id = $1 AND agent_id = $2 AND active = true`,
        [event.planId, agentId]
      )
      if (!rows.length) {
        res.status(404).json({ error: 'plan not found for this agent' })
        return
      }
    } else {
      try {
        const plan = await chainDataReader.getPlan(chain, event.planId)
        if (!plan.active || Number(plan.agentId) !== agentId) {
          res.status(404).json({ error: 'plan not found for this agent' })
          return
        }
      } catch {
        res.status(404).json({ error: 'plan not found for this agent' })
        return
      }
    }

    const period = event.period in PERIOD_SECONDS ? event.period : 'month'
    const seconds = PERIOD_SECONDS[period]

    // 金额仅作记账：优先发布者回传的金额，否则取该计划的美元价（未定价则 0）。
    let amountCents = event.amountCents
    if (amountCents === null) {
      const { rows } = await pool.query(
        `SELECT price_usd_cents FROM plan_usd_prices WHERE chain = $1 AND agent_id = $2 AND plan_id = $3`,
        [chain, agentId, event.planId]
      )
      amountCents = rows[0]?.price_usd_cents == null ? 0 : Number(rows[0].price_usd_cents)
    }

    // 仅无钱包订阅者需要判断「首次开通」（用于发放领取码）；
    // 钱包路径保持原有查询次数与 INSERT 形状不变。
    let isFirstActivation = false
    if (event.subscriberEmail) {
      const { rows: priorRows } = await pool.query(
        `SELECT 1 FROM fiat_subscriptions WHERE provider_sub_id = $1 LIMIT 1`,
        [event.providerSubId]
      )
      isFirstActivation = priorRows.length === 0
    }

    const { rows: subRows } = await pool.query(
      `INSERT INTO fiat_subscriptions
         (subscriber, agent_id, plan_id, provider, provider_sub_id, status, currency,
          amount_cents, period, starts_at, expires_at, last_event_id)
       VALUES ($1, $2, $3, 'publisher', $4, 'active', 'usd', $5, $6, NOW(),
               NOW() + ($7 * INTERVAL '1 second'), $8)
       ON CONFLICT (provider_sub_id) DO UPDATE
         SET status = 'active',
             period = EXCLUDED.period,
             amount_cents = EXCLUDED.amount_cents,
             expires_at = GREATEST(COALESCE(fiat_subscriptions.expires_at, NOW()), NOW())
                          + ($7 * INTERVAL '1 second'),
             last_event_id = EXCLUDED.last_event_id,
             updated_at = NOW()
         WHERE fiat_subscriptions.last_event_id IS DISTINCT FROM EXCLUDED.last_event_id
       RETURNING id, expires_at`,
      [
        subscriber, agentId, event.planId, event.providerSubId,
        amountCents, period, seconds, event.eventId,
      ]
    )

    if (!subRows.length) {
      // 同一事件重投：不重复续期，返回既有记录。
      const { rows } = await pool.query(
        `SELECT id, expires_at FROM fiat_subscriptions WHERE provider_sub_id = $1`,
        [event.providerSubId]
      )
      res.json({
        received: true,
        duplicate: true,
        subscriptionId: rows[0]?.id ?? null,
        expiresAt: rows[0]?.expires_at ? new Date(rows[0].expires_at).toISOString() : null,
      })
      return
    }

    log.info(
      `publisher-webhook(${chain}/${agentId}) activate subscriber=${subscriber} plan=${event.planId} ` +
        `period=${period} sub=${event.providerSubId} → id=${subRows[0].id}, expires=${new Date(subRows[0].expires_at).toISOString()}`
    )

    // 无钱包订阅者首次开通：把一次性领取码回给发布者，展示在支付成功页。
    let claim: { code: string; claimUrl: string } | null = null
    if (event.subscriberEmail) {
      await pool.query(
        `UPDATE fiat_subscriptions SET subscriber_email = $2 WHERE provider_sub_id = $1`,
        [event.providerSubId, event.subscriberEmail]
      )
    }
    if (isFirstActivation && event.subscriberEmail) {
      const tenantId = await findTenantIdByAddress(subscriber)
      if (tenantId) {
        claim = await claimCodesPort().createClaim({
          tenantId,
          email: event.subscriberEmail,
          purpose: 'agent-subscription',
          agentId,
          chain,
        })
      }
    }

    res.json({
      received: true,
      subscriptionId: subRows[0].id,
      expiresAt: new Date(subRows[0].expires_at).toISOString(),
      ...(claim ? { claimCode: claim.code, claimUrl: claim.claimUrl } : {}),
    })
  } catch (err) {
    log.error(`publisher-webhook failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
