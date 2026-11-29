// ---------------------------------------------------------------------------
// Actora U1 — 独立组合根（G2 Agent 身份与市场 + G4 支付与计费）
// ---------------------------------------------------------------------------
// 只装配 U1 拥有的对外前缀与内部契约，供 actora-u1 (:3091) 独立构建 / 部署 /
// 重启 / 回滚。主站（U0 壳）保留同名前缀的透明代理（proxy/u3-proxy.ts 的
// createU1Proxy），回滚只需切回 actora-u1 的 current 并重启该进程。
//
// 归属见 docs/ROUTE_OWNERSHIP.md #8–#25（U1 18 条前缀）；本进程不挂载 G1 自有
// 路由（tenant 的 G4 分支改经 /internal/v1/tenant 由本进程实现）、不挂载 U2/U3。
// ---------------------------------------------------------------------------

import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { config } from '../config'
import { getPool, closePool } from '../lib/db'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { adminAuth } from '../middleware/adminAuth'
import { globalErrorHandler } from '../middleware/error-handler'
import { internalGuard } from '../routes/internal-guard'

// ── G2 路由 ──────────────────────────────────────────────────────────────
import agentsRouter from '../routes/agents'
import agentPublishRouter from '../routes/agent-publish'
import planPricesRouter from '../routes/plan-prices'
import agentsCentralRouter from '../routes/agents-central'
import agentPayloadKeysRouter from '../routes/agent-payload-keys'
import agentPayoutRouter from '../routes/agent-payout'
import agentMcpTestRouter from '../routes/agent-mcp-test'
import agentMcpRouter from '../routes/agent-mcp'
import sandboxRouter from '../routes/sandbox'
import trialRouter from '../routes/trial'
import skillsRouter from '../routes/skills'
import agentClaimsRouter from '../routes/agent-claims'
import agentListingsRouter from '../routes/agent-listings'

// ── 健康快照（G2 keel-status，随 U1 迁移）──────────────────────────────────
import { getKeelStatusSnapshot } from '../services/keel-status'

// ── G4 路由 ──────────────────────────────────────────────────────────────
import channelRouter from '../routes/channel'
import fiatRouter from '../routes/fiat'
import x402Router from '../routes/x402'
import paymentRouter from '../routes/payment'
import paymentsRouter from '../routes/payments'
import packsRouter from '../routes/packs'
import claimsRouter from '../routes/claims'
import bundlerRouter from '../routes/bundler'
import financeRouter from '../routes/admin-finance'
import depositsRouter from '../routes/admin-deposits'
import entitlementsRouter from '../routes/admin-entitlements'
import internalTenantRouter from '../routes/internal-tenant'
// P5-2：G4 支付/额度/计费内部契约（x402/pay/quota/credits）自 U0 迁入，由本进程承接。
import internalPaymentsRouter, { idemStoreStatus } from '../routes/internal-payments'
// P4-2：G2 模块级准入端点与 legacy 内部入口随 U1 承接（壳层按前缀代理）。
import internalAgentAccessRouter from '../routes/internal-agent-access'
import internalOrchestrateRouter from '../routes/internal-orchestrate'
import internalQuotaRouter from '../routes/internal-quota'
// P6-1b：G2 领取码远程契约（供 U1 内 G4 与后续 U2 经 HTTP 调用）。
import internalClaimCodesRouter from '../routes/internal-claim-codes'

// ── 跨域端口装配（与主站同源，见 index.ts）──────────────────────────────
import { bindA2APaymentLogPort, bindAgentAccessPort, bindAgentAuthorizationPort, bindAgentOwnerLlmPort, bindAgentPayGatePort, bindAgentPayeePort, bindAgentReputationPort, bindClaimCodesPort, bindDelegationAccessPort, bindEntitlementPort, bindFiatWebhookPort, bindFreeQuotaPort, bindKeelGatePort, bindPaymentAccessPort, bindPaymentSettlementsPort, bindPaymentsBridgePort, bindReceiptsPort, bindReputationChainPort, bindSubscriptionAccessPort, bindSubscriptionQuotePort, bindTenantAlertsPort, bindTenantPayeePort, bindTenantQuotaPort, bindTokenBillingPort, bindUsagePort, bindWebhooksPort } from '../shared/contracts'
import { agentPayeePort } from '../services/agent-payout'
import { agentAccessPort } from '../services/agent-access'
import { agentAuthorizationPort } from '../services/agent-authorization'
import { tokenBillingPort } from '../services/token-credits'
import { tenantQuotaPort } from '../services/tenant-quota'
import { entitlementPort } from '../services/entitlements'
import { a2aPaymentLogPort } from '../services/a2a-pay-log'
import { delegationAccessPort } from '../services/delegation-payment'
import { keelGatePort } from '../services/keel-x402'
import { agentPayGatePort } from '../services/agent-access-pay'
import { freeQuotaPort } from '../services/free-quota'
import { paymentAccessPort } from '../services/payments'
import { tenantPayeePort } from '../services/x402-payee'
import { subscriptionQuotePort } from '../services/x402-subscription'
import { receiptsPort } from '../services/receipts'
import { reputationChainPort } from '../services/reputation-chain'
import { webhooksPort } from '../services/webhooks'
import { agentReputationPort } from '../services/reputation-buckets'
import { fiatWebhookPort } from '../services/fiat-webhook'
import { tenantAlertsPort } from '../services/user-alerts'
import { subscriptionAccessPort } from '../services/subscription-access'
import { claimCodesPort } from '../services/claim-codes'
import { paymentsBridgePort } from '../services/payments-bridge'
import { paymentSettlementsPort } from '../services/payment-settlements'
import { usagePort } from '../services/usage'
import { agentOwnerLlmPort } from '../services/agent-owner-llm'

import { startJobs, stopJobs } from './u1-jobs'
import {
  U1_CONTRACT_VERSION,
  U1_REMOTE_ENDPOINT_COUNT,
  claimCodesRemotePort,
  internalToken,
  remoteCallsEnabled,
  upstreamBaseUrl,
} from './u1-http-clients'

// ── fail-closed 启动检查 ──────────────────────────────────────────────────
// 1) 远程调用模式下没有内部令牌会静默 502 / 401，启动即失败以便更早暴露。
if (remoteCallsEnabled() && !internalToken()) {
  console.error(
    '[Actora U1] U1_REMOTE_CALLS=1 但内部令牌为空' +
      '（U1_INTERNAL_TOKEN / INTERNAL_API_TOKEN / ORCHESTRATE_TOKEN），拒绝启动',
  )
  process.exit(1)
}

// 2) 自指保护 + 基址合法性：GATEWAY_INTERNAL_URL 若指向本进程端口，跨域 HTTP
//    调用会打到 U1 自身（3091 不提供主站 tenant/admin 等），属于隐性全故障。
if (process.env.GATEWAY_INTERNAL_URL) {
  const selfPort = String(config.port)
  let upstreamPort = ''
  try {
    const parsed = new URL(process.env.GATEWAY_INTERNAL_URL)
    upstreamPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  } catch {
    console.error(
      `[Actora U1] GATEWAY_INTERNAL_URL 不是合法 URL：${process.env.GATEWAY_INTERNAL_URL}，拒绝启动`,
    )
    process.exit(1)
  }
  if (upstreamPort === selfPort) {
    console.error(
      `[Actora U1] GATEWAY_INTERNAL_URL 指向自身端口 ${selfPort}` +
        '（应指向主站，如 http://127.0.0.1:3090），拒绝启动',
    )
    process.exit(1)
  }
}

// 3) G4 支付幂等（P5-2 起写端点归属 U1）：生产禁止进程内存兜底。cluster 多 worker
//    下各 worker 内存互不可见，同键重试会落到另一 worker，造成二次结算/扣款。
if (config.nodeEnv === 'production' && config.internalIdemAllowMemory) {
  console.error(
    '[Actora U1] FATAL: INTERNAL_IDEM_ALLOW_MEMORY=1 is not allowed in production ' +
      '(payment idempotency would be per-worker). Configure a shared REDIS_URL instead.',
  )
  process.exit(1)
}

const app = express()

// 仅经 nginx / 本机反代访问，与主站保持一致的一跳信任。
app.set('trust proxy', 1)

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}))

const corsOrigin = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
  : '*'
app.use(cors({ origin: corsOrigin, credentials: true }))

app.use(rateLimit({
  windowMs: 60_000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
}))

app.use(express.json({
  limit: '1mb',
  verify: (req: any, _res, buf) => { req.rawBody = buf },
}))

// 与主站相同：畸形 JSON 返回 400 而不是 500。
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON in request body' })
  }
  next(err)
})

// ── 组合根：跨域端口装配（必须在挂载任何路由前完成）─────────────────────
bindAgentPayeePort(agentPayeePort)
bindAgentAccessPort(agentAccessPort)
bindAgentAuthorizationPort(agentAuthorizationPort)
bindTokenBillingPort(tokenBillingPort)
bindTenantQuotaPort(tenantQuotaPort)
bindEntitlementPort(entitlementPort)
bindA2APaymentLogPort(a2aPaymentLogPort)
bindDelegationAccessPort(delegationAccessPort)
bindKeelGatePort(keelGatePort)
bindAgentPayGatePort(agentPayGatePort)
bindFreeQuotaPort(freeQuotaPort)
bindPaymentAccessPort(paymentAccessPort)
bindTenantPayeePort(tenantPayeePort)
bindSubscriptionQuotePort(subscriptionQuotePort)
bindReceiptsPort(receiptsPort)
bindReputationChainPort(reputationChainPort)
bindWebhooksPort(webhooksPort)
bindAgentReputationPort(agentReputationPort)
bindFiatWebhookPort(fiatWebhookPort)
bindTenantAlertsPort(tenantAlertsPort)
bindSubscriptionAccessPort(subscriptionAccessPort)
bindClaimCodesPort(remoteCallsEnabled() ? claimCodesRemotePort : claimCodesPort)
bindPaymentsBridgePort(paymentsBridgePort)
bindPaymentSettlementsPort(paymentSettlementsPort)
bindUsagePort(usagePort)
bindAgentOwnerLlmPort(agentOwnerLlmPort)

// ── 进程探针：不参与对外 API 版本面（/healthz 兼容 CI 冒烟约定）──────────
app.get(['/health', '/healthz'], async (_req, res) => {
  let database = 'disconnected'
  try {
    await getPool().query('SELECT 1')
    database = 'connected'
  } catch {
    /* 探针失败按 disconnected 上报，避免拖垮健康检查 */
  }
  res.status(database === 'connected' ? 200 : 503).json({
    status: database === 'connected' ? 'ok' : 'degraded',
    process: 'actora-u1',
    remoteCalls: remoteCallsEnabled() ? 'http' : 'local',
    upstream: remoteCallsEnabled() ? upstreamBaseUrl() : null,
    endpoints: remoteCallsEnabled() ? U1_REMOTE_ENDPOINT_COUNT : 0,
    contractVersion: U1_CONTRACT_VERSION,
    services: { database, keel: getKeelStatusSnapshot(), idemStore: idemStoreStatus() },
    time: new Date().toISOString(),
  })
})

// ── /mcp/agent：Agent 专属 MCP（G2）──────────────────────────────────────
app.use('/mcp/agent', agentMcpRouter)

// ── /api/v1/admin 的 G4 子路由（自注册）─────────────────────────────────
// adminAuth 由本进程在此施加（主站 admin 聚合已不再内嵌这三个 router）。
// 更具体的 /deposits、/entitlements 先挂载，再挂 finance 的 /revenue /payments /channels。
app.use('/api/v1/admin/deposits', adminAuth, depositsRouter)
app.use('/api/v1/admin/entitlements', adminAuth, entitlementsRouter)
app.use('/api/v1/admin', adminAuth, financeRouter)

// ── G2：Agents API（公开）───────────────────────────────────────────────
// planPrices / agentPublish 必须先于 central 的 apiKeyAuth 前缀中间件（线上实测）。
app.use('/api/v1/agents', planPricesRouter)
app.use('/api/v1/agents', agentPublishRouter)
app.use('/api/v1/agents/central', apiKeyAuth, authMiddleware, agentsCentralRouter)
app.use('/api/v1/sandbox', apiKeyAuth, authMiddleware, sandboxRouter)
app.use('/api/v1/trial', trialRouter)
app.use('/api/v1/agents/payload-keys', apiKeyAuth, authMiddleware, agentPayloadKeysRouter)
app.use('/api/v1/agents', agentPayoutRouter)
app.use('/api/v1/agents', agentMcpTestRouter)
app.use('/api/v1/agents', agentsRouter)

// Agent 同步（公开，供 cron）：全量/白名单同步 + 按行 owner 对账。
app.post('/api/v1/agents-sync', async (_req, res, next) => {
  try {
    const { syncAgents, reconcileAllAgentOwners } = await import('../services/agent-indexer')
    const result = await syncAgents()
    const ownerReconcile = await reconcileAllAgentOwners()
    res.json({ success: true, ...result, ownerReconcile })
  } catch (err: any) {
    next(err)
  }
})

// ── G2：技能市场 / 认领 / 上架 ──────────────────────────────────────────
app.use('/api/v1/skills', skillsRouter)
app.use('/api/v1/agent-claims', agentClaimsRouter)
app.use('/api/v1/agent-listings', agentListingsRouter)

// ── G4：支付与计费（公开）───────────────────────────────────────────────
app.use('/api/v1/channel', channelRouter)
app.use('/api/v1/fiat', fiatRouter)
app.use('/api/v1/x402', x402Router)
app.use('/api/v1/payment', paymentRouter)
app.use('/api/v1/payments', paymentsRouter)
app.use('/api/v1/packs', packsRouter)
app.use('/api/v1/claims', claimsRouter)
app.use('/bundler', bundlerRouter)

// ── G4：/internal/v1/tenant 内部契约（U0 壳跨单元调用）────────────────────
// 门禁 X-Internal-Token + X-Request-Id，契约见 docs/INTERNAL_API.md §6。
app.use('/internal/v1/tenant', internalGuard, internalTenantRouter)

// ── G2：/internal/v1/claim-codes 领取码内部契约（P6-1b）──────────────────
// router 内已 router.use(internalGuard)；须排在下方通用 /internal/v1 挂载之前。
app.use('/internal/v1/claim-codes', internalClaimCodesRouter)

// ── G2：/internal/v1 准入端点（模块级 { fn, args } + 注册表专用路径）───────
// U0 壳按 /internal/v1/{agent-access,subscription-access,free-agent,agents}
// 前缀代理到本进程；router 内逐路由挂 internalGuard，不用 router.use。
app.use('/internal/v1', internalAgentAccessRouter)

// ── G4：/internal/v1 支付与计费契约（P5-2 自 U0 迁入）────────────────────
// x402 / pay / quota / credits（router 的 OWNED_PREFIXES）；门禁 / 错误体 / 幂等
// 语义与迁移前逐字节一致。必须排在 /internal/v1/tenant 与上方 G2 准入 router 之后：
// 本 router 的 router.use 只对 OWNED_PREFIXES 生效，其它 /internal/v1 前缀直接 next()
// 放行，不会抢先对 G2/tenant 路径返回 401。
app.use('/internal/v1', internalPaymentsRouter)

// ── legacy 内部入口（/api/v1/internal/*）───────────────────────────────
// orchestrate 属 G2（services/agent-access），quota-check 属 G4（tenant-quota）；
// P4-2 起由 U0 壳按更具体前缀代理到本进程，而非落在 U2 的 #28 通配前缀。
app.use('/api/v1/internal/orchestrate', internalOrchestrateRouter)
app.use('/api/v1/internal/quota-check', internalQuotaRouter)

app.use((_req, res) => {
  if (!res.headersSent) res.status(404).json({ error: 'Not found' })
})

app.use(globalErrorHandler)

// ── Graceful shutdown ──────────────────────────────────────────────────────
function shutdown(signal: string): void {
  console.log(`[Actora U1] ${signal} received — shutting down`)
  Promise.resolve(stopJobs())
    .catch(() => {})
    .finally(() => Promise.resolve(closePool()).finally(() => process.exit(0)))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

app.listen(config.port, config.host, () => {
  console.log(`[Actora U1] Running on ${config.host}:${config.port}`)
  console.log(`[Actora U1] Mode: ${config.nodeEnv}`)
  console.log(
    remoteCallsEnabled()
      ? `[Actora U1] Cross-domain calls: remote → ${upstreamBaseUrl()} ` +
        `(${U1_REMOTE_ENDPOINT_COUNT} remote, contract ${U1_CONTRACT_VERSION})`
      : '[Actora U1] Cross-domain calls: local imports (rollback mode)',
  )

  // G4 支付幂等：非 redis 形态必须显式可见（memory 仅单实例可用，unavailable 会让
  // /internal/v1/x402/settle 等写端点直接 503）。P5-2 起写端点归属 U1，告警随迁。
  const idem = idemStoreStatus()
  if (idem.kind !== 'redis') {
    console.warn(
      `[Actora U1] idempotency store is '${idem.kind}' — payment write endpoints ` +
        (idem.kind === 'unavailable' ? 'will return 503.' : 'only dedupe within this process.'),
    )
  }

  startJobs()
})
