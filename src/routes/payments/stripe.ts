// ---------------------------------------------------------------------------
// Actora Gateway — Stripe checkout routes (walletless tenant plans)
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { config } from '../../config'
import { paymentsBridge } from '../../services/payments-bridge'
import { ensureWalletlessTenant, normalizeEmail } from '../../services/walletless-identity'
import { stripeConfigured, createCheckoutSession } from '../../services/stripe'
import { getPool } from '../../lib/db'
import { log } from '../../services/chain-data-reader'
import { STRIPE_MIN_CENTS } from './errors'

const router = Router()

// GET /api/v1/payments/stripe/plans — 公开的在售平台套餐（无钱包购卡页使用）
router.get('/stripe/plans', async (_req: Request, res: Response) => {
  try {
    const { rows } = await getPool().query(
      `SELECT id, name, slug, price_monthly, currency, quota_daily, quota_monthly,
              max_agents, byok_enabled, rate_limit_rpm, max_concurrent, platform_models
         FROM plans WHERE is_active = true ORDER BY price_monthly ASC`
    )
    res.json({ plans: rows })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

// POST /api/v1/payments/stripe/tenant-plan
// 无钱包用户用「邮箱 + 银行卡」购买平台套餐：
//   1) 按邮箱创建/复用 stripe: 身份租户
//   2) 创建 Stripe Checkout（metadata 带 email，webhook 用它发一次性领取码）
//   3) 成功页 /claim?session_id=... 展示 API Key（只展示一次）
// body: { email, tenantPlanId }
router.post('/stripe/tenant-plan', async (req: Request, res: Response, next) => {
  try {
    const email = normalizeEmail(req.body?.email)
    if (!email) {
      res.status(400).json({ error: 'valid email is required' })
      return
    }
    const tenantPlanId = String(req.body?.tenantPlanId ?? '').trim()
    if (!tenantPlanId) {
      res.status(400).json({ error: 'tenantPlanId is required' })
      return
    }
    if (!stripeConfigured()) {
      res.status(503).json({ error: 'Stripe is not configured (STRIPE_SECRET_KEY missing)' })
      return
    }

    const plan = await paymentsBridge.resolveTenantPlanFiatCents(tenantPlanId)
    if (!plan) {
      res.status(404).json({ error: 'plan not found or inactive' })
      return
    }
    if (plan.cents < STRIPE_MIN_CENTS) {
      res.status(422).json({ error: `plan price (${plan.cents}¢) is below Stripe minimum (${STRIPE_MIN_CENTS}¢)` })
      return
    }

    const { address } = await ensureWalletlessTenant(email)
    const session = await createCheckoutSession({
      amountCents: plan.cents,
      currency: 'usd',
      period: 'month',
      subscriber: address,
      purpose: 'tenant-plan',
      tenantPlanId,
      email,
      productName: `Actora plan: ${plan.slug}`,
      successUrl: `${config.oauthIssuer}/claim?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${config.oauthIssuer}/plans?canceled=1`,
    })

    log.info(`walletless tenant-plan checkout: email=${email} plan=${tenantPlanId} session=${session.sessionId}`)
    res.json({ sessionId: session.sessionId, url: session.url })
  } catch (err) {
    next(err)
  }
})

export default router
