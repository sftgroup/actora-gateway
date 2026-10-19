// ---------------------------------------------------------------------------
// Actora Gateway — A2A Task Results API
// ---------------------------------------------------------------------------
// GET   /api/v1/a2a/pending-tasks?agentId=X     → tasks ready for agent to complete
// GET   /api/v1/a2a/task-result/:taskId          → single task LLM result
// GET   /api/v1/a2a/worker-status                 → A2A worker health
// POST  /api/v1/a2a/tasks/:id/resume              → 充值后恢复 awaiting_payment 任务
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isAdminRequest } from '../lib/admin-key'
import { isEvmAddress } from '../lib/address'
import { config } from '../config'
import { paymentsService } from '../services/payments'
import { getWorkerStatus } from '../services/a2a-worker'
import { emitA2ATaskEvent, subscribeA2ATaskEvents, getA2ATaskEvent } from '../services/a2a-events'
import { isUserSessionPayerEnabled, revokeUserX402PaySession } from '../services/user-session-payer'
import { loadTaskPayments, PENDING_RAIL } from '../services/a2a-pay-log'

const router = Router()

// ── Resume an awaiting_payment task after top-up ───────────────────────────
// 调用者：payment_payer（X-End-User-Id: 0x…）本人 或 Admin（X-Admin-Key）。
// 流程：校验任务挂起 → 余额足够则经引擎 deductForAccess 扣费（审计+幂等 ref）→
// 状态回 processing → a2a-worker 下一轮重放任务（canAccessAgentOrPay 命中已付记录放行）。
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
    const amountWei = BigInt(task.payment_amount_wei || '0')
    if (!task.payment_ref || !task.payment_target_agent_id) {
      res.status(409).json({ error: 'Task is missing payment ref/target agent', taskId })
      return
    }
    const balance = await paymentsService.balanceOf(payer)
    if (balance < amountWei) {
      res.status(402).json({
        error: 'Insufficient x402 balance — top up first',
        payment: { payTo: task.payment_pay_to ?? '', priceWei: amountWei.toString(), balance: balance.toString() },
      })
      return
    }

    // PC-2：引擎按次扣费（审计占位 + ref 幂等 + 原子扣减）。
    // ref 与委派扣费同一 ref（task:<rootTaskId>）→ 重放时 canAccessAgentOrPay 命中已付记录放行。
    const agentId = Number(task.payment_target_agent_id)
    const refId = String(task.payment_ref)
    const charged = await paymentsService.deductForAccess(payer, String(agentId), amountWei, { ref: refId })
    if (!charged.ok) {
      res.status(402).json({ error: 'Insufficient x402 balance — top up first', payment: { payTo: task.payment_pay_to ?? '', priceWei: amountWei.toString() } })
      return
    }
    // 回填真实 rail（本路由为用户预存 ledger 扣费）；幂等短路（ref 已结算）时不回填。
    if (!charged.idempotent) {
      await pool.query(
        `UPDATE a2a_pay_log SET rail = $4 WHERE payer = $1 AND agent_id = $2 AND ref_id = $3 AND rail = $5`,
        [payer, agentId, refId, 'x402', PENDING_RAIL]
      ).catch((err) => console.error('[a2a] resume rail annotate failed:', err.message))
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

    console.log(`[a2a] resume task #${taskId}: deducted ${amountWei.toString()} wei from ${payer}`)
    res.json({ resumed: true, taskId, deductedWei: amountWei.toString() })
  } catch (err: any) {
    console.error('[a2a] resume error:', err.message)
    res.status(500).json({ error: 'Failed to resume task' })
  }
})

// ── Retry an awaiting_payment task after Session Key authorization ─────────
// AItrader REQ-1 配套：用户授权并一次性 fund x402-pay Session Key 后，任务仍在
// awaiting_payment（ledger 尚未入账）。本端点不做扣费，仅将任务回 processing，
// 由 a2a-worker 重放：canAccessAgentOrPay 余额不足 → session-key 分支自动代签
// 转账 payTo → verify 入账 → 原 refId 扣费放行。无可用会话则再次挂起（不静默失败）。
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

// ── Session Key engine info for the end-user frontend ──────────────────────
// AItrader REQ-2 配套：供前端获知 Session Key 自动扣费能力是否启用、链、chainId
// 及引擎 baseUrl（前端仅直连公开 nonce；创建会话经本路由 /session-key/create 代理，
// 因引擎 /sessions 需 Bearer token，私钥不经 Gateway）。未启用时 enabled=false，
// 前端隐藏授权入口。
router.get('/session-key/info', async (req: Request, res: Response) => {
  try {
    const enabled = isUserSessionPayerEnabled()
    res.json({
      enabled,
      chain: config.sessionKeyChain,
      chainId: config.sessionKeyChainId,
      baseUrl: config.sessionKeyPublicUrl || config.sessionKeyServerUrl,
      // x402-pay 白名单收款地址：通用授权（不绑定任务）时前端用它构造 contracts 白名单。
      payTo: config.x402PayTo ?? '',
      // infraX「撤销时余额退回主钱包」是否已交付；false 时前端禁用「撤销并提取」。
      balanceReturnEnabled: config.sessionKeyBalanceReturn,
    })
  } catch (err: any) {
    console.error('[a2a] session-key/info error:', err.message)
    res.status(500).json({ error: 'Failed to get session-key info' })
  }
})

// ── Session Key createSession proxy（AItrader REQ-1 配套）─────────────────
// 引擎 /api/v1/sessions（含 POST 创建）要求 Bearer API token（仅 /health、/nonce
// 公开），token 属服务端机密、不能下发浏览器。前端先把 EIP-712 签名 + 会话密钥
// 发到本端点，由 Gateway 携带 Bearer 转发引擎；引擎仍以 EIP-712 验签把关
// （签名绑定 userId / contracts / 限额），因此本端点无需额外鉴权即可安全开放。
// 响应原样透传引擎（含 data 包裹与 DUPLICATE_SESSION 等错误结构）。
router.post('/session-key/create', async (req: Request, res: Response) => {
  try {
    if (!isUserSessionPayerEnabled()) {
      res.status(400).json({ error: 'Session Key 能力未启用' })
      return
    }
    const body = req.body
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Invalid body' })
      return
    }
    const engineRes = await fetch(`${config.sessionKeyServerUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.sessionKeyApiToken ? { Authorization: `Bearer ${config.sessionKeyApiToken}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    const json = await engineRes.json().catch(() => ({}))
    res.status(engineRes.status).json(json)
  } catch (err: any) {
    console.error('[a2a] session-key/create proxy error:', err.message)
    res.status(502).json({ error: 'Session Key 引擎请求失败' })
  }
})

// ── Session Key revoke + balance return proxy（撤销并提取）────────────────
// 撤销用户当前 active 的 x402-pay Session Key（引擎 DELETE /api/v1/sessions/:id），
// 引擎已交付余额退回（config.sessionKeyBalanceReturn=true）时透传 refundAmount/
// refundTxHash。调用方以 body.userAddress 定位会话（与 create 同源：能力未启用或
// 无可撤销会话返回 4xx；撤销本身安全，仅停止自动代付）。
// infraX 未交付退回时禁用：config.sessionKeyBalanceReturn=false → 409 BALANCE_RETURN_
// UNSUPPORTED，避免用户误撤销后 sessionAddress 余额被锁（见 docs/session-key-balance-
// return-requirement-infrax.md）。
router.post('/session-key/revoke', async (req: Request, res: Response) => {
  try {
    if (!isUserSessionPayerEnabled()) {
      res.status(400).json({ error: 'Session Key 能力未启用' })
      return
    }
    const userAddress = String(req.body?.userAddress ?? '').toLowerCase()
    if (!isEvmAddress(userAddress)) {
      res.status(400).json({ error: 'Invalid userAddress' })
      return
    }
    if (!config.sessionKeyBalanceReturn) {
      res.status(409).json({
        errorCode: 'BALANCE_RETURN_UNSUPPORTED',
        error: '余额退回待 infraX 支持（撤销会锁定 sessionAddress 余额），已禁止执行',
      })
      return
    }
    const result = await revokeUserX402PaySession(userAddress)
    if (!result) {
      res.status(404).json({ error: 'No active session to revoke', userAddress })
      return
    }
    res.json({ revoked: result.revoked, ...(result.refundAmount ? { refundAmount: result.refundAmount } : {}), ...(result.refundTxHash ? { refundTxHash: result.refundTxHash } : {}) })
  } catch (err: any) {
    console.error('[a2a] session-key/revoke error:', err.message)
    res.status(502).json({ error: 'Session Key 引擎请求失败' })
  }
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
                payment_target_agent_id, payment_ref, payment_pay_options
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
