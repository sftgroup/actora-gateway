// ---------------------------------------------------------------------------
// Actora Gateway — Fiat Subscriptions（只读历史）
// ---------------------------------------------------------------------------
// 平台已经不再代收 Agent 订阅的法币：法币走发布者自备的收款链接
// （`agent_listings.payment_link_url`），平台不持有资金、不出金。本路由仅保留
// `fiat_subscriptions`（历史 Stripe / x402 记账）的只读查询：subscriptions /
// status。收益（payouts / settlements）接口随出金模块一并下线。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { log } from '../services/chain-data-reader'

const router = Router()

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

export default router
