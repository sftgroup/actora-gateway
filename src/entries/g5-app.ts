// ---------------------------------------------------------------------------
// Actora G5 — 组合根（回执与声誉）
// ---------------------------------------------------------------------------
// P6-2b：G5 自 U2（G3+G5）拆出为独立发布单元 actora-g5 (:3095)。本文件只装配
// G5 拥有的对外前缀与内部契约，供独立构建 / 部署 / 重启 / 回滚。
//
// 跨域口径（§2.3 端口矩阵）：
//   · G5 真读 5 条跨域端口，改绑 entries/g5-http-clients 的远程适配器：
//       G5 → G2（2）：subscriptionAccess / claimCodes
//       G5 → G4（3）：paymentsBridge（G-4）/ paymentSettlements（G-5）/ entitlement
//   · G5 自有端口仍绑进程内实现：receipts / reputationChain / webhooks /
//     agentReputation / fiatWebhook / tenantAlerts；
//   · 其余端口 G5 不绑 —— 未绑定即抛错（fail-closed）。
//
// 归属见 docs/ROUTE_OWNERSHIP.md：#26 /api/v1/webhooks、#35 receipts、#36 proofs、
// #37 validation、#38 reputation、#39 reputation-lens；内部 #59/#60
// /internal/v1/{receipts,reputation}。主站（U0 壳）在 U2_SPLIT 开启时按前缀把
// G5 前缀代理到本进程 :3095。
// ---------------------------------------------------------------------------

import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { getPool } from '../lib/db'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { globalErrorHandler } from '../middleware/error-handler'

// ── G5 路由 ──────────────────────────────────────────────────────────────
import reputationLensRouter from '../routes/reputation-lens'
import reputationSubmitRouter from '../routes/reputation-submit'
import proofsRouter, { validationRouter } from '../routes/proofs'
import receiptsRouter from '../routes/receipts'
import webhooksRouter from '../routes/webhooks'
import internalReceiptsRouter from '../routes/internal-receipts'
import internalReputationRouter from '../routes/internal-reputation'

// ── 跨域端口装配：G5 自有（进程内）────────────────────────────────────────
import {
  bindAgentReputationPort,
  bindClaimCodesPort,
  bindEntitlementPort,
  bindFiatWebhookPort,
  bindPaymentSettlementsPort,
  bindPaymentsBridgePort,
  bindReceiptsPort,
  bindReputationChainPort,
  bindSubscriptionAccessPort,
  bindTenantAlertsPort,
  bindWebhooksPort,
} from '../shared/contracts'
import { receiptsPort } from '../services/receipts'
import { reputationChainPort } from '../services/reputation-chain'
import { webhooksPort } from '../services/webhooks'
import { agentReputationPort } from '../services/reputation-buckets'
import { fiatWebhookPort } from '../services/fiat-webhook'
import { tenantAlertsPort } from '../services/user-alerts'

// ── 跨域端口装配：G2/G4 远程适配（peer 直连）──────────────────────────────
import {
  claimCodesRemotePort,
  entitlementRemotePort,
  paymentSettlementsRemotePort,
  paymentsBridgeRemotePort,
  subscriptionAccessRemotePort,
} from './g5-http-clients'

/**
 * 构建 G5 的 express app（不监听端口、不启动守护），供 entries/g5.ts 与
 * 组合根测试共用。调用方负责在 listen 后 `startJobs()`。
 */
export function createG5App(): express.Express {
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
  // G5 自有端口：进程内实现。
  bindReceiptsPort(receiptsPort)
  bindReputationChainPort(reputationChainPort)
  bindWebhooksPort(webhooksPort)
  bindAgentReputationPort(agentReputationPort)
  bindFiatWebhookPort(fiatWebhookPort)
  bindTenantAlertsPort(tenantAlertsPort)
  // G2/G4 端口：远程适配（peer 直连）。未绑定的端口保持 fail-closed。
  bindSubscriptionAccessPort(subscriptionAccessRemotePort)
  bindClaimCodesPort(claimCodesRemotePort)
  bindPaymentsBridgePort(paymentsBridgeRemotePort)
  bindPaymentSettlementsPort(paymentSettlementsRemotePort)
  bindEntitlementPort(entitlementRemotePort)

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
      process: 'actora-g5',
      services: { database },
      time: new Date().toISOString(),
    })
  })

  // ── 1) 内部契约（G5）──────────────────────────────────────────────────
  // 各 router 自带 internalGuard（X-Internal-Token + X-Request-Id）。
  app.use('/internal/v1/receipts', internalReceiptsRouter)
  app.use('/internal/v1/reputation', internalReputationRouter)

  // ── 2) webhooks（调用回执订阅；需登录态）───────────────────────────────
  app.use('/api/v1/webhooks', apiKeyAuth, authMiddleware, webhooksRouter)

  // ── 3) G5 公开前缀（先于鉴权块，避免被 401 吞掉）───────────────────────
  // reputation-lens 必须先于 /api/v1/reputation（前缀包含关系）。
  app.use('/api/v1/reputation-lens', reputationLensRouter)
  app.use('/api/v1/reputation', reputationSubmitRouter)
  app.use('/api/v1/proofs', proofsRouter)
  app.use('/api/v1/validation', validationRouter)
  app.use('/api/v1/receipts', receiptsRouter)

  // ── 404 + 统一错误处理 ──────────────────────────────────────────────────
  app.use((_req, res) => {
    if (!res.headersSent) res.status(404).json({ error: 'Not found' })
  })

  app.use(globalErrorHandler)

  return app
}
