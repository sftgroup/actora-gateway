// ---------------------------------------------------------------------------
// Actora Gateway — Admin · 未匹配入账处理（D6）
// ---------------------------------------------------------------------------
// GET  /api/v1/admin/deposits/unmatched              — 列异常入账（默认 open）
// GET  /api/v1/admin/deposits/metrics                — 扫链 / 异常 / 建址失败指标
// POST /api/v1/admin/deposits/unmatched/:id/credit   — 人工补授权益并标记 credited
// POST /api/v1/admin/deposits/unmatched/:id/dismiss  — 判定无需处理
//
// 全部挂在 admin.ts 的 adminAuth 之后；认领记录写回该行（resolved_at/by + note）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { PlatformOrderError } from '../services/platform-orders'
import {
  creditUnmatchedDeposit,
  dismissUnmatchedDeposit,
  listUnmatchedDeposits,
  type UnmatchedStatus,
} from '../services/unmatched-deposits'
import { getDepositMetrics } from '../services/deposit-metrics'
import { log } from '../services/chain-data-reader'

const router = Router()

const STATUSES: UnmatchedStatus[] = ['open', 'credited', 'swept', 'dismissed']

function sendError(res: Response, err: unknown): boolean {
  if (err instanceof PlatformOrderError) {
    res.status(err.status).json({ error: err.message })
    return true
  }
  return false
}

router.get('/unmatched', async (req: Request, res: Response) => {
  try {
    const rawStatus = String(req.query.status ?? 'open')
    if (!STATUSES.includes(rawStatus as UnmatchedStatus)) {
      res.status(400).json({ error: `status must be one of ${STATUSES.join(' | ')}` })
      return
    }
    const deposits = await listUnmatchedDeposits({
      status: rawStatus as UnmatchedStatus,
      reason: req.query.reason ? String(req.query.reason) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    })
    res.json({ deposits })
  } catch (err) {
    log.error(`admin unmatched deposits list failed: ${(err as Error).message}`)
    res.status(500).json({ error: (err as Error).message })
  }
})

router.get('/metrics', async (_req: Request, res: Response) => {
  try {
    res.json(await getDepositMetrics())
  } catch (err) {
    log.error(`admin deposit metrics failed: ${(err as Error).message}`)
    res.status(500).json({ error: (err as Error).message })
  }
})

router.post('/unmatched/:id/credit', async (req: Request, res: Response) => {
  try {
    const deposit = await creditUnmatchedDeposit({
      id: String(req.params.id),
      note: req.body?.note !== undefined ? String(req.body.note).slice(0, 500) : undefined,
      resolvedBy: req.body?.actor !== undefined ? String(req.body.actor).slice(0, 80) : 'admin',
    })
    log.info(`admin credited unmatched deposit id=${deposit.id} intent=${deposit.intentId}`)
    res.json({ deposit })
  } catch (err) {
    if (sendError(res, err)) return
    log.error(`admin credit unmatched deposit failed: ${(err as Error).message}`)
    res.status(500).json({ error: (err as Error).message })
  }
})

router.post('/unmatched/:id/dismiss', async (req: Request, res: Response) => {
  try {
    const deposit = await dismissUnmatchedDeposit({
      id: String(req.params.id),
      note: req.body?.note !== undefined ? String(req.body.note).slice(0, 500) : undefined,
      resolvedBy: req.body?.actor !== undefined ? String(req.body.actor).slice(0, 80) : 'admin',
    })
    log.info(`admin dismissed unmatched deposit id=${deposit.id}`)
    res.json({ deposit })
  } catch (err) {
    if (sendError(res, err)) return
    log.error(`admin dismiss unmatched deposit failed: ${(err as Error).message}`)
    res.status(500).json({ error: (err as Error).message })
  }
})

export default router
