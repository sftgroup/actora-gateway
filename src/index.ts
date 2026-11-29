// ---------------------------------------------------------------------------
// Actora Gateway — Entry Point
// ---------------------------------------------------------------------------

import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { config } from './config'
import { getPool, closePool } from './lib/db'
import { CHAINS, getProvider, validateChainSlots, warnIfPublicGatewayRpc } from './services/chain-config'
import { getChallenge, verifyChallenge, authMiddleware, getApiKey, apiKeyAuth } from './middleware/auth'
import { tenantRateLimiter } from './middleware/rate-limiter'
import { globalErrorHandler } from './middleware/error-handler'
import { accessLog } from './middleware/access-log'
import { startMetricsReporter } from './lib/metrics'
import tenantRouter from './routes/tenant'
// historyRouter deprecated — conversation management moved to conversation-service microservice
import { wellKnownRouter, oauthRouter } from './routes/oauth'
import { createU1Proxy, createU2Proxy, createU3Proxy } from './proxy/u3-proxy'
import adminRouter from './routes/admin'
import rpcRouter from './routes/rpc'
import { startBackgroundJobs, stopBackgroundJobs } from './services/background-jobs'
import { startReputationIndexer } from './services/reputation-indexer'
import { startReputationMirror, stopReputationMirror } from './services/reputation-mirror'
import { bindA2APaymentLogPort, bindAgentAccessPort, bindDelegationAccessPort, bindEntitlementPort, bindPaymentAccessPort, bindReceiptsPort, bindReputationChainPort, bindSubscriptionAccessPort } from './shared/contracts'
import { agentAccessPort } from './services/agent-access'
import { entitlementPort } from './services/entitlements'
import { a2aPaymentLogPort } from './services/a2a-pay-log'
import { delegationAccessPort } from './services/delegation-payment'
import { paymentAccessPort } from './services/payments'
import { receiptsPort } from './services/receipts'
import { reputationChainPort } from './services/reputation-chain'
import { subscriptionAccessPort } from './services/subscription-access'
import { getSharedBlockNumber } from './services/block-head-cache'

const app = express()

// P4-2：是否由独立进程 actora-u2 承载 U2（G3+G5）。与 gateway/ecosystem.config.js
// 的 P4_ENABLE_UNITS 解析口径一致；用于 U2 守护进程互斥（禁止壳与 U2 双跑）。
const u2UnitEnabled = String(process.env.P4_ENABLE_UNITS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)
  .includes('u2')

// P6-2d / R1：U2 守护双跑防护。切流后 U2 拆为 actora-g3(:3092) + actora-g5(:3095)，
// a2a/schedule/webhooks/reputation 守护由 g3/g5 进程承载。只要 U2_SPLIT=1 或
// P6_ENABLE_UNITS 启用 g3/g5，壳层就不得再启动 U2 守护（禁止双跑，见 P6_TASKS §6 R1）。
const p6GroupsEnabled = String(process.env.P6_ENABLE_UNITS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)
const u2WorkersExternal =
  u2UnitEnabled ||
  config.u2Split ||
  p6GroupsEnabled.includes('g3') ||
  p6GroupsEnabled.includes('g5')

// 网关只经 nginx（443）反代，8080 未对外放行；信任一跳代理才能拿到真实客户端 IP。
// 不设的话 express-rate-limit 会把所有请求都当成 127.0.0.1，按 IP 限流（/rpc/:chain）
// 退化成全局限流，并持续向 err.log 打 ERR_ERL_UNEXPECTED_X_FORWARDED_FOR。
app.set('trust proxy', 1)

// ── 可观测性 P1（issue #87）：请求级 access log ────────────────────────────
// 尽早挂载，确保 requestId 在进入任何路由/代理前生成并回写（代理据此透传下游，
// 与 U1/U2/U3 侧 P0 失败行同源串联）；同时覆盖限流等中间件产生的 429/5xx。
app.use(accessLog)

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

// ── 组合根：跨域端口装配 ──────────────────────────────────────────────────
// 必须在挂载任何路由前完成：G4 侧经 shared/contracts 取端口，未绑定即抛错
// （fail-closed）。实现留在 Owner 组进程内，这里只做注入。
// P5-1 可达性台账（2026-11-28 收尾，跨组会签 issue #101，方案甲）：
//  · 生产拓扑 P4_ENABLE_UNITS=u1,u2：U0 本地挂载仅 tenant/admin/oauth/rpc，
//    全部 0 处 *Port() 读取（tenant 经 callU1Tenant 转发 U1；admin 经
//    platform/services/tenant-store + chain-data-reader；oauth/rpc 无）；且 U0
//    已不再 import routes/internal-payments（P5-2 迁 U1，仅 entries/u1.ts 引用）。
//  · 回滚态（P4_ENABLE_UNITS 不含 u2，见本文件启动段）：U0 启动 a2a-worker /
//    schedule-daemon / webhooks / reputation-{buckets,indexer,mirror}，其传递闭包
//    读取 8 项端口：
//      直接读取 5 项 —— agentAccess / delegationAccess / a2aPaymentLog /
//        receipts / reputationChain（常驻绑定）；
//      间接读取 3 项 —— entitlement（agent-access、receipts）、subscriptionAccess
//        （receipts）、paymentAccess（subscription-access）；仅回滚态绑定（见
//        启动段 else 分支），生产态不装配（fail-closed）。
//  · 其余 18 项（agentPayee / agentAuthorization / tokenBilling / tenantQuota /
//    keelGate / agentPayGate / freeQuota / tenantPayee / subscriptionQuote /
//    webhooks / agentReputation / fiatWebhook / tenantAlerts / claimCodes /
//    paymentsBridge / paymentSettlements / usage / agentOwnerLlm）两闭包均无
//    读取，已于 P5-1 随会签删除。

bindA2APaymentLogPort(a2aPaymentLogPort)
bindAgentAccessPort(agentAccessPort)
bindDelegationAccessPort(delegationAccessPort)
bindReceiptsPort(receiptsPort)
bindReputationChainPort(reputationChainPort)

// ── Health check ──────────────────────────────────────────────────────────

/**
 * U1（actora-u1）健康快照里壳层需要聚合的字段（keel + idemStore）。
 * 逻辑放在装配层（不新增 platform/ 到 G4 服务的 import，避免跨域边漂移）；U1
 * 不可达 / 超时 / 解析失败一律返回 null，且不参与本接口 200/503 判定。
 *
 * P5-2：G4 支付写端点与其幂等存储（Redis）随 internal-payments 迁入 U1，
 * idemStore 健康由 U1 /health 提供，壳层随 keel 一并聚合（同一请求，无额外往返）。
 */
async function fetchU1Services(): Promise<{
  keel: Record<string, unknown> | null
  idemStore: Record<string, unknown> | null
} | null> {
  try {
    const res = await fetch(`${config.u1ProxyUrl}/health`, {
      signal: AbortSignal.timeout(2000),
    })
    const body = (await res.json()) as {
      services?: {
        keel?: Record<string, unknown> | null
        idemStore?: Record<string, unknown> | null
      }
    }
    if (!body?.services) return null
    return {
      keel: body.services.keel ?? null,
      idemStore: body.services.idemStore ?? null,
    }
  } catch {
    return null
  }
}

// 链读数据新鲜度：`lastSyncAt` 超过阈值即视为陈旧。B2「直读官方栈」与 grant 运行证据
// 都依赖索引新鲜度，陈旧时健康检查必须显式降级（而非仅静默返回旧数据）。
const SYNC_STALE_HOURS = 24
// 仅在健康状态迁移时打日志（双 worker 各记一次），避免高频轮询刷屏。
let lastHealthSignature: string | null = null

app.get('/api/v1/health', async (_req, res) => {
  const services: Record<string, string | number | null | string[] | Record<string, unknown>> = {
    chain: 'disconnected',
    database: 'disconnected',
    lastSyncAt: null,
    syncLagHours: null,
    syncedAgentCount: 0,
  }

  // 链探针必须限时：Keel RPC 触发 429 时 ethers 会自行退避重试，健康检查会被拖到超时
  // （2026-11-08 实测 >30s 无响应）。超时按 disconnected 上报，保证探针本身可用。
  const [block, poolResult, u1Result] = await Promise.allSettled([
    Promise.race([
      // 走跨进程共享块高缓存（Redis），避免健康检查重复请求 eth_blockNumber。
      getSharedBlockNumber('bsc', async () => Number(await getProvider('bsc').getBlockNumber())),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('chain probe timeout')), 3000)
      ),
    ]),
    getPool().query('SELECT COUNT(*) AS total, MAX(synced_at) AS last_sync FROM agents'),
    fetchU1Services(),
  ])

  if (block.status === 'fulfilled') services.chain = 'connected'
  if (poolResult.status === 'fulfilled') {
    services.database = 'connected'
    const row = poolResult.value.rows[0] ?? {}
    services.syncedAgentCount = Number(row.total ?? 0)
    const lastSync = row.last_sync as Date | null
    services.lastSyncAt = lastSync?.toISOString?.() ?? null
    if (lastSync) {
      services.syncLagHours = Math.round((Date.now() - lastSync.getTime()) / 3_600_000 * 10) / 10
    }
  }
  const u1 = u1Result.status === 'fulfilled' ? u1Result.value : null
  services.keel = u1?.keel ?? null
  // G4 支付写端点及其幂等去重（Redis）自 P5-2 起归属 U1；idemStore 健康由 U1
  // /health 提供并在壳层聚合（同一 U1 请求，随 keel 一并取回）。
  // redis = 正常；memory = 单实例降级；unavailable = 写端点会 503；U1 不可达 = null。
  services.idemStore = u1?.idemStore ?? null

  const reasons: string[] = []
  if (services.chain === 'disconnected') reasons.push('chain_disconnected')
  if (services.database === 'disconnected') reasons.push('database_disconnected')
  if (typeof services.syncLagHours === 'number' && services.syncLagHours > SYNC_STALE_HOURS) {
    reasons.push('chain_sync_stale')
  }
  services.reasons = reasons
  const degraded = reasons.length > 0

  const signature = [...reasons].sort().join(',') || 'ok'
  if (signature !== lastHealthSignature) {
    lastHealthSignature = signature
    if (degraded) {
      const lag = typeof services.syncLagHours === 'number' ? `, syncLagHours=${services.syncLagHours}` : ''
      console.warn(`[Actora Gateway] health degraded: ${reasons.join(', ')}${lag}`)
    } else {
      console.log('[Actora Gateway] health recovered: ok')
    }
  }

  res.status(degraded ? 503 : 200).json({ status: degraded ? 'degraded' : 'ok', services, time: new Date().toISOString() })
})

// ── OAuth 2.0 authorization server (directory MCP clients) ────────────────
// OAUTH_ENABLED 未开启时整组路由不挂载（含 .well-known），退化为 404。

if (config.oauthEnabled) {
  app.use(wellKnownRouter)
  app.use(oauthRouter)
}

// ── MCP endpoint (public JSON-RPC 2.0) ────────────────────────────────────
// /mcp/agent（G2）现由 actora-u1 提供，必须先于 /mcp 匹配；/mcp 与 /api/v1/chain
// 固定代理到 actora-u3(:3093)。主站不再保留本地 MCP/链上/Agent-MCP 路由，
// 回滚 = 回退网关版本。SSE 经通用代理（首字节超时，响应开始后解除）。

const u3Proxy = createU3Proxy({
  target: config.u3ProxyUrl,
  timeoutMs: config.u3ProxyTimeoutMs,
})
const u1Proxy = createU1Proxy({
  target: config.u1ProxyUrl,
  timeoutMs: config.u1ProxyTimeoutMs,
})
const u2Proxy = createU2Proxy({
  target: config.u2ProxyUrl,
  timeoutMs: config.u2ProxyTimeoutMs,
})

// ── P6-1c：G4 前缀的拆分目标 ───────────────────────────────────────────────
// U1_SPLIT=1（g2/g4 独立进程）时 G4 前缀代理到 actora-g4 (:3094)；默认关，
// 仍落 actora-u1 (:3091)，与历史零差异。G2 前缀始终走 u1Proxy（:3091，拆分后
// 即为 actora-g2）；G3/G5 见下方 P6-2c 分流（默认走 u2Proxy）。
const g4Proxy = createU1Proxy({
  target: config.g4ProxyUrl,
  timeoutMs: config.g4ProxyTimeoutMs,
})
const g4Target = config.u1Split ? g4Proxy : u1Proxy

// ── P6-2c：G3/G5 前缀的拆分目标 ─────────────────────────────────────────────
// U2_SPLIT=1（g3/g5 独立进程）时 G3 前缀代理到 actora-g3 (:3092)、G5 前缀代理到
// actora-g5 (:3095)；默认关，两者均等于 u2Proxy (:3092，actora-u2)，与历史零差异。
// 回滚 = U2_SPLIT=0（立即回落 u2Proxy）。
const g3Proxy = createU2Proxy({
  target: config.g3ProxyUrl,
  timeoutMs: config.g3ProxyTimeoutMs,
})
const g5Proxy = createU2Proxy({
  target: config.g5ProxyUrl,
  timeoutMs: config.g5ProxyTimeoutMs,
})
const g3Target = config.u2Split ? g3Proxy : u2Proxy
const g5Target = config.u2Split ? g5Proxy : u2Proxy

app.use('/mcp/agent', u1Proxy)  // Agent-specific MCP → U1 (must be before /mcp)
app.use('/mcp', u3Proxy)

// ── Admin API (protected by admin key, not wallet auth) ──────────────────
// G4 的 admin 子路由（revenue/payments/channels/deposits/entitlements）随 G4 迁移并
// 自注册；壳层按子前缀透明代理到 g4Target（U1_SPLIT=1 时 :3094，否则 :3091）。
// G3 的 runs（调用流水）归 G3，必须先于本地 adminRouter 命中
// （已从 admin.ts 删除 runsRouter 挂载）。其余 admin 路由（G1 自有 + partners 聚合）
// 留在本地 adminRouter。

app.use('/api/v1/admin/revenue', g4Target)
app.use('/api/v1/admin/payments', g4Target)
app.use('/api/v1/admin/channels', g4Target)
app.use('/api/v1/admin/deposits', g4Target)
app.use('/api/v1/admin/entitlements', g4Target)
app.use('/api/v1/admin/runs', g3Target)
app.use('/api/v1/admin', adminRouter)

// ── Auth routes (public) ──────────────────────────────────────────────────

app.get('/api/v1/auth/challenge', getChallenge)
app.post('/api/v1/auth/verify', verifyChallenge)

// ── Agents / 沙盒 / 试用（G2）→ actora-u1 ─────────────────────────────────
// 除单次调用（G3 agent-call，`/:id/call`）外，`/api/v1/agents` 及其子路径
// （central / payload-keys / payout / agent-mcp-test）、`/api/v1/sandbox`、
// `/api/v1/trial`、`/api/v1/agents-sync` 全部随 U1 迁移并透明代理。
// G3 的单次调用是方法级例外：只有 POST 归 G3，其余方法仍落到 u1Proxy。
// 必须先于 `/api/v1/agents` 的 u1Proxy 挂载。
app.post('/api/v1/agents/:id/call', g3Target)
app.use('/api/v1/agents', u1Proxy)
app.use('/api/v1/sandbox', u1Proxy)
app.use('/api/v1/trial', u1Proxy)
app.use('/api/v1/agents-sync', u1Proxy)

// ── Real-time Chain Data API (public, SDK-based live on-chain reads) ───────
// 归 U3：与 /mcp 共用同一个 proxy 实例（保留 originalUrl 前缀）。

app.use('/api/v1/chain', u3Proxy)

// ── G4 支付与计费（公开前缀）→ g4Target ──────────────────────────────────
// channel / fiat / x402 / payment / payments / packs / claims 全部随 G4 迁移；
// U1_SPLIT=1 时 :3094（actora-g4），否则 :3091（actora-u1），与历史零差异。
app.use('/api/v1/channel', g4Target)
app.use('/api/v1/fiat', g4Target)
app.use('/api/v1/x402', g4Target)
app.use('/api/v1/payment', g4Target)
app.use('/api/v1/payments', g4Target)
app.use('/api/v1/packs', g4Target)
app.use('/api/v1/claims', g4Target)

// ── legacy 内部入口（/api/v1/internal/*）──────────────────────────────────
// G2 orchestrate → u1Proxy（:3091，拆分后即 actora-g2）；G4 quota-check → g4Target
// （拆分 :3094）；其余 /api/v1/internal（G3 task-billing）归 G3（拆分 :3092）。
// 更具体前缀必须先于通配前缀挂载。
app.use('/api/v1/internal/orchestrate', u1Proxy)
app.use('/api/v1/internal/quota-check', g4Target)
app.use('/api/v1/internal', g3Target)

// ── G3 内部契约（/internal/v1/llm、/internal/v1/usage）→ actora-g3 ───────
// 各 router 自带 internalGuard，见 routes/internal-guard.ts。
app.use('/internal/v1/llm', g3Target)
app.use('/internal/v1/usage', g3Target)

// ── G5 内部契约（/internal/v1/receipts、/internal/v1/reputation）→ actora-g5
app.use('/internal/v1/receipts', g5Target)
app.use('/internal/v1/reputation', g5Target)

// ── G2 内部只读契约（U3 经 HTTP 权威判定准入）→ actora-u1 ─────────────────
// 模块级端点 agent-access / subscription-access / free-agent，及注册表专用路径
// /agents/*。按更具体前缀代理，必须排在 /internal/v1 的 G4 本地契约之前。
app.use('/internal/v1/agent-access', u1Proxy)
app.use('/internal/v1/subscription-access', u1Proxy)
app.use('/internal/v1/free-agent', u1Proxy)
app.use('/internal/v1/agents', u1Proxy)
// P6-1b：G2 领取码远程契约（U1 内 G4 与后续 U2 的 fiat-webhook 经壳层访问）。
app.use('/internal/v1/claim-codes', u1Proxy)

// ── /internal/v1 支付与计费契约（G4）→ g4Target ──────────────────────────
// P5-2：internal-payments 由 U0 本地迁至 G4（同一 router / 门禁 / 错误体 / 幂等
// 语义，14 端点逐字段等价）。壳层按本 router 的 OWNED_PREFIXES 逐前缀透明代理到
// g4Target（U1_SPLIT=1 时 :3094，否则 :3091），保留 originalUrl；U0 不再本地处理
// 这些前缀，U0 与目标进程不得同时处理同一前缀。
// 门禁与错误体见 docs/INTERNAL_API.md；写端点要求 Idempotency-Key（回退 X-Request-Id）。
app.use('/internal/v1/x402', g4Target)
app.use('/internal/v1/pay', g4Target)
app.use('/internal/v1/quota', g4Target)
app.use('/internal/v1/credits', g4Target)

// ── Skills Marketplace (mixed: GET public, POST/PUT/DELETE protected) ──────
// 随 U1 迁移，壳层透明代理。

app.use('/api/v1/skills', u1Proxy)

// ── A2A 任务结果（G3）/ ERC-8004 声誉与回执（G5）──────────────────────────
// a2a 归 G3 → g3Target；reputation-lens / reputation / proofs / validation /
// receipts / webhooks 归 G5 → g5Target。壳层透明代理（各端点鉴权口径不变）。
app.use('/api/v1/a2a', g3Target)
app.use('/api/v1/agent-claims', u1Proxy)
app.use('/api/v1/agent-listings', u1Proxy)
app.use('/api/v1/reputation-lens', g5Target)
app.use('/api/v1/reputation', g5Target)
app.use('/api/v1/proofs', g5Target)
app.use('/api/v1/validation', g5Target)
app.use('/api/v1/receipts', g5Target)
// #24 `/api/v1/webhooks/keel` 幽灵规则：不实现不代理，显式 404（避免落到 G5 的
// /api/v1/webhooks 后返回 401）。
app.use('/api/v1/webhooks/keel', (_req, res) => {
  res.status(404).json({ error: 'Not found' })
})
app.use('/api/v1/webhooks', g5Target)

// ── Standard ERC-4337 Bundler RPC proxy (public; server holds sk_wallet_*) ─
// 随 U1 迁移（G4），壳层透明代理到 actora-u1；方法白名单见 routes/bundler.ts。
app.use('/bundler', g4Target)

// ── Public read-only JSON-RPC proxy (Web / App; server holds sk_wallet_*) ──
// 浏览器与 APK 不能内置 key：POST /rpc/:chain（只读方法白名单见 routes/rpc.ts）。
app.use('/rpc', rpcRouter)

// Agent sync (public, for cron) 已随 U1 迁移：/api/v1/agents-sync 由上方 u1Proxy 透明代理。

// ── Protected routes (auth + rate-limit only on known paths) ─────────────

// Known protected API path prefixes (anything else under /api/v1 returns 404)
const PROTECTED_PREFIXES = ['/chat/completions', '/tenant/', '/agent/', '/traces/', '/auth/api-key', '/sessions', '/tasks', '/schedules', '/agents/central']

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

api.use('/tenant', tenantRouter)
// ── G3 根区块：chat/completions、sessions、tasks、agent、traces、schedules
// 决策 A1：壳层保留 apiKeyAuth + authMiddleware + tenantRateLimiter（上方已施加），
// 由 G3 只重跑前两个鉴权中间件。这里按 G3 实际叶子前缀挂代理（长前缀优先）。
api.use('/chat/completions', g3Target)
api.use('/agent', g3Target)
api.use('/traces', g3Target)
api.use('/sessions', g3Target)
api.use('/tasks', g3Target)
api.use('/schedules', g3Target)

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

// 可观测性 P1：[metrics] 周期汇总停止函数（listen 回调内赋值）。
let stopMetricsReporter: () => void = () => {}

function shutdown(signal: string): void {
  console.log(`[Actora Gateway] ${signal} received — shutting down`)
  stopMetricsReporter()
  Promise.allSettled([
    stopBackgroundJobs(),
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

// P0-3：同机读链绕公网网关只告警（地址切换是 .env 变更，不阻断启动）。
warnIfPublicGatewayRpc()

// G4：生产禁止用进程内存兜底幂等。cluster 多 worker 下各 worker 内存互不可见，
// 静默开启会让「同键重试」落到另一 worker 造成二次结算/扣款，因此启动即拒绝。
if (config.nodeEnv === 'production' && config.internalIdemAllowMemory) {
  console.error(
    '[Actora Gateway] FATAL: INTERNAL_IDEM_ALLOW_MEMORY=1 is not allowed in production ' +
      '(payment idempotency would be per-worker). Configure a shared REDIS_URL instead.',
  )
  process.exit(1)
}

app.listen(config.port, config.host, () => {
  console.log(`[Actora Gateway] Running on ${config.host}:${config.port}`)
  console.log(`[Actora Gateway] Mode: ${config.nodeEnv}`)

  // 可观测性 P1（issue #87）：启动 [metrics] 周期汇总（METRICS_INTERVAL_SEC，0 关闭）。
  // 每个 worker 独立计数/输出；窗口取走即清零，跨窗口累计由外部逐行相加。
  stopMetricsReporter = startMetricsReporter(config.metricsIntervalSec)

  // 托管 payload 密钥：未配置主密钥时能力整体禁用（申领/导出返回 503）。
  // 在启动即告警，避免到第一个请求才发现（旧密文仍可解封，前提是 KEK 在册）。
  if (!config.payloadKeyKek) {
    console.warn(
      '[Actora Gateway] PAYLOAD_KEY_KEK is not set — hosted payload keys are disabled ' +
        '(POST /api/v1/agents/payload-keys will return 503).'
    )
  }

  // G4 支付幂等告警（非 redis 形态）随 internal-payments 迁至 U1，见 entries/u1.ts
  // 启动段；壳层不再本地运行支付写端点。

  // P4-2 / P6-2d：U2 守护互斥。P4_ENABLE_UNITS 含 u2、或 U2_SPLIT=1、或
  // P6_ENABLE_UNITS 启用 g3/g5 时，a2a-worker / schedule-daemon / webhooks /
  // reputation-{buckets,indexer,mirror} 由对应独立进程承载，壳层不再启动（禁止双跑）；
  // 全部不满足（回滚态）时才恢复在壳内启动。判据见 P6_TASKS §6 R1。
  if (u2WorkersExternal) {
    console.log(
      '[Actora Gateway] U2 background workers delegated to g3/g5 (U2_SPLIT=1 or ' +
        'P6_ENABLE_UNITS includes g3|g5 or P4_ENABLE_UNITS includes u2)',
    )
  } else {
    // P5-1 方案甲：回滚态闭包的间接读取依赖（entitlement / subscriptionAccess /
    // paymentAccess）仅在壳内承载 U2 守护时装配；生产态不绑定（fail-closed）。
    // 必须先于下方守护进程启动（先 bind 后 start）。
    bindEntitlementPort(entitlementPort)
    bindPaymentAccessPort(paymentAccessPort)
    bindSubscriptionAccessPort(subscriptionAccessPort)

    // Start all process-lifetime background workers/timers (see services/background-jobs.ts)
    // P4-1 起 U0 只保留 U2 侧守护（a2a-worker / schedule-daemon / webhooks / reputation-buckets）；
    // U1 的 14 个守护进程随 G2/G4 迁入 entries/u1.ts 的 startJobs()。
    startBackgroundJobs()

    // ERC-8004 canonical 信誉索引器 + Oracle → canonical 信誉镜像补偿（P3.4 / P4.3，U2/G5）。
    // 均在内部吞异常、interval 可配 0 关闭；启动失败不影响网关主流程。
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
  }
})
