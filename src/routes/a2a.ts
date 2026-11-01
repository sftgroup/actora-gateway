// ---------------------------------------------------------------------------
// Actora Gateway — A2A Task Results API
// ---------------------------------------------------------------------------
// GET   /api/v1/a2a/pending-tasks?agentId=X     → tasks ready for agent to complete
// GET   /api/v1/a2a/task-result/:taskId          → single task LLM result
// GET   /api/v1/a2a/worker-status                 → A2A worker health
// POST  /api/v1/a2a/tasks/:id/resume              → 授权 session 后恢复 awaiting_payment 任务
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isAdminRequest } from '../lib/admin-key'
import { config } from '../config'
import { getWorkerStatus } from '../services/a2a-worker'
import { emitA2ATaskEvent, subscribeA2ATaskEvents, getA2ATaskEvent } from '../services/a2a-events'
import { canAccessAgentOrPay } from '../services/agent-access-pay'
import { isSpendPolicyEnabled } from '../services/spend-policy'
import { loadTaskPayments } from '../services/a2a-pay-log'

const router = Router()

// ── Resume an awaiting_payment task after authorizing a spend session ──────
// 调用者：payment_payer（X-End-User-Id: 0x…）本人 或 Admin（X-Admin-Key）。
// 流程：校验任务挂起 → canAccessAgentOrPay 用 session key 签付一笔并 verify
// （同一 ref 幂等，不重复付款）→ 状态回 processing → a2a-worker 下一轮重放任务。
// 预充值余额轨道已下线：未授权 / 超限 → 402 要求先创建 session 授权或走审批。
router.post('/tasks/:id/resume', async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id)
    if (!taskId || isNaN(taskId)) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    const caller = (String(req.headers['x-end-user-id'] ?? '')).toLowerCase()
    const isAdmin = isAdminRequest(req)

    const pool = getPool()
    const { rows } = await pool.query(
      `SELECT task_id, status, payment_payer, payment_amount_wei, payment_pay_to,
              payment_target_agent_id, payment_ref, error_message
       FROM a2a_task_results WHERE task_id = $1`,
      [taskId]
    )
    if (rows.length === 0) {
      res.status(404).json({ error: 'Task not found', taskId })
      return
    }
    const task = rows[0]
    if (Number(task.status) !== 4) {
      res.status(409).json({ error: `Task is not awaiting payment (status=${task.status})`, taskId })
      return
    }
    if (!isAdmin && (!task.payment_payer || caller !== String(task.payment_payer).toLowerCase())) {
      res.status(403).json({ error: 'Only the task payer or an admin can resume this task', taskId })
      return
    }

    const payer = String(task.payment_payer).toLowerCase()
    if (!task.payment_ref || !task.payment_target_agent_id) {
      res.status(409).json({ error: 'Task is missing payment ref/target agent', taskId })
      return
    }

    // 按次付费：ref 与委派扣费同一 ref（task:<rootTaskId>）→ 幂等，重放不重复付款。
    const agentId = Number(task.payment_target_agent_id)
    const refId = String(task.payment_ref)
    const access = await canAccessAgentOrPay(payer, agentId, { refId })
    if (!access.allowed) {
      res.status(402).json({
        error: access.reason ?? 'Payment required',
        code: access.spendCode ?? 'PAYMENT_REQUIRED',
        ...(access.payment ? { payment: access.payment } : {}),
        ...(access.approvalId ? { approvalId: access.approvalId } : {}),
      })
      return
    }

    // 恢复处理：清 payment 字段（保留 payment_ref 供幂等），worker 下轮重放。
    await pool.query(
      `UPDATE a2a_task_results SET status = 1, error_message = NULL,
         payment_payer = NULL, payment_amount_wei = NULL, payment_pay_to = NULL,
         payment_target_agent_id = NULL, payment_pending_since = NULL
       WHERE task_id = $1`,
      [taskId]
    )
    emitA2ATaskEvent({ type: 'status', taskId, status: 1, ts: Date.now() })

    console.log(`[a2a] resume task #${taskId}: paid ${access.amountWei} ${access.payment?.tokenSymbol ?? 'wei'} from ${payer} (ref=${refId})`)
    res.json({
      resumed: true,
      taskId,
      paidWei: access.amountWei,
      ...(access.payment ? { token: access.payment.token, tokenSymbol: access.payment.tokenSymbol, priceUsdCents: access.payment.priceUsdCents } : {}),
      ...(access.credential ? { credential: access.credential } : {}),
    })
  } catch (err: any) {
    console.error('[a2a] resume error:', err.message)
    res.status(500).json({ error: 'Failed to resume task' })
  }
})

// ── Retry an awaiting_payment task after authorizing a spend session ───────
// 用户完成 session 授权后，任务仍停在 awaiting_payment。本端点不做扣费，仅将任务
// 回 processing，由 a2a-worker 重放：canAccessAgentOrPay 用 session key 签付 → verify
// 放行。未授权/超限则再次挂起（不静默失败）。
// 调用者：payment_payer（X-End-User-Id: 0x…）本人 或 Admin（X-Admin-Key）。
router.post('/tasks/:id/retry', async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id)
    if (!taskId || isNaN(taskId)) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    const caller = (String(req.headers['x-end-user-id'] ?? '')).toLowerCase()
    const isAdmin = isAdminRequest(req)

    const pool = getPool()
    const { rows } = await pool.query(
      `SELECT task_id, status, payment_payer FROM a2a_task_results WHERE task_id = $1`,
      [taskId]
    )
    if (rows.length === 0) {
      res.status(404).json({ error: 'Task not found', taskId })
      return
    }
    const task = rows[0]
    if (Number(task.status) !== 4) {
      res.status(409).json({ error: `Task is not awaiting payment (status=${task.status})`, taskId })
      return
    }
    if (!isAdmin && (!task.payment_payer || caller !== String(task.payment_payer).toLowerCase())) {
      res.status(403).json({ error: 'Only the task payer or an admin can retry this task', taskId })
      return
    }

    // 回 processing（不扣费，保留 payment 字段供重挂起展示）；清 payment_pending_since
    // 避免 24h 超时扫描误杀重放中的任务。
    await pool.query(
      `UPDATE a2a_task_results SET status = 1, error_message = NULL, payment_pending_since = NULL
       WHERE task_id = $1`,
      [taskId]
    )
    emitA2ATaskEvent({ type: 'status', taskId, status: 1, ts: Date.now() })

    console.log(`[a2a] retry task #${taskId}: re-activating for session-key auto-pay replay`)
    res.json({ retried: true, taskId })
  } catch (err: any) {
    console.error('[a2a] retry error:', err.message)
    res.status(500).json({ error: 'Failed to retry task' })
  }
})

// ── 按次付费能力发现（前端渲染授权入口）───────────────────────────────────
// 旧的 infraX session-key 引擎（/session-key/create|revoke 代理）已随 Keel v1
// 迁移下线：授权改由网关的 /api/v1/spend-policy/session 系列端点完成（创建
// enableUserOp → 用户 owner 签名 → confirm），撤销走 owner 两阶段 revoke。
// 本端点只做能力发现，不再代理任何外部引擎。
router.get('/session-key/info', (_req: Request, res: Response) => {
  res.json({
    enabled: isSpendPolicyEnabled(),
    chain: config.sessionKeyChain,
    chainId: config.sessionKeyChainId,
    payTo: config.x402PayTo ?? '',
  })
})

// ── SSE: task status event stream ──────────────────────────────────────────
// GET /api/v1/a2a/tasks/:id/events — replays the current DB status (if any)
// then streams live status transitions (awaiting_payment / completed / failed
// / resumed) emitted by the a2a-worker. Heartbeat every 15s keeps proxies
// from dropping the idle connection.
router.get('/tasks/:id/events', async (req: Request, res: Response) => {
  try {
    const taskId = parseInt(req.params.id)
    if (!taskId || isNaN(taskId)) {
      res.status(400).json({ error: 'Invalid task id' })
      return
    }

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()

    // Replay the current DB state so late subscribers always get a snapshot.
    try {
      const pool = getPool()
      const { rows } = await pool.query(
        `SELECT task_id, status, output_data, error_message,
                payment_payer, payment_amount_wei, payment_pay_to,
                payment_target_agent_id, payment_ref, payment_pay_options,
                payment_token, payment_price_usd_cents
         FROM a2a_task_results WHERE task_id = $1`,
        [taskId]
      )
      if (rows.length > 0) {
        const r = rows[0]
        let payOptions: { prepay: boolean; sessionKey: boolean } | undefined
        if (typeof r.payment_pay_options === 'object' && r.payment_pay_options !== null) {
          payOptions = {
            prepay: Boolean(r.payment_pay_options.prepay),
            sessionKey: Boolean(r.payment_pay_options.sessionKey),
          }
        }
        const ev = {
          type: 'status' as const,
          taskId,
          status: Number(r.status),
          outputData: r.output_data ?? undefined,
          errorMessage: r.error_message ?? undefined,
          payment: Number(r.status) === 4 ? {
            payer: String(r.payment_payer ?? ''), payTo: String(r.payment_pay_to ?? ''),
            priceWei: String(r.payment_amount_wei ?? ''), targetAgentId: Number(r.payment_target_agent_id ?? 0),
            ref: String(r.payment_ref ?? ''),
            ...(r.payment_token ? { token: String(r.payment_token), tokenSymbol: 'USDC' } : {}),
            ...(r.payment_price_usd_cents !== null && r.payment_price_usd_cents !== undefined
              ? { priceUsdCents: Number(r.payment_price_usd_cents) }
              : {}),
            ...(payOptions ? { payOptions } : {}),
          } : undefined,
          // AItrader REQ-4：completed 时附带实际扣费明细（按 ref 查审计表）。
          ...(Number(r.status) === 2 ? { payments: await loadTaskPayments(taskId) } : {}),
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
    res.json({ ...rows[0], payments: await loadTaskPayments(taskId) })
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
