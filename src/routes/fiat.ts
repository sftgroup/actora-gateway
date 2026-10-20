// ---------------------------------------------------------------------------
// Actora Gateway — Fiat Subscriptions (A1, SaaS-style card billing)
// ---------------------------------------------------------------------------
// 2026-10-20：@0xinfrax/payments 0.3.0 移除 fiat（Stripe）rail —— checkout /
// webhook 两个写入口已下线（410）；历史 fiat_subscriptions / fiat_payouts 的
// 只读查询（subscriptions / status / earnings）继续保留。
// 新订阅统一走链上（chain）或 x402 rail。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { log } from '../services/chain-data-reader'
import { listCreatorEarnings } from '../services/payout'

const router = Router()

const FIAT_RAIL_RETIRED = 'Fiat (Stripe) rail was retired in @0xinfrax/payments 0.3.0; use chain or x402'

// POST /api/v1/fiat/checkout — 已下线（payments 0.3.0 移除 Stripe rail）
router.post('/checkout', (_req: Request, res: Response) => {
  res.status(410).json({ error: FIAT_RAIL_RETIRED })
})

// POST /api/v1/fiat/webhook — 已下线（引擎不再提供 webhook 验签与事件分发）
router.post('/webhook', (_req: Request, res: Response) => {
  res.status(410).json({ error: FIAT_RAIL_RETIRED })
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
