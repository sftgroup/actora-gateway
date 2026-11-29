// ---------------------------------------------------------------------------
// Actora Gateway — Provider webhook + on-chain verify routes
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { paymentsService } from '../../services/payments'
import { parseStripeEvent, stripeWebhookConfigured, verifyWebhookSignature } from '../../services/stripe'
import { fiatWebhookPort } from '../../shared/contracts'
import { log } from '../../services/chain-data-reader'
import { resolveChain, sendPaymentError } from './errors'

const router = Router()

// POST /api/v1/payments/webhook — Stripe 事件（法币订阅）
// 验签用原始字节（express.json 的 verify 钩子已挂到 req.rawBody）；
// 无 webhook secret 时直接 503，避免伪造事件落账。
router.post('/webhook', async (req: Request, res: Response, next) => {
  try {
    if (!stripeWebhookConfigured()) {
      res.status(503).json({ error: 'Fiat webhook is not configured (STRIPE_WEBHOOK_SECRET missing)' })
      return
    }
    const signature = req.headers['stripe-signature']
    const rawBody: Buffer | undefined = (req as any).rawBody
    if (!signature || !rawBody) {
      res.status(400).json({ error: 'Invalid signature' })
      return
    }
    if (!verifyWebhookSignature(rawBody.toString('utf8'), String(signature))) {
      res.status(400).json({ error: 'Invalid signature' })
      return
    }
    const event = parseStripeEvent(rawBody.toString('utf8'))
    await fiatWebhookPort().handleStripeEvent(event)
    res.json({ received: true })
  } catch (err) {
    // 验签通过后的业务异常一律 500（让 Stripe 重投），JSON 解析失败按 400。
    if (err instanceof SyntaxError) {
      res.status(400).json({ error: 'Invalid payload' })
      return
    }
    log.error(`payments webhook failed: ${(err as Error).message}`)
    next(err)
  }
})

// POST /api/v1/payments/verify — verify an on-chain payment tx and record a receipt
// body: { txHash, chain? }
// 资金直达收款方，平台不记余额；回执只作重放/幂等锚点（tx_hash 唯一）。
router.post('/verify', async (req: Request, res: Response, next) => {
  try {
    const txHash = String(req.body?.txHash ?? '')
    if (!txHash) {
      res.status(400).json({ error: 'txHash is required' })
      return
    }
    const chain = resolveChain(req.body?.chain)
    const verified = (await paymentsService.x402?.verifyAndCredit(txHash, chain)) ?? null
    if (!verified) {
      res.status(422).json({ error: 'Transaction is not a valid payment to the platform wallet' })
      return
    }
    res.json({
      verified: true,
      creditedWei: verified.creditedWei,
      payer: verified.payer,
      chain: verified.chain,
    })
  } catch (err) {
    if (sendPaymentError(res, err)) return
    log.error(`payments verify failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
