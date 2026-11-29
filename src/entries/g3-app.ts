// ---------------------------------------------------------------------------
// Actora G3 — 组合根（AI 运行时与协作）
// ---------------------------------------------------------------------------
// P6-2b：G3 自 U2（G3+G5）拆出为独立发布单元 actora-g3 (:3092)。本文件只装配
// G3 拥有的对外前缀与内部契约，供独立构建 / 部署 / 重启 / 回滚。
//
// 跨域口径（§2.3 端口矩阵）：
//   · G3 真读 10 条跨域端口，改绑 entries/g3-http-clients 的远程适配器：
//       G3 → G2（2）：agentAccess / agentAuthorization
//       G3 → G4（6）：tokenBilling / tenantQuota / entitlement / a2aPaymentLog /
//                     delegationAccess / keelGate
//       G3 → G5（2）：receipts（A-1）/ reputationChain（G-6）
//   · G3 自有端口（usage / agentOwnerLlm）仍绑进程内实现；
//   · 其余端口（U2 占位或仅他组读者）G3 一律不绑 —— 未绑定即抛错（fail-closed）。
//
// 归属见 docs/ROUTE_OWNERSHIP.md：#27 /api/v1/a2a、#32 /api/v1/agent、#33 traces、
// #34 schedules、#37 内部 task-billing/llm/usage 等；agent-call（POST
// /api/v1/agents/:id/call）为 method 级例外归 G3。主站（U0 壳）在 U2_SPLIT
// 开启时按前缀把 G3 前缀代理到本进程 :3092。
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

// ── 跨域端口装配：G3 自有（进程内）────────────────────────────────────────
import {
  bindA2APaymentLogPort,
  bindAgentAccessPort,
  bindAgentAuthorizationPort,
  bindAgentOwnerLlmPort,
  bindDelegationAccessPort,
  bindEntitlementPort,
  bindKeelGatePort,
  bindReceiptsPort,
  bindReputationChainPort,
  bindTenantQuotaPort,
  bindTokenBillingPort,
  bindUsagePort,
} from '../shared/contracts'
import { usagePort } from '../services/usage'
import { agentOwnerLlmPort } from '../services/agent-owner-llm'

// ── 跨域端口装配：G2/G4/G5 远程适配（peer 直连）──────────────────────────
import {
  a2aPaymentLogRemotePort,
  agentAccessRemotePort,
  agentAuthorizationRemotePort,
  delegationAccessRemotePort,
  entitlementRemotePort,
  keelGateRemotePort,
  receiptsRemotePort,
  reputationChainRemotePort,
  tenantQuotaRemotePort,
  tokenBillingRemotePort,
} from './g3-http-clients'

/**
 * 构建 G3 的 express app（不监听端口、不启动守护），供 entries/g3.ts 与
 * 组合根测试共用。调用方负责在 listen 后 `startJobs()`。
 */
export function createG3App(): express.Express {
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
  // G3 自有端口：进程内实现。
  bindUsagePort(usagePort)
  bindAgentOwnerLlmPort(agentOwnerLlmPort)
  // G2/G4/G5 端口：远程适配（peer 直连）。未绑定的 16 条端口保持 fail-closed。
  bindAgentAccessPort(agentAccessRemotePort)
  bindAgentAuthorizationPort(agentAuthorizationRemotePort)
  bindTokenBillingPort(tokenBillingRemotePort)
  bindTenantQuotaPort(tenantQuotaRemotePort)
  bindEntitlementPort(entitlementRemotePort)
  bindA2APaymentLogPort(a2aPaymentLogRemotePort)
  bindDelegationAccessPort(delegationAccessRemotePort)
  bindKeelGatePort(keelGateRemotePort)
  bindReceiptsPort(receiptsRemotePort)
  bindReputationChainPort(reputationChainRemotePort)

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
      process: 'actora-g3',
      services: { database },
      time: new Date().toISOString(),
    })
  })

  // ── 1) 内部契约（G3）──────────────────────────────────────────────────
  // 各 router 自带 internalGuard（X-Internal-Token + X-Request-Id）。
  app.use('/internal/v1/llm', internalLlmRouter)
  app.use('/internal/v1/usage', internalUsageRouter)

  // ── 2) legacy 任务完成回调（X-Orchestrate-Token，router 内校验）────────
  app.use('/api/v1/internal/task-billing', internalTaskBillingRouter)

  // ── 3) admin runs（adminAuth 在本进程施加）─────────────────────────────
  app.use('/api/v1/admin', adminAuth, runsRouter)

  // ── 4) 例外入口：POST /api/v1/agents/:id/call（L0 匿名 x402）───────────
  // 必须挂在 `/api/v1` 鉴权块之前：该入口自带 x402 付款即鉴权，不能吃
  // authMiddleware 的 401。U0 侧按「方法 + 模式」代理（仅 POST）到此。
  app.use('/api/v1/agents', agentCallRouter)

  // ── 5) G3 公开前缀：/api/v1/a2a（A2A 任务结果，公开，先于鉴权块）───────
  // 注：原 U2 注释把 a2a 错挂在「G5 公开前缀」块，实际归 G3（ROUTE_OWNERSHIP #27）。
  app.use('/api/v1/a2a', a2aRouter)

  // ── 6) /api/v1 根区块（G3）：鉴权块 ────────────────────────────────────
  // 与 U0 壳同形态：已知前缀放行，其余 404（避免鉴权中间件把非本单元路径
  // 从 404 变成 401）。
  const G3_PROTECTED_PREFIXES = [
    '/chat/completions',
    '/agent/',
    '/traces/',
    '/sessions',
    '/tasks',
    '/schedules',
  ]
  app.use('/api/v1', (req, res, next) => {
    if (G3_PROTECTED_PREFIXES.some((p) => req.path.startsWith(p))) {
      next()
    } else {
      res.status(404).json({ error: 'Not found' })
    }
  })

  const api = Router()
  api.use(apiKeyAuth)          // X-Api-Key 替代鉴权（无头则透传）
  api.use(authMiddleware)      // Bearer 验证（无 Bearer → 401，不查库）
  // 决策 A1：不挂 tenantRateLimiter —— 已由 U0 壳扣除，G3 重跑会双扣。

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
