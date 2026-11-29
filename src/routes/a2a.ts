// ---------------------------------------------------------------------------
// Actora Gateway — A2A Task Results API
// ---------------------------------------------------------------------------
// GET   /api/v1/a2a/pending-tasks?agentId=X     → tasks ready for agent to complete
// GET   /api/v1/a2a/task-result/:taskId          → single task LLM result
// GET   /api/v1/a2a/worker-status                 → A2A worker health
// GET   /api/v1/a2a/tasks/:id/events              → SSE status stream
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { getWorkerStatus } from '../services/a2a-worker'
import { subscribeA2ATaskEvents, getA2ATaskEvent } from '../services/a2a-events'
import { a2aPaymentLogPort } from '../shared/contracts'

const router = Router()

// ── SSE: task status event stream ──────────────────────────────────────────
// GET /api/v1/a2a/tasks/:id/events — replays the current DB status (if any)
// then streams live status transitions emitted by the a2a-worker. Heartbeat
// every 15s keeps proxies from dropping the idle connection.
router.get('/tasks/:id/events', async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id)
    if (!taskId || isNaN(taskId)) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()

    // Replay the current DB state so late subscribers always get a snapshot.
    try {
      const pool = getPool()
      const { rows } = await pool.query(
        `SELECT task_id, status, output_data, error_message,
                payment_payer, payment_amount_wei, payment_pay_to,
                payment_target_agent_id, payment_ref,
                payment_token, payment_price_usd_cents
         FROM a2a_task_results WHERE task_id = $1`,
        [taskId]
      )
      if (rows.length > 0) {
        const r = rows[0]
        const ev = {
          type: 'status' as const,
          taskId,
          status: Number(r.status),
          outputData: r.output_data ?? undefined,
          errorMessage: r.error_message ?? undefined,
          // status=4 仅存在于 2026-11-08 前的历史行；新任务不会挂起待付款。
          payment: Number(r.status) === 4 ? {
            payer: String(r.payment_payer ?? ''), payTo: String(r.payment_pay_to ?? ''),
            priceWei: String(r.payment_amount_wei ?? ''), targetAgentId: Number(r.payment_target_agent_id ?? 0),
            ref: String(r.payment_ref ?? ''),
            ...(r.payment_token ? { token: String(r.payment_token), tokenSymbol: 'USDC' } : {}),
            ...(r.payment_price_usd_cents !== null && r.payment_price_usd_cents !== undefined
              ? { priceUsdCents: Number(r.payment_price_usd_cents) }
              : {}),
          } : undefined,
          // AItrader REQ-4：completed 时附带实际扣费明细（按 ref 查审计表）。
          ...(Number(r.status) === 2 ? { payments: await a2aPaymentLogPort().loadPayments(taskId) } : {}),
          ts: Date.now(),
        }
        res.write(`data: ${JSON.stringify(ev)}\n\n`)
      }
    } catch (e: any) {
      console.warn('[a2a] SSE replay error:', e.message)
    }

    // Fall back to the in-memory latest event if the row is gone (e.g. replay).
    if (!res.writableEnded) {
      const cached = getA2ATaskEvent(taskId)
      if (cached) res.write(`data: ${JSON.stringify(cached)}\n\n`)
    }

    const unsubscribe = subscribeA2ATaskEvents(ev => {
      if (ev.taskId === taskId) res.write(`data: ${JSON.stringify(ev)}\n\n`)
    })
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000)

    req.on('close', () => { clearInterval(heartbeat); unsubscribe() })
  } catch (err: any) {
    console.error('[a2a] SSE error:', err.message)
    if (!res.headersSent) res.status(500).json({ error: 'Failed to open task event stream' })
  }
})

// ── List pending task results for an agent ─────────────────────────────────

router.get('/pending-tasks', async (req: Request, res: Response) => {
  try {
    const agentId = parseInt(req.query.agentId as string)
    if (!agentId || isNaN(agentId)) {
      res.status(400).json({ error: 'agentId query parameter required' })
      return
    }

    const pool = getPool()
    const { rows } = await pool.query(
      `SELECT task_id, agent_id, task_type, input_data, output_data, status,
              llm_model, tokens_used, processed_at, created_at
       FROM a2a_task_results
       WHERE agent_id = $1 AND status = 2
       ORDER BY created_at DESC
       LIMIT 50`,
      [agentId]
    )

    res.json({ tasks: rows, total: rows.length, agentId })
  } catch (err: any) {
    console.error('[a2a] pending-tasks error:', err.message)
    res.status(500).json({ error: 'Failed to fetch pending tasks' })
  }
})

// ── Single task result ─────────────────────────────────────────────────────

router.get('/task-result/:taskId', async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.taskId)
    if (!taskId || isNaN(taskId)) {
      res.status(400).json({ error: 'Invalid taskId' })
      return
    }

    const pool = getPool()
    const { rows } = await pool.query(
      `SELECT * FROM a2a_task_results WHERE task_id = $1`,
      [taskId]
    )

    if (rows.length === 0) {
      res.status(404).json({ error: 'Task result not found', taskId })
      return
    }

    // AItrader REQ-4：附带实际扣费明细（按 ref 从审计表查询，供上层平台展示支付方式）。
    res.json({ ...rows[0], payments: await a2aPaymentLogPort().loadPayments(taskId) })
  } catch (err: any) {
    console.error('[a2a] task-result error:', err.message)
    res.status(500).json({ error: 'Failed to fetch task result' })
  }
})

// ── Worker status ──────────────────────────────────────────────────────────

router.get('/worker-status', async (_req: Request, res: Response) => {
  try {
    const status = getWorkerStatus()
    const pool = getPool()
    const { rows: stats } = await pool.query(
      `SELECT status, COUNT(*) as count
       FROM a2a_task_results
       GROUP BY status`
    )
    const counts: Record<string, number> = { pending: 0, processing: 0, completed: 0, failed: 0, awaiting_payment: 0 }
    for (const r of stats) {
      if (r.status === 0) counts.pending = Number(r.count)
      else if (r.status === 1) counts.processing = Number(r.count)
      else if (r.status === 2) counts.completed = Number(r.count)
      else if (r.status === 3) counts.failed = Number(r.count)
      else if (r.status === 4) counts.awaiting_payment = Number(r.count)
    }

    res.json({ ...status, taskCounts: counts })
  } catch (err: any) {
    console.error('[a2a] worker-status error:', err.message)
    res.status(500).json({ error: 'Failed to fetch worker status' })
  }
})

export default router
