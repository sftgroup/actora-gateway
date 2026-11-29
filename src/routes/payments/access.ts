// ---------------------------------------------------------------------------
// Actora Gateway — Unified access check + on-chain subscription listing
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { isEvmAddress } from '../../lib/address'
import { paymentsService } from '../../services/payments'
import { accessComposer } from '../../services/payments-bridge'
import { getPool } from '../../lib/db'
import { log } from '../../services/chain-data-reader'
import { resolveChain, sendPaymentError } from './errors'

const router = Router()

// GET /api/v1/payments/access?subscriber=&agentId=&chain= — unified access check
router.get('/access', async (req: Request, res: Response, next) => {
  try {
    const subscriber = String(req.query.subscriber ?? '')
    const agentId = Number(req.query.agentId ?? 0)
    if (!subscriber || !agentId) {
      res.status(400).json({ error: 'subscriber and agentId are required' })
      return
    }
    const chain = resolveChain(String(req.query.chain ?? ''))
    const active = await paymentsService.resolveAccess(subscriber, { agentId }, { chain, composer: accessComposer(chain) })
    res.json({ subscriber, agentId, chain, active })
  } catch (err) {
    if (sendPaymentError(res, err)) return
    log.error(`payments access failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/payments/subscriptions?subscriber=&chain= — 链上订阅列表（indexer 镜像表）
// 与 /fiat/subscriptions（链下 x402/stripe）互补：ERC-20 计价套餐只能在链上
// SubscriptionManager.subscribe 支付，这类订阅不在 fiat_subscriptions 里，
// 客户端需要本端点才能把「我付过钱的订阅」列出来。
router.get('/subscriptions', async (req: Request, res: Response, next) => {
  try {
    const subscriber = String(req.query.subscriber ?? '').toLowerCase()
    if (!isEvmAddress(subscriber)) {
      res.status(400).json({ error: 'subscriber must be a 0x address' })
      return
    }
    const chain = resolveChain(String(req.query.chain ?? ''))
    const { rows } = await getPool().query(
      `SELECT subscription_id, agent_id, subscriber, status, started_at, expires_at,
              period, pay_token, amount_wei, plan_id
       FROM chain_subscriptions
       WHERE chain = $1 AND LOWER(subscriber) = $2
       ORDER BY subscription_id DESC
       LIMIT 200`,
      [chain, subscriber],
    )
    res.json({
      subscriber,
      chain,
      subscriptions: rows.map((r) => ({
        subscriptionId: Number(r.subscription_id),
        agentId: Number(r.agent_id),
        subscriber: String(r.subscriber),
        status: Number(r.status),
        startedAt: r.started_at === null ? null : Number(r.started_at),
        expiresAt: r.expires_at === null ? null : Number(r.expires_at),
        period: r.period ?? null,
        payToken: r.pay_token ?? null,
        amountWei: r.amount_wei ?? null,
        planId: r.plan_id === null || r.plan_id === undefined ? null : Number(r.plan_id),
      })),
    })
  } catch (err) {
    if (sendPaymentError(res, err)) return
    log.error(`payments subscriptions failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
