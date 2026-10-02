// ---------------------------------------------------------------------------
// Actora Gateway — Fiat Subscriptions (A1, SaaS-style card billing)
// ---------------------------------------------------------------------------
// Thin transport layer over the generic @0xinfrax/payments engine:
//   - checkout  → paymentsService.createPayment({ method: 'fiat', ... })
//   - webhook   → paymentsService.handleWebhook (signature verified in-engine;
//                 business events handled by the Actora payments bridge)
// The on-chain SubscriptionManager stays the primary rail; fiat never touches
// it. Feature is inert without STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET (503).
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { config } from '../config'
import { log } from '../services/chain-data-reader'
import { paymentsService } from '../services/payments'
import { listCreatorEarnings } from '../services/payout'
import { PAYMENT_CHAINS, normalizeChainIn, x402ChainKey } from '../services/chain-config'
import { isPaymentError } from '@0xinfrax/payments'

const router = Router()

function fiatEnabled(): boolean {
  return Boolean(config.stripeSecretKey)
}

// POST /api/v1/fiat/checkout — create a Stripe Checkout Session
// body: { subscriber, agentId, planId?, period?, amountCents?, currency?, chain?, successUrl?, cancelUrl? }
// amountCents may be omitted when planId is provided — the engine auto-prices
// the on-chain plan (planWei / 1e18 × FIAT_TOKEN_USD_PRICE × 100).
router.post('/checkout', async (req: Request, res: Response, next) => {
  try {
    if (!fiatEnabled()) {
      res.status(503).json({ error: 'Fiat checkout is not configured (STRIPE_SECRET_KEY missing)' })
      return
    }
    const { subscriber, agentId, planId, period = 'month', amountCents, currency = 'usd', chain, successUrl, cancelUrl } = req.body || {}
    if (!subscriber || !agentId || (!amountCents && !planId)) {
      res.status(400).json({ error: 'subscriber, agentId and amountCents (or planId for auto-pricing) are required' })
      return
    }
    // 链归一化（#12）：非法/未开通链显式 400，不静默降级成 内部测试链（否则会拿
    // 错链的 SubscriptionManager 去自动定价）。
    const chainSlot = normalizeChainIn(chain, PAYMENT_CHAINS, x402ChainKey())
    if (!chainSlot) {
      res.status(400).json({ error: `Unsupported chain "${String(chain)}" (use ${PAYMENT_CHAINS.join(' | ')})` })
      return
    }
    const result = await paymentsService.createPayment({
      method: 'fiat',
      subscriber,
      period,
      currency,
      chain: chainSlot,
      amountCents: amountCents ? Number(amountCents) : undefined,
      pricing: planId ? { planId: Number(planId) } : undefined,
      // Business encoding lives here (Actora side); the module only echoes it.
      // chain 一并写入 metadata —— 回传到 checkout.session.completed 后落
      // fiat_subscriptions.chain，供后续「按链出金」的收益结算使用。
      metadata: { agentId: Number(agentId), planId: planId ? Number(planId) : undefined, resourceLabel: `agent #${agentId}`, chain: chainSlot },
      clientReference: `${subscriber}|${Number(agentId)}|${planId ? Number(planId) : ''}`,
      successUrl,
      cancelUrl,
    })
    if (result.method !== 'fiat') {
      throw new Error('Fiat checkout returned an unexpected payment result')
    }
    res.json({ url: result.sessionUrl, sessionId: result.sessionId })
  } catch (err) {
    // Machine-readable PaymentError codes — no string matching.
    if (isPaymentError(err)) {
      switch (err.code) {
        case 'PROVIDER_ERROR':
          res.status(502).json({ error: 'Failed to create Stripe checkout session' })
          return
        case 'NOT_CONFIGURED':
          res.status(503).json({ error: err.message })
          return
        case 'AUTO_PRICE_FAILED':
        case 'AMOUNT_TOO_SMALL':
        case 'INVALID_INPUT':
          res.status(400).json({ error: err.message })
          return
      }
    }
    log.error(`checkout() failed: ${(err as Error).message}`)
    next(err)
  }
})

// POST /api/v1/fiat/webhook — Stripe event webhook (signature verified in-engine)
// Normalized events are forwarded to the Actora payments bridge, which owns
// the fiat_subscriptions / fiat_payouts business state.
router.post('/webhook', async (req: Request, res: Response, next) => {
  try {
    if (!config.stripeWebhookSecret) {
      res.status(503).json({ error: 'Fiat webhook is not configured (STRIPE_WEBHOOK_SECRET missing)' })
      return
    }
    const signature = req.headers['stripe-signature']
    const rawBody: Buffer | undefined = (req as any).rawBody
    if (!signature || !rawBody) {
      log.warn('webhook() invalid Stripe signature')
      res.status(400).json({ error: 'Invalid signature' })
      return
    }
    await paymentsService.handleWebhook(rawBody.toString(), String(signature))
    res.json({ received: true })
  } catch (err) {
    if (isPaymentError(err) && err.code === 'INVALID_SIGNATURE') {
      res.status(400).json({ error: 'Invalid signature' })
      return
    }
    log.error(`webhook() failed: ${(err as Error).message}`)
    next(err)
  }
})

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
    const subscriber = String(req.query.subscriber ?? '')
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

// GET /api/v1/fiat/earnings?creator= — 发布者法币收益（未结按链聚合 + 已结批次）
// 法币订阅的收益由平台代收、网关热钱包按 agent 所在链代付；此接口供发布者查看
// 自己的待结/已结明细（creator = 链上创作者地址）。
router.get('/earnings', async (req: Request, res: Response, next) => {
  try {
    const creator = String(req.query.creator ?? '')
    if (!isEvmAddress(creator)) {
      res.status(400).json({ error: 'creator (0x wallet address) is required' })
      return
    }
    const earnings = await listCreatorEarnings(creator)
    log.info(`fiat/earnings(creator=${creator}) → pending=${earnings.totals.pendingCount}, settled=${earnings.totals.settledCount}`)
    res.json(earnings)
  } catch (err) {
    log.error(`fiat/earnings failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
