// ---------------------------------------------------------------------------
// Actora G4 — 组合根（支付与商业化）
// ---------------------------------------------------------------------------
// P6-1c：G4 自 U1（G2+G4）拆出为独立发布单元 actora-g4 (:3094)。本文件只装配
// G4 拥有的对外前缀、admin 子路由与内部契约，供独立构建 / 部署 / 重启 / 回滚。
//
// 跨域口径（决策：彻底态·全量远程）：
//   · G2 提供的端口（agentPayee / claimCodes / agentAccess）改绑
//     entries/g4-http-clients 的远程适配器 → peer 直连 config.g2ProxyUrl；
//   · G4 自有支付/计费端口与 G5 端口（fiatWebhook / tenantAlerts）仍绑进程内实现。
//
// 归属见 docs/ROUTE_OWNERSHIP.md；主站（U0 壳）在 U1_SPLIT 开启时把 G4 前缀代理
// 到本进程 :3094。
// ---------------------------------------------------------------------------

import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { getPool } from '../lib/db'
import { adminAuth } from '../middleware/adminAuth'
import { globalErrorHandler } from '../middleware/error-handler'
import { internalGuard } from '../routes/internal-guard'

// ── G4：支付与计费（公开）───────────────────────────────────────────────
import channelRouter from '../routes/channel'
import fiatRouter from '../routes/fiat'
import x402Router from '../routes/x402'
import paymentRouter from '../routes/payment'
import paymentsRouter from '../routes/payments'
import packsRouter from '../routes/packs'
import claimsRouter from '../routes/claims'
import bundlerRouter from '../routes/bundler'

// ── G4：admin 子路由（adminAuth 在本进程施加）─────────────────────────────
import financeRouter from '../routes/admin-finance'
import depositsRouter from '../routes/admin-deposits'
import entitlementsRouter from '../routes/admin-entitlements'

// ── G4：内部契约 ──────────────────────────────────────────────────────────
import internalTenantRouter from '../routes/internal-tenant'
import internalPaymentsRouter, { idemStoreStatus } from '../routes/internal-payments'
import internalQuotaRouter from '../routes/internal-quota'
import internalG4BridgeRouter from '../routes/internal-g4-bridge'

// ── 健康快照（G4 keel-status）────────────────────────────────────────────
import { getKeelStatusSnapshot } from '../services/keel-status'

// ── 跨域端口装配：G4/G5 进程内实现 ────────────────────────────────────────
import {
  bindA2APaymentLogPort,
  bindAgentAccessPort,
  bindAgentPayeePort,
  bindAgentPayGatePort,
  bindClaimCodesPort,
  bindDelegationAccessPort,
  bindEntitlementPort,
  bindFiatWebhookPort,
  bindFreeQuotaPort,
  bindKeelGatePort,
  bindPaymentAccessPort,
  bindPaymentSettlementsPort,
  bindPaymentsBridgePort,
  bindSubscriptionQuotePort,
  bindTenantAlertsPort,
  bindTenantPayeePort,
  bindTenantQuotaPort,
  bindTokenBillingPort,
} from '../shared/contracts'
import { agentPayGatePort } from '../services/agent-access-pay'
import { tokenBillingPort } from '../services/token-credits'
import { tenantQuotaPort } from '../services/tenant-quota'
import { entitlementPort } from '../services/entitlements'
import { a2aPaymentLogPort } from '../services/a2a-pay-log'
import { delegationAccessPort } from '../services/delegation-payment'
import { keelGatePort } from '../services/keel-x402'
import { freeQuotaPort } from '../services/free-quota'
import { paymentAccessPort } from '../services/payments'
import { tenantPayeePort } from '../services/x402-payee'
import { subscriptionQuotePort } from '../services/x402-subscription'
import { paymentsBridgePort } from '../services/payments-bridge'
import { paymentSettlementsPort } from '../services/payment-settlements'
import { fiatWebhookPort } from '../services/fiat-webhook'
import { tenantAlertsPort } from '../services/user-alerts'

// ── 跨域端口装配：G2 远程适配（peer 直连 :3091）────────────────────────────
import {
  agentAccessRemotePort,
  agentPayeeRemotePort,
  claimCodesRemotePort,
} from './g4-http-clients'

/**
 * 构建 G4 的 express app（不监听端口、不启动守护），供 entries/g4.ts 与
 * 组合根测试共用。调用方负责在 listen 后 `startJobs()`。
 */
export function createG4App(): express.Express {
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

  // 进程级兜底限流（与 U1/U2/U3 同口径）。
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
  // G4 自有：进程内实现。
  bindAgentPayGatePort(agentPayGatePort)
  bindTokenBillingPort(tokenBillingPort)
  bindTenantQuotaPort(tenantQuotaPort)
  bindEntitlementPort(entitlementPort)
  bindA2APaymentLogPort(a2aPaymentLogPort)
  bindDelegationAccessPort(delegationAccessPort)
  bindKeelGatePort(keelGatePort)
  bindFreeQuotaPort(freeQuotaPort)
  bindPaymentAccessPort(paymentAccessPort)
  bindTenantPayeePort(tenantPayeePort)
  bindSubscriptionQuotePort(subscriptionQuotePort)
  bindPaymentsBridgePort(paymentsBridgePort)
  bindPaymentSettlementsPort(paymentSettlementsPort)
  // G5：进程内实现。
  bindFiatWebhookPort(fiatWebhookPort)
  bindTenantAlertsPort(tenantAlertsPort)
  // G2：远程适配（peer 直连 :3091）。
  bindAgentPayeePort(agentPayeeRemotePort)
  bindClaimCodesPort(claimCodesRemotePort)
  bindAgentAccessPort(agentAccessRemotePort)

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
      process: 'actora-g4',
      services: { database, keel: getKeelStatusSnapshot(), idemStore: idemStoreStatus() },
      time: new Date().toISOString(),
    })
  })

  // ── /api/v1/admin 的 G4 子路由（自注册）─────────────────────────────────
  // 更具体的 /deposits、/entitlements 先挂载，再挂 finance 的 /revenue /payments /channels。
  app.use('/api/v1/admin/deposits', adminAuth, depositsRouter)
  app.use('/api/v1/admin/entitlements', adminAuth, entitlementsRouter)
  app.use('/api/v1/admin', adminAuth, financeRouter)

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
  app.use('/internal/v1/tenant', internalGuard, internalTenantRouter)

  // ── G4：/internal/v1 支付与计费契约（OWNED_PREFIXES 生效，其余 next() 放行）──
  app.use('/internal/v1', internalPaymentsRouter)

  // ── G4：/internal/v1 拆分远程契约（供 G2 消费；逐路由 guard）──────────────
  app.use('/internal/v1', internalG4BridgeRouter)

  // ── legacy 内部入口：/api/v1/internal/quota-check（G4）──────────────────
  app.use('/api/v1/internal/quota-check', internalQuotaRouter)

  // ── 404 + 统一错误处理 ──────────────────────────────────────────────────
  app.use((_req, res) => {
    if (!res.headersSent) res.status(404).json({ error: 'Not found' })
  })

  app.use(globalErrorHandler)

  return app
}
