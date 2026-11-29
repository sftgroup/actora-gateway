// ---------------------------------------------------------------------------
// Actora G2 — 组合根（Agent 身份与市场）
// ---------------------------------------------------------------------------
// P6-1c：G2 自 U1（G2+G4）拆出为独立发布单元 actora-g2 (:3091)。本文件只装配
// G2 拥有的对外前缀与内部契约，供独立构建 / 部署 / 重启 / 回滚。
//
// 跨域口径（决策：彻底态·全量远程）：
//   · G4 提供的端口（agentPayGate / entitlement / freeQuota / paymentAccess /
//     tenantPayee / subscriptionQuote）改绑 entries/g2-http-clients 的远程适配器 → peer
//     直连 config.g4ProxyUrl（/internal/v1），G2 进程内不再执行 G4 服务实现；
//   · G2 自有端口（agentPayee / agentAccess / agentAuthorization /
//     subscriptionAccess / claimCodes）与 G3/G5 端口（usage / agentOwnerLlm /
//     agentReputation / webhooks）仍绑进程内实现（随装配层编译，不计跨域边）。
//
// 归属见 docs/ROUTE_OWNERSHIP.md；主站（U0 壳）在 U1_SPLIT 开启时按前缀把 G2
// 前缀代理到本进程 :3091。
// ---------------------------------------------------------------------------

import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { getPool } from '../lib/db'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { globalErrorHandler } from '../middleware/error-handler'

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

// ── G2 内部契约 ───────────────────────────────────────────────────────────
import internalAgentAccessRouter from '../routes/internal-agent-access'
import internalOrchestrateRouter from '../routes/internal-orchestrate'
import internalClaimCodesRouter from '../routes/internal-claim-codes'
import internalAgentPayeeRouter from '../routes/internal-agent-payee'
import internalAgentAuthorizationRouter from '../routes/internal-agent-authorization'

// ── 跨域端口装配：G2/G3/G5 进程内实现 ─────────────────────────────────────
import {
  bindAgentAccessPort,
  bindAgentAuthorizationPort,
  bindAgentOwnerLlmPort,
  bindAgentPayeePort,
  bindAgentPayGatePort,
  bindAgentReputationPort,
  bindClaimCodesPort,
  bindEntitlementPort,
  bindFreeQuotaPort,
  bindPaymentAccessPort,
  bindSubscriptionAccessPort,
  bindSubscriptionQuotePort,
  bindTenantPayeePort,
  bindUsagePort,
  bindWebhooksPort,
} from '../shared/contracts'
import { agentPayeePort } from '../services/agent-payout'
import { agentAccessPort } from '../services/agent-access'
import { agentAuthorizationPort } from '../services/agent-authorization'
import { subscriptionAccessPort } from '../services/subscription-access'
import { claimCodesPort } from '../services/claim-codes'
import { usagePort } from '../services/usage'
import { agentOwnerLlmPort } from '../services/agent-owner-llm'
import { agentReputationPort } from '../services/reputation-buckets'
import { webhooksPort } from '../services/webhooks'

// ── 跨域端口装配：G4 远程适配（peer 直连 :3094）────────────────────────────
import {
  agentPayGateRemotePort,
  entitlementRemotePort,
  freeQuotaRemotePort,
  paymentAccessRemotePort,
  subscriptionQuoteRemotePort,
  tenantPayeeRemotePort,
} from './g2-http-clients'

/**
 * 构建 G2 的 express app（不监听端口、不启动守护），供 entries/g2.ts 与
 * 组合根测试共用。调用方负责在 listen 后 `startJobs()`。
 */
export function createG2App(): express.Express {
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

  // 进程级兜底限流（与 U1/U2/U3 同口径）。真正的租户配额仍在 U0。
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

  // ── 组合根：跨域端口装配（必须在挂载任何路由前完成）───────────────────
  // 自有端口：进程内实现。
  bindAgentPayeePort(agentPayeePort)
  bindAgentAccessPort(agentAccessPort)
  bindAgentAuthorizationPort(agentAuthorizationPort)
  bindSubscriptionAccessPort(subscriptionAccessPort)
  bindClaimCodesPort(claimCodesPort)
  bindUsagePort(usagePort)
  bindAgentOwnerLlmPort(agentOwnerLlmPort)
  bindAgentReputationPort(agentReputationPort)
  bindWebhooksPort(webhooksPort)
  // G4 端口：远程适配（peer 直连 :3094）。
  bindAgentPayGatePort(agentPayGateRemotePort)
  bindEntitlementPort(entitlementRemotePort)
  bindFreeQuotaPort(freeQuotaRemotePort)
  bindPaymentAccessPort(paymentAccessRemotePort)
  bindTenantPayeePort(tenantPayeeRemotePort)
  bindSubscriptionQuotePort(subscriptionQuoteRemotePort)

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
      process: 'actora-g2',
      services: { database },
      time: new Date().toISOString(),
    })
  })

  // ── /mcp/agent：Agent 专属 MCP（G2）──────────────────────────────────────
  app.use('/mcp/agent', agentMcpRouter)

  // ── G2：Agents API（公开）───────────────────────────────────────────────
  // planPrices / agentPublish 必须先于 central 的 apiKeyAuth 前缀中间件。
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

  // ── G2：/internal/v1/claim-codes 领取码内部契约（router 内已 use guard）──
  app.use('/internal/v1/claim-codes', internalClaimCodesRouter)

  // ── G2：/internal/v1/agent-payee 收款地址内部契约（逐路由 guard）─────────
  app.use('/internal/v1', internalAgentPayeeRouter)

  // ── G2：/internal/v1 准入端点（模块级 { fn, args } + 注册表专用路径）─────
  // router 内逐路由挂 internalGuard，不用 router.use。
  app.use('/internal/v1', internalAgentAccessRouter)

  // ── G2：/internal/v1/agent-authorization 统一判权（P6-2 G-1，逐路由 guard）──
  app.use('/internal/v1', internalAgentAuthorizationRouter)

  // ── legacy 内部入口：/api/v1/internal/orchestrate（G2）─────────────────
  app.use('/api/v1/internal/orchestrate', internalOrchestrateRouter)

  // ── 404 + 统一错误处理 ──────────────────────────────────────────────────
  app.use((_req, res) => {
    if (!res.headersSent) res.status(404).json({ error: 'Not found' })
  })

  app.use(globalErrorHandler)

  return app
}
