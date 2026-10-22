// ---------------------------------------------------------------------------
// Actora Gateway — x402 v2 verification & discovery API
// ---------------------------------------------------------------------------
// 预充值余额轨道已下线：不再有 /balance，也不再有「先充值再调用」。
// 按次付费由调用方以受花费策略约束的 session key 直付收款方（见 agent-access-pay.ts）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { config } from '../config'
import {
  verifyAndCredit,
  priceWei,
  x402Available,
  paymentRequired,
  paymentRequiredChallenge,
  stablecoinEntries,
  x402Guard,
  collectorEntries,
  chainCollectorConfigured,
} from '../services/x402'
import { decodeHeader } from '@keelcodes/payments'
import type { X402PaymentRequired } from '@keelcodes/payments'
import { chainDataReader, log } from '../services/chain-data-reader'
import { paymentsBridge } from '../services/payments-bridge'
import { CHAINS, SETTLEMENT_CHAINS, normalizeChainIn, x402ChainKey, x402EscrowFor } from '../services/chain-config'
import { PERIOD_SECONDS } from '../lib/constants'

const router = Router()

// GET /api/v1/x402/info — protocol discovery (v2 accepts[] / pay-to / network)
router.get('/info', (_req: Request, res: Response) => {
  const chain = x402ChainKey()
  const collectors = collectorEntries()
  const own = collectors.find((c) => c.chain === chain)
  res.json({
    enabled: x402Available(),
    priceWei: (own ? BigInt(own.priceWei) : priceWei()).toString(),
    payTo: own?.payTo ?? config.x402PayTo,
    // OE-5: escrow 金库地址（配置时存在）。
    escrowAddress: own?.escrow ?? (x402EscrowFor(chain) || undefined),
    network: `eip155:${CHAINS[chain].chainId}`,
    chain,
    // x402 v2：本资源可选的付款方式（原生币 exact + 已配置稳定币）。
    accepts: paymentRequiredChallenge(chain, '/api/v1/x402/info').accepts,
    stablecoins: stablecoinEntries(chain),
    // P6.1：三链逐链收款配置（payTo / priceWei / maxAmountWei / escrow / 来源）。
    collectors,
  })
})

// POST /api/v1/x402/verify — verify an on-chain payment tx (stateless proof)
// body: { txHash, chain? }
// 只回执「该 tx 是否为有效付款」；不再有余额入账/查询语义。
router.post('/verify', async (req: Request, res: Response, next) => {
  try {
    const { txHash } = req.body || {}
    if (!txHash) {
      res.status(400).json({ error: 'txHash is required' })
      return
    }
    const chain = normalizeChainIn(req.body?.chain, SETTLEMENT_CHAINS, x402ChainKey())
    if (!chain) {
      res.status(400).json({ error: `Unsupported chain "${String(req.body?.chain)}" (use ${SETTLEMENT_CHAINS.join(' | ')})` })
      return
    }
    if (!chainCollectorConfigured(chain)) {
      res.status(409).json({ error: 'NOT_CONFIGURED', message: `x402 collector not configured for chain "${chain}"` })
      return
    }
    const credited = await verifyAndCredit(String(txHash), chain)
    if (credited === null) {
      res.status(422).json({ error: 'Transaction is not a valid x402 payment to the platform wallet' })
      return
    }
    const { rows } = await getPool().query('SELECT from_address FROM x402_payments WHERE tx_hash = $1', [String(txHash).toLowerCase()])
    const payer = rows[0]?.from_address ?? ''
    res.json({
      verified: true,
      txHash: String(txHash).toLowerCase(),
      payer,
      settledAmount: credited.toString(),
      chain,
      network: `eip155:${CHAINS[chain].chainId}`,
    })
  } catch (err) {
    log.error(`x402/verify failed: ${(err as Error).message}`)
    next(err)
  }
})

// Standalone helper: respond with HTTP 402 payment-required headers.
router.get('/paywall', (_req: Request, res: Response) => {
  const chain = x402ChainKey()
  const resource = '/api/v1/x402/paywall'
  paymentRequired(res, chain, resource)
  res.json(paymentRequiredChallenge(chain, resource))
})

// GET /api/v1/x402/echo — pay-per-request demo/protected endpoint.
// Behind x402Guard: v2 PAYMENT-SIGNATURE → v1 X-PAYMENT → 402 (accepts[])。
router.get('/echo', x402Guard, (_req: Request, res: Response) => {
  res.json({ ok: true, protected: 'x402 v2' })
})

// GET /api/v1/x402/quote?url=… — fetch the v2 challenge for a protected
// resource (equivalent to the client-side fetchChallenge). SSRF-guarded:
// only targets on this gateway's own origin (or loopback) are allowed.
router.get('/quote', async (req: Request, res: Response, next) => {
  try {
    const target = String(req.query.url ?? '')
    if (!target) {
      res.status(400).json({ error: 'url is required' })
      return
    }
    let parsed: URL
    try {
      parsed = new URL(target)
    } catch {
      res.status(400).json({ error: 'url must be an absolute URL' })
      return
    }
    const host = req.get('host')
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)
    if (!loopback && parsed.host !== host) {
      res.status(400).json({ error: 'url must target this gateway (same origin)' })
      return
    }
    const resp = await fetch(target)
    if (resp.status === 402 && resp.headers.get('payment-required')) {
      const challenge = decodeHeader<X402PaymentRequired>(resp.headers.get('payment-required')!)
      res.json({ free: false, challenge })
      return
    }
    res.json({ free: true, status: resp.status })
  } catch (err) {
    log.error(`x402/quote failed: ${(err as Error).message}`)
    next(err)
  }
})

// ── x402 subscription (period payment) ─────────────────────────────────────
// User pays one billing period of an on-chain plan (native token) to the
// platform wallet; the tx is verified here and access is registered in
// fiat_subscriptions (provider='x402') so the unified access-control layer
// (chain OR fiat/x402) accepts it. Mirrors the Stripe rail, no new table.

// POST /api/v1/x402/subscribe
// body: { subscriber, agentId, planId, period?, txHash, chain? }
// Thin transport — verification + access registration live in the payments
// bridge (PaymentsBridge.subscribeX402), shared with the unified endpoint.
router.post('/subscribe', async (req: Request, res: Response, next) => {
  try {
    if (!x402Available()) {
      res.status(503).json({ error: 'x402 is not configured (X402_ENABLED / X402_PAY_TO missing)' })
      return
    }
    const { subscriber, agentId, planId, period = 'month', txHash } = req.body || {}
    if (!subscriber || !agentId || !planId || !txHash) {
      res.status(400).json({ error: 'subscriber, agentId, planId and txHash are required' })
      return
    }
    if (!PERIOD_SECONDS[period]) {
      res.status(400).json({ error: 'period must be one of: day | week | month | year' })
      return
    }
    const chain = normalizeChainIn(req.body?.chain, SETTLEMENT_CHAINS, x402ChainKey())
    if (!chain) {
      res.status(400).json({ error: `Unsupported chain "${String(req.body?.chain)}" (use ${SETTLEMENT_CHAINS.join(' | ')})` })
      return
    }
    if (!chainCollectorConfigured(chain)) {
      res.status(409).json({ error: 'NOT_CONFIGURED', message: `x402 collector not configured for chain "${chain}"` })
      return
    }

    const registered = await paymentsBridge.subscribeX402({
      subscriber: String(subscriber),
      agentId: Number(agentId),
      planId: Number(planId),
      period,
      txHash: String(txHash),
      chain,
      verify: verifyAndCredit,
    })
    if (!registered) {
      res.status(422).json({ error: 'Transaction is not a valid x402 payment to the platform wallet' })
      return
    }
    res.json({
      verified: true,
      subscriptionId: registered.subscriptionId,
      subscriber: String(subscriber).toLowerCase(),
      agentId: Number(agentId),
      period,
      expiresAt: registered.expiresAt,
      creditedWei: registered.creditedWei,
    })
  } catch (err) {
    log.error(`x402/subscribe failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
