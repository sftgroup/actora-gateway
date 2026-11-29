// ---------------------------------------------------------------------------
// Actora U2 — 组合根（G3 AI 运行时与协作 + G5 回执/声誉）
// ---------------------------------------------------------------------------
// 只装配 U2 拥有的对外前缀与内部契约，供 actora-u2 (:3092) 独立构建 / 部署 /
// 重启 / 回滚。主站（U0 壳）保留同名前缀的透明代理，回滚只需切回 U2 的 current。
//
// 归属见 docs/ROUTE_OWNERSHIP.md #26–#39 中 G3/G5 部分（13 条前缀）+ 本单
// 点名的例外入口（agent-call / admin-runs / 内部契约 / legacy task-billing）。
//
// 鉴权口径（P4-2 决策 A1）：U0 壳保留全量鉴权 + 限流；U2 只重跑
// `apiKeyAuth + authMiddleware`（Authorization 全头由代理透传，验签幂等），
// **不重跑 tenantRateLimiter**，避免同一请求双扣限流额度。
// ---------------------------------------------------------------------------

import express, { Router } from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { getPool } from '../lib/db'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { adminAuth } from '../middleware/adminAuth'
import { globalErrorHandler } from '../middleware/error-handler'

// ── G3 路由 ──────────────────────────────────────────────────────────────
import chatRouter from '../routes/chat'
import agentRunsRouter from '../routes/agent-runs'
import tracesRouter from '../routes/traces'
import schedulesRouter from '../routes/schedules'
import { sessionsRouter, tasksRouter } from '../routes/chat-tasks'
import a2aRouter from '../routes/a2a'
import agentCallRouter from '../routes/agent-call'
import runsRouter from '../routes/admin-runs'
import internalLlmRouter from '../routes/internal-llm'
import internalUsageRouter from '../routes/internal-usage'
import internalTaskBillingRouter from '../routes/internal-task-billing'

// ── G5 路由 ──────────────────────────────────────────────────────────────
import reputationLensRouter from '../routes/reputation-lens'
import reputationSubmitRouter from '../routes/reputation-submit'
import proofsRouter, { validationRouter } from '../routes/proofs'
import receiptsRouter from '../routes/receipts'
import webhooksRouter from '../routes/webhooks'
import internalReceiptsRouter from '../routes/internal-receipts'
import internalReputationRouter from '../routes/internal-reputation'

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

/**
 * 构建 U2 的 express app（不监听端口、不启动守护），供 entries/u2.ts 与
 * 组合根测试共用。调用方负责在 listen 后 `startJobs()`。
 */
export function createU2App(): express.Express {
  const app = express()

  // 仅经 nginx / 主站反代访问，与主站保持一致的一跳信任。
  app.set('trust proxy', 1)

  app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  }))

  const corsOrigin = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
    : '*'
  app.use(cors({ origin: corsOrigin, credentials: true }))

  // 进程级兜底限流（与 U1/U3 同口径）。真正的租户配额仍在 U0 的
  // tenantRateLimiter，这里不重复施加。
  app.use(rateLimit({
    windowMs: 60_000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
  }))

  // 注意：不挂 compression —— SSE 四点必须保持字节原样、随时可 flush。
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

  // ── 组合根：跨域端口装配（必须在挂载任何路由前完成）───────────────────
  // 端口实现均在本进程内（G3/G5 服务），未绑定即抛错（fail-closed）。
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
  bindClaimCodesPort(claimCodesPort)
  bindPaymentsBridgePort(paymentsBridgePort)
  bindPaymentSettlementsPort(paymentSettlementsPort)
  bindUsagePort(usagePort)
  bindAgentOwnerLlmPort(agentOwnerLlmPort)

  // ── 进程探针（/healthz 兼容 CI 冒烟约定）────────────────────────────────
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
      process: 'actora-u2',
      services: { database },
      time: new Date().toISOString(),
    })
  })

  // ── 1) 内部契约（G3 / G5）──────────────────────────────────────────────
  // 各 router 自带 internalGuard（X-Internal-Token + X-Request-Id）。
  app.use('/internal/v1/llm', internalLlmRouter)
  app.use('/internal/v1/usage', internalUsageRouter)
  app.use('/internal/v1/receipts', internalReceiptsRouter)
  app.use('/internal/v1/reputation', internalReputationRouter)

  // ── 2) legacy 任务完成回调（X-Orchestrate-Token，router 内校验）────────
  app.use('/api/v1/internal/task-billing', internalTaskBillingRouter)

  // ── 3) admin runs（adminAuth 在本进程施加）─────────────────────────────
  app.use('/api/v1/admin', adminAuth, runsRouter)

  // ── 4) 例外入口：POST /api/v1/agents/:id/call（L0 匿名 x402）───────────
  // 必须挂在 `/api/v1` 鉴权块之前：该入口自带 x402 付款即鉴权，不能吃
  // authMiddleware 的 401。U0 侧按「方法 + 模式」代理（仅 POST）到此。
  app.use('/api/v1/agents', agentCallRouter)

  // ── 5) webhooks（调用回执订阅；需登录态）───────────────────────────────
  app.use('/api/v1/webhooks', apiKeyAuth, authMiddleware, webhooksRouter)

  // ── 6) G5 公开前缀（挂在 `/api/v1` 鉴权块之前，避免被 401 吞掉）────────
  // reputation-lens 必须先于 /api/v1/reputation（前缀包含关系）。
  app.use('/api/v1/reputation-lens', reputationLensRouter)
  app.use('/api/v1/reputation', reputationSubmitRouter)
  app.use('/api/v1/proofs', proofsRouter)
  app.use('/api/v1/validation', validationRouter)
  app.use('/api/v1/receipts', receiptsRouter)
  app.use('/api/v1/a2a', a2aRouter)

  // ── 7) /api/v1 根区块（G3 6 条）：鉴权块 ───────────────────────────────
  // 与 U0 壳同形态：已知前缀放行，其余 404（避免鉴权中间件把非本单元路径
  // 从 404 变成 401，例如 GET /api/v1/agents/:id 属 U1）。
  const U2_PROTECTED_PREFIXES = [
    '/chat/completions',
    '/agent/',
    '/traces/',
    '/sessions',
    '/tasks',
    '/schedules',
  ]
  app.use('/api/v1', (req, res, next) => {
    if (U2_PROTECTED_PREFIXES.some((p) => req.path.startsWith(p))) {
      next()
    } else {
      res.status(404).json({ error: 'Not found' })
    }
  })

  const api = Router()
  api.use(apiKeyAuth)          // X-Api-Key 替代鉴权（无头则透传）
  api.use(authMiddleware)      // Bearer 验证（无 Bearer → 401，不查库）
  // 决策 A1：不挂 tenantRateLimiter —— 已由 U0 壳扣除，U2 重跑会双扣。

  // chatTasks 拆成显式子路由：/sessions...、/tasks... 全路径挂载。
  api.use(chatRouter)                    // POST /chat/completions
  api.use('/agent', agentRunsRouter)     // /api/v1/agent/*
  api.use('/traces', tracesRouter)
  api.use('/schedules', schedulesRouter)
  api.use('/sessions', sessionsRouter)
  api.use('/tasks', tasksRouter)

  app.use('/api/v1', api)

  // ── 404 + 统一错误处理 ──────────────────────────────────────────────────
  app.use((_req, res) => {
    if (!res.headersSent) res.status(404).json({ error: 'Not found' })
  })

  app.use(globalErrorHandler)

  return app
}
