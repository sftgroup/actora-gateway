// ---------------------------------------------------------------------------
// Actora Gateway — Entry Point
// ---------------------------------------------------------------------------

import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { config } from './config'
import { getPool, closePool } from './lib/db'
import { CHAINS, getProvider, validateChainSlots } from './services/chain-config'
import { getChallenge, verifyChallenge, authMiddleware, getApiKey, apiKeyAuth } from './middleware/auth'
import { tenantRateLimiter } from './middleware/rate-limiter'
import { globalErrorHandler } from './middleware/error-handler'
import chatRouter from './routes/chat'
import tenantRouter from './routes/tenant'
// historyRouter deprecated — conversation management moved to conversation-service microservice
import mcpRouter from './routes/mcp'
import agentsRouter from './routes/agents'
import agentPayoutRouter from './routes/agent-payout'
import agentPublishRouter from './routes/agent-publish'
import planPricesRouter from './routes/plan-prices'
import chainRouter from './routes/chain'
import channelRouter from './routes/channel'
import fiatRouter from './routes/fiat'
import x402Router from './routes/x402'
import paymentRouter from './routes/payment'
import internalOrchestrateRouter from './routes/internal-orchestrate'
import internalTaskBillingRouter from './routes/internal-task-billing'
import paymentsRouter from './routes/payments'
import a2aRouter from './routes/a2a'
import adminRouter from './routes/admin'
import agentRunsRouter from './routes/agent-runs'
import chatTasksRouter from './routes/chat-tasks'
import tracesRouter from './routes/traces'
import skillsRouter from './routes/skills'
import agentMcpRouter from './routes/agent-mcp'
import schedulesRouter from './routes/schedules'
import agentsCentralRouter from './routes/agents-central'
import agentPayloadKeysRouter from './routes/agent-payload-keys'
import autoRenewRouter from './routes/auto-renew'
import bundlerRouter from './routes/bundler'
import rpcRouter from './routes/rpc'
import agentClaimsRouter from './routes/agent-claims'
import agentListingsRouter from './routes/agent-listings'
import agentMcpTestRouter from './routes/agent-mcp-test'
import reputationLensRouter from './routes/reputation-lens'
import reputationSubmitRouter from './routes/reputation-submit'
import proofsRouter, { validationRouter } from './routes/proofs'
import spendPolicyRouter from './routes/spend-policy'
import receiptsRouter from './routes/receipts'
import webhooksRouter from './routes/webhooks'
import { startBackgroundJobs, stopBackgroundJobs } from './services/background-jobs'
import { startAgentDiscovery, stopAgentDiscovery } from './services/agent-discovery'
import { startReputationIndexer } from './services/reputation-indexer'
import { startReputationMirror, stopReputationMirror } from './services/reputation-mirror'
import { getKeelStatusSnapshot, startKeelStatusMonitor } from './services/keel-status'

const app = express()

// 网关只经 nginx（443）反代，8080 未对外放行；信任一跳代理才能拿到真实客户端 IP。
// 不设的话 express-rate-limit 会把所有请求都当成 127.0.0.1，按 IP 限流（/rpc/:chain）
// 退化成全局限流，并持续向 err.log 打 ERR_ERL_UNEXPECTED_X_FORWARDED_FOR。
app.set('trust proxy', 1)

// ── Security ──────────────────────────────────────────────────────────────

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}))
const corsOrigin = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
  : '*'
app.use(cors({
  origin: corsOrigin,
  credentials: true,
}))

// ── Global rate limit ─────────────────────────────────────────────────────

app.use(rateLimit({
  windowMs: 60_000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
}))

// ── Body parsing ──────────────────────────────────────────────────────────

app.use(express.json({ limit: '1mb', verify: (req: any, _res, buf) => { req.rawBody = buf } }))

// Handle malformed JSON (return 400 instead of 500)
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON in request body' })
  }
  next(err)
})

// ── Health check ──────────────────────────────────────────────────────────

app.get('/api/v1/health', async (_req, res) => {
  const services: Record<string, string | number | null | Record<string, unknown>> = {
    chain: 'disconnected',
    database: 'disconnected',
    lastSyncAt: null,
    syncedAgentCount: 0,
  }

  const [block, poolResult, autoRenewResult] = await Promise.allSettled([
    getProvider('bsc').getBlockNumber(),
    getPool().query('SELECT COUNT(*) AS total, MAX(synced_at) AS last_sync FROM agents'),
    import('./services/aa-autorenew').then((m) => m.getAutoRenewStats()),
  ])

  if (block.status === 'fulfilled') services.chain = 'connected'
  if (poolResult.status === 'fulfilled') {
    services.database = 'connected'
    const row = poolResult.value.rows[0] ?? {}
    services.syncedAgentCount = Number(row.total ?? 0)
    services.lastSyncAt = (row.last_sync as Date | null)?.toISOString?.() ?? null
  }
  services.autoRenew = autoRenewResult.status === 'fulfilled' ? autoRenewResult.value : null
  services.keel = getKeelStatusSnapshot()

  const degraded = services.chain === 'disconnected' || services.database === 'disconnected'
  res.status(degraded ? 503 : 200).json({ status: degraded ? 'degraded' : 'ok', services, time: new Date().toISOString() })
})

// ── MCP endpoint (public JSON-RPC 2.0) ────────────────────────────────────

app.use('/mcp/agent', agentMcpRouter)  // Agent-specific MCP (must be before /mcp)
app.use('/mcp', mcpRouter)

// ── Admin API (protected by admin key, not wallet auth) ──────────────────

app.use('/api/v1/admin', adminRouter)

// ── Auth routes (public) ──────────────────────────────────────────────────

app.get('/api/v1/auth/challenge', getChallenge)
app.post('/api/v1/auth/verify', verifyChallenge)

// ── Agents API (public, no auth needed) ────────────────────────────────────
// 081：订阅计划美元定价（`/:chain/:agentId/plans/:planId/price`）。必须挂在
// `/agents/central` 之前：后者在**前缀**上挂了 apiKeyAuth + authMiddleware，
// Express 的 use 中间件对前缀下任何路径都会执行，会把公开的 GET 计划定价当成
// 未登录请求拦成 401。本路由只匹配五段路径，其余请求原样放行。
app.use('/api/v1/agents', planPricesRouter)

// 075：一源多发 —— 发布计划公开可读（只含描述与端点，不含密钥）。
// 必须挂在 `/api/v1/agents/central` **之前**：Express 的 use 中间件对前缀下任何
// 子路径都会执行，否则 `central/<id>/publish-plan` 会先被 central 的 apiKeyAuth +
// authMiddleware 拦成 401（线上实测）。本路由只匹配五段路径，其余请求原样放行。
app.use('/api/v1/agents', agentPublishRouter)

// 中心化 Agent 管理（JWT）必须先于公共 agentsRouter 挂载，避免 /:id 吞掉 /central。

app.use('/api/v1/agents/central', apiKeyAuth, authMiddleware, agentsCentralRouter)

// 平台托管 payload 密钥（每 Agent 一把；发放/读公钥/导出+审计）。同 central，须先于
// 公共 agentsRouter 挂载，避免 /:id 吞掉 /payload-keys。
app.use('/api/v1/agents/payload-keys', apiKeyAuth, authMiddleware, agentPayloadKeysRouter)

// 收款地址自助管理（`/:chain/:agentId/payout`，PUT 走 owner 校验）。同属三段路径，
// 先于公共 agentsRouter 挂载，避免被 /:id 系列规则抢先匹配。
app.use('/api/v1/agents', agentPayoutRouter)

// T4「测试我的 Agent」：网关代开发者对 MCP 端点发一次 JSON-RPC（owner only）。
app.use('/api/v1/agents', agentMcpTestRouter)

app.use('/api/v1/agents', agentsRouter)

// ── Real-time Chain Data API (public, SDK-based live on-chain reads) ───────

app.use('/api/v1/chain', chainRouter)

// ── Channel attribution & revenue share (public) ───────────────────────────

app.use('/api/v1/channel', channelRouter)

// ── Fiat subscriptions (read-only historical records; write rail retired) ──

app.use('/api/v1/fiat', fiatRouter)

// ── x402 pay-per-request (A2; inert unless enabled) ────────────────────────

app.use('/api/v1/x402', x402Router)

// ── Keel payment contract v1 (self-hosted engine, verifyOnly) ──────────────

app.use('/api/v1/payment', paymentRouter)

// ── Unified payments endpoint (P5): one transport for every rail ───────────
// Auth is public by default (payment security rests on on-chain credentials).

app.use('/api/v1/payments', paymentsRouter)

// ── Internal orchestration (off-chain multi-agent delegation) ──────────────
// Protected by X-Orchestrate-Token — only the Conversation Service calls this.

app.use('/api/v1/internal/orchestrate', internalOrchestrateRouter)

// ── Internal task billing (Conversation Service reports completed tasks) ────
// Protected by X-Orchestrate-Token — same trust boundary as orchestration.

app.use('/api/v1/internal/task-billing', internalTaskBillingRouter)

// ── Skills Marketplace (mixed: GET public, POST/PUT/DELETE protected) ──────

app.use('/api/v1/skills', skillsRouter)

// ── A2A Task Results API (public, SDK daemon queries this) ────────────────

app.use('/api/v1/a2a', a2aRouter)

// ── ERC-8004 外部 agent：认领 / 上架 / 信誉透镜（P2 / P3）──────────────────
// agent-claims：公开（靠链上 owner + 一次性签名挑战鉴权，无 JWT）。
// agent-listings：GET 公开；PUT/DELETE/probe 由路由内部套 apiKeyAuth + authMiddleware。
// reputation-lens：公开只读。
app.use('/api/v1/agent-claims', agentClaimsRouter)
app.use('/api/v1/agent-listings', agentListingsRouter)
app.use('/api/v1/reputation-lens', reputationLensRouter)
// P4.2：结算提交（付款方 EIP-712 签名即鉴权，公开）。
app.use('/api/v1/reputation', reputationSubmitRouter)
// P5.4：执行证明校验 + ValidationRegistry request/response（路由内部鉴权）。
app.use('/api/v1/proofs', proofsRouter)
app.use('/api/v1/validation', validationRouter)
// P6.2：花费策略 + 超额审批队列（路由内部 apiKeyAuth + authMiddleware）。
app.use('/api/v1/spend-policy', spendPolicyRouter)
// 065：调用回执公开回查 + 开发者 webhook 订阅（订阅接口需登录态）。
app.use('/api/v1/receipts', receiptsRouter)
app.use('/api/v1/webhooks', apiKeyAuth, authMiddleware, webhooksRouter)

// ── Standard ERC-4337 Bundler RPC proxy (public; server holds sk_wallet_*) ─
// 移动端 / Web 不能内置 Keel wallet key，统一经此转发；方法白名单见 routes/bundler.ts。

app.use('/bundler', bundlerRouter)

// ── Public read-only JSON-RPC proxy (Web / App; server holds sk_wallet_*) ──
// 浏览器与 APK 不能内置 key：POST /rpc/:chain（只读方法白名单见 routes/rpc.ts）。
app.use('/rpc', rpcRouter)

// Agent sync (public, for cron)
// 除全量/白名单同步外，附带一次按行 owner 对账（修复停机窗口、白名单外 id 的归属滞后）。
app.post('/api/v1/agents-sync', async (_req, res, next) => {
  try {
    const { syncAgents, reconcileAllAgentOwners } = await import('./services/agent-indexer')
    const result = await syncAgents()
    const ownerReconcile = await reconcileAllAgentOwners()
    res.json({ success: true, ...result, ownerReconcile })
  } catch (err: any) {
    next(err)
  }
})

// ── Protected routes (auth + rate-limit only on known paths) ─────────────

// Known protected API path prefixes (anything else under /api/v1 returns 404)
const PROTECTED_PREFIXES = ['/chat/completions', '/tenant/', '/agent/', '/traces/', '/auth/api-key', '/sessions', '/tasks', '/schedules', '/billing/', '/agents/central']

app.use('/api/v1', (req, _res, next) => {
  if (PROTECTED_PREFIXES.some(p => req.path.startsWith(p))) {
    next()
  } else {
    // Path is not a known API route → 404, skip auth middleware
    _res.status(404).json({ error: 'Not found' })
  }
})

const api = express.Router()
api.use(apiKeyAuth)          // X-Api-Key alternative auth (passes through if no header)
api.use(authMiddleware)
api.use(tenantRateLimiter)

api.get('/auth/api-key', getApiKey)

api.use(chatRouter)
api.use('/tenant', tenantRouter)
// /chat/history deprecated — use conversation-service instead
api.use('/agent', agentRunsRouter)
api.use('/traces', tracesRouter)
// Chat sessions + parallel tasks (proxied to conversation-service).
// Router declares full paths (/sessions..., /tasks...) so mount at root.
api.use('/', chatTasksRouter)
// User scheduled tasks (R10) — triggers chat tasks automatically.
api.use('/schedules', schedulesRouter)
// ERC-4337 auto-renew (t9): enable/confirm/disable/status for on-chain subscriptions.
api.use('/billing', autoRenewRouter)

app.use('/api/v1', api)

// ── 404 handler ───────────────────────────────────────────────────────────

app.use((_req, res) => {
  if (!res.headersSent) {
    res.status(404).json({ error: 'Not found' })
  }
})

// ── Error handler ─────────────────────────────────────────────────────────

app.use(globalErrorHandler)

// ── Graceful shutdown ──────────────────────────────────────────────────────
// pm2 sends SIGINT (stop/restart) and SIGTERM (kill). Stop the background
// workers and release the Postgres pool so restarts are clean.
function shutdown(signal: string): void {
  console.log(`[Actora Gateway] ${signal} received — shutting down`)
  Promise.allSettled([
    stopBackgroundJobs(),
    Promise.resolve(stopAgentDiscovery()),
    Promise.resolve(stopReputationMirror()),
    closePool(),
  ]).finally(() => process.exit(0))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

// ── Start ─────────────────────────────────────────────────────────────────

// P1.3：链槽缺项启动即报错。缺 SubscriptionManager / chainId / RPC 的链会在运行期
// 表现为「订阅判无权限」或 409，与配置错误难以区分，因此拒绝启动并列出全部缺项。
const chainSlotProblems = validateChainSlots()
if (chainSlotProblems.length > 0) {
  console.error('[Actora Gateway] invalid chain slots — refusing to start:')
  for (const problem of chainSlotProblems) console.error(`  - ${problem}`)
  process.exit(1)
}

app.listen(config.port, config.host, () => {
  console.log(`[Actora Gateway] Running on ${config.host}:${config.port}`)
  console.log(`[Actora Gateway] Mode: ${config.nodeEnv}`)

  // 托管 payload 密钥：未配置主密钥时能力整体禁用（申领/导出返回 503）。
  // 在启动即告警，避免到第一个请求才发现（旧密文仍可解封，前提是 KEK 在册）。
  if (!config.payloadKeyKek) {
    console.warn(
      '[Actora Gateway] PAYLOAD_KEY_KEK is not set — hosted payload keys are disabled ' +
        '(POST /api/v1/agents/payload-keys will return 503).'
    )
  }

  // Start all process-lifetime background workers/timers (see services/background-jobs.ts)
  startBackgroundJobs()

  // ERC-8004 外部 agent 发现器 + canonical 信誉索引器（P2.1 / P3.4）。
  // 均在内部吞异常、interval 可配 0 关闭；启动失败不影响网关主流程。
  try {
    startAgentDiscovery()
  } catch (err: any) {
    console.error('[Actora Gateway] agent discovery failed to start:', err?.message)
  }
  try {
    startReputationIndexer()
  } catch (err: any) {
    console.error('[Actora Gateway] reputation indexer failed to start:', err?.message)
  }
  // P4.3：Oracle → canonical 信誉镜像补偿（REPUTATION_MIRROR_INTERVAL_SEC=0 关闭）。
  try {
    startReputationMirror()
  } catch (err: any) {
    console.error('[Actora Gateway] reputation mirror failed to start:', err?.message)
  }
  // Keel chain-rpc 配额可观测（KEEL_STATUS_POLL_INTERVAL_SEC=0 关闭）。
  try {
    startKeelStatusMonitor()
  } catch (err: any) {
    console.error('[Actora Gateway] keel status monitor failed to start:', err?.message)
  }
})
