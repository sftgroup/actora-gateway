// ---------------------------------------------------------------------------
// Actora Gateway — x402 v2 verification & discovery API
// ---------------------------------------------------------------------------
// 预充值余额轨道已下线：不再有 /balance，也不再有「先充值再调用」。
// 按次付费由调用方以受花费策略约束的 session key 直付收款方（见 agent-access-pay.ts）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { config } from '../config'
import {
  priceWei,
  x402Available,
  paymentRequired,
  paymentRequiredChallenge,
  stablecoinEntries,
  x402Guard,
  collectorEntries,
} from '../services/x402'
import { decodeHeader } from '@keelcodes/payments'
import type { X402PaymentRequired } from '@keelcodes/payments'
import { log } from '../services/chain-data-reader'
import { paymentsBridge } from '../services/payments-bridge'
import { resolveAgentPayee } from '../services/agent-payout'
import { prepareSubscriptionPayment } from '../services/x402-subscription'
import { CHAINS, SETTLEMENT_CHAINS, normalizeChainIn, x402ChainKey, x402EscrowFor } from '../services/chain-config'
import { PERIOD_SECONDS } from '../lib/constants'

const router = Router()

// GET /api/v1/x402/info — protocol discovery (v2 accepts[] / pay-to / network)
// `?agentId=`：返回**该 agent 的收款地址**（payout_address），供 SDK 自动付款时
// 直接付给开发者；未配置 → 409 PAYOUT_NOT_CONFIGURED（不生成可付款的 payTo）。
router.get('/info', async (req: Request, res: Response, next) => {
  try {
    const chain = x402ChainKey()
    const collectors = collectorEntries()
    const own = collectors.find((c) => c.chain === chain)
    let payTo = own?.payTo ?? config.x402PayTo
    let payeeSource: string | undefined

    const agentIdRaw = req.query.agentId
    if (agentIdRaw !== undefined && agentIdRaw !== '') {
      const agentId = Number(agentIdRaw)
      if (!Number.isFinite(agentId)) {
        res.status(400).json({ error: 'agentId must be a number' })
        return
      }
      const payee = await resolveAgentPayee(agentId, chain)
      if (!payee) {
        res.status(409).json({
          error: 'PAYOUT_NOT_CONFIGURED',
          message: `Agent ${agentId} 未配置收款地址（payout_address）`,
        })
        return
      }
      payTo = payee.payTo
      payeeSource = payee.source
    }

    res.json({
      enabled: x402Available(),
      priceWei: (own ? BigInt(own.priceWei) : priceWei()).toString(),
      payTo,
      // OE-5: escrow 金库地址（配置时存在）。
      escrowAddress: own?.escrow ?? (x402EscrowFor(chain) || undefined),
      network: `eip155:${CHAINS[chain].chainId}`,
      chain,
      ...(payeeSource ? { payeeSource } : {}),
      // x402 v2：本资源可选的付款方式（原生币 exact + 已配置稳定币）。
      // agent 维度下 accepts[].payTo 必须与顶层 payTo 一致（直付开发者），
      // 否则按 accepts[] 付款的客户端会把订阅款打进平台 collector。
      accepts: paymentRequiredChallenge(chain, '/api/v1/x402/info', payeeSource ? { payTo } : undefined).accepts,
      stablecoins: stablecoinEntries(chain),
      // P6.1：三链逐链收款配置（payTo / priceWei / maxAmountWei / escrow / 来源）。
      collectors,
    })
  } catch (err) {
    log.error(`x402/info failed: ${(err as Error).message}`)
    next(err)
  }
})

// POST /api/v1/x402/verify 已移除：验链接口统一收敛到
//   POST /api/v1/payments/verify（统一入口）与 POST /api/v1/payment/x402/verify（Keel 契约 v1）。
// x402 本路由只保留发现（/info）、402 挑战（/paywall /echo /quote）与订阅（/subscribe）。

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

    // 收款通道：
    //   direct（默认）= agent 的 payout_address（钱直达开发者）；
    //   escrow        = x402 托管金库（Deposited 事件凭据）。
    // 结算资产：缺省原生币；token=USDC 走 ERC-20 直付（按计划美元价折算）。
    const prepared = await prepareSubscriptionPayment({
      agentId: Number(agentId),
      planId: Number(planId),
      chain,
      token: req.body?.token !== undefined ? String(req.body.token) : undefined,
      rail: req.body?.rail !== undefined ? String(req.body.rail) : undefined,
    })
    if (!prepared.ok) {
      res.status(prepared.status).json({ error: prepared.code, message: prepared.message })
      return
    }
    const payment = prepared.payment

    const registered = await paymentsBridge.subscribeX402({
      subscriber: String(subscriber),
      agentId: Number(agentId),
      planId: Number(planId),
      period,
      txHash: String(txHash),
      chain,
      expectedUnits: payment.expectedUnits,
      // 校验绑定收款方（payout / escrow）与金额下限；chain 已在上面解析。
      verify: (tx, ch) => payment.verify(tx, ch as unknown as Parameters<typeof payment.verify>[1]),
    })
    if (!registered) {
      res.status(422).json({ error: 'Transaction is not a valid x402 payment for this subscription' })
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
      asset: payment.asset,
      rail: payment.rail,
      payee: payment.payee,
      ...(payment.amountDisplay ? { amount: payment.amountDisplay } : {}),
    })
  } catch (err) {
    log.error(`x402/subscribe failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
