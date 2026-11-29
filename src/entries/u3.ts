// ---------------------------------------------------------------------------
// Actora U3 — 独立组合根（MCP / 链上只读）
// ---------------------------------------------------------------------------
// 只装配三类入口，供 actora-u3 (:3093) 独立构建 / 部署 / 重启 / 回滚：
//   · /mcp/agent  单 Agent skill MCP（必须先于 /mcp 匹配）
//   · /mcp        MCP JSON-RPC（platform / tenant / oauth 子入口随路由内挂载）
//   · /mcp-tools  工具 schema 只读清单（与 tools/list 同源）
//   · /api/v1/chain  链上只读数据 API
//
// 鉴权复用 G1 middleware/auth（编译进产物，不远程调用）；主站继续保留同名
// 路由用于双跑与 10% → 100% 灰度切流，回滚只需重启本进程。
// ---------------------------------------------------------------------------

import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { config } from '../config'
import { closePool } from '../lib/db'
import { globalErrorHandler } from '../middleware/error-handler'
import agentMcpRouter from '../routes/agent-mcp'
import mcpRouter from '../routes/mcp'
import chainRouter from '../routes/chain'
import { bindEntitlementPort, bindReputationChainPort, bindSubscriptionAccessPort, bindTenantAlertsPort } from '../shared/contracts'
import { reputationChainPort } from '../services/reputation-chain'
import { tenantAlertsPort } from '../services/user-alerts'
import { subscriptionAccessPort } from '../services/subscription-access'
import { entitlementPort } from '../services/entitlements'
import {
  MCP_TOOLS,
  PLATFORM_TOOL_NAMES,
  TENANT_TOOL_NAMES,
  toolHintsFor,
} from '../routes/mcp-tools'
import {
  U3_CONTRACT_VERSION,
  U3_DIRECT_ENDPOINT_COUNT,
  U3_REMOTE_ENDPOINT_COUNT,
  internalToken,
  remoteCallsEnabled,
  upstreamBaseUrl,
} from './u3-http-clients'

// 令牌前置条件：远程调用模式下没有内部令牌会静默 502，启动即失败以便更早暴露。
if (remoteCallsEnabled() && !internalToken()) {
  console.error(
    '[Actora U3] U3_REMOTE_CALLS=1 但内部令牌为空' +
      '（U3_INTERNAL_TOKEN / INTERNAL_API_TOKEN / ORCHESTRATE_TOKEN），拒绝启动',
  )
  process.exit(1)
}

// 自指保护：GATEWAY_INTERNAL_URL 若指向本进程端口，MCP 工具的 REST 回环与
// 跨域 HTTP 调用都会打到 U3 自身（3093 不提供 /api/v1/agents 等），属于隐性全故障。
if (process.env.GATEWAY_INTERNAL_URL) {
  const selfPort = String(config.port)
  let upstreamPort = ''
  try {
    const parsed = new URL(process.env.GATEWAY_INTERNAL_URL)
    upstreamPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  } catch {
    console.error(
      `[Actora U3] GATEWAY_INTERNAL_URL 不是合法 URL：${process.env.GATEWAY_INTERNAL_URL}，拒绝启动`,
    )
    process.exit(1)
  }
  if (upstreamPort === selfPort) {
    console.error(
      `[Actora U3] GATEWAY_INTERNAL_URL 指向自身端口 ${selfPort}` +
        '（应指向主站，如 http://127.0.0.1:3090），拒绝启动',
    )
    process.exit(1)
  }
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

// ── 组合根：跨域端口装配 ──────────────────────────────────────────────────
// 必须早于路由挂载，未绑定即抛错（fail-closed）：
// · routes/mcp → mcp-executor/handlers/reputation 取 reputationChainPort()
// · /mcp 本地回滚模式 → u3-http-clients/payments → keel-x402 notifyTenant 取 tenantAlertsPort()
// · u3-http-clients/trust → services/receipts resolveReceiptRail 直引
//   hasActiveEntitlement / hasSubscriptionAccess，取 entitlementPort() / subscriptionAccessPort()
// 不绑：webhooks（services/background-jobs 动态加载）、receipts / agentReputation / fiatWebhook
// —— 其调用方在 U3 进程不可达。
bindReputationChainPort(reputationChainPort)
bindTenantAlertsPort(tenantAlertsPort)
bindSubscriptionAccessPort(subscriptionAccessPort)
bindEntitlementPort(entitlementPort)

// 进程探针：不参与对外 API 版本面（/healthz 兼容 CI 冒烟约定）。
app.get(['/health', '/healthz'], (_req, res) => {
  res.json({
    status: 'ok',
    process: 'actora-u3',
    remoteCalls: remoteCallsEnabled() ? 'http' : 'local',
    upstream: remoteCallsEnabled() ? upstreamBaseUrl() : null,
    endpoints: remoteCallsEnabled() ? U3_REMOTE_ENDPOINT_COUNT : 0,
    contractVersion: U3_CONTRACT_VERSION,
    time: new Date().toISOString(),
  })
})

// ── /mcp-tools：tool schema 只读清单（与 tools/list 同源）──────────────────
// `?scope=platform|tenant` 可选取子集；未知名称返回 404。

type ToolScope = 'all' | 'platform' | 'tenant'

function toolsForScope(scope: ToolScope) {
  return MCP_TOOLS
    .filter((t) => {
      if (scope === 'platform') return PLATFORM_TOOL_NAMES.has(t.name)
      if (scope === 'tenant') return TENANT_TOOL_NAMES.has(t.name)
      return true
    })
    .map((t) => {
      const hints = toolHintsFor(t.name)
      return {
        name: t.name,
        title: hints.title,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: {
          title: hints.title,
          readOnlyHint: hints.readOnly,
          destructiveHint: hints.destructive,
        },
      }
    })
}

function parseScope(raw: unknown): ToolScope {
  return raw === 'platform' || raw === 'tenant' ? raw : 'all'
}

app.get('/mcp-tools', (req, res) => {
  const scope = parseScope(req.query.scope)
  res.json({ scope, tools: toolsForScope(scope) })
})

app.get('/mcp-tools/:name', (req, res) => {
  const tool = toolsForScope('all').find((t) => t.name === req.params.name)
  if (!tool) {
    res.status(404).json({ error: `Unknown tool: ${req.params.name}` })
    return
  }
  res.json({ tool })
})

// ── MCP 入口 ───────────────────────────────────────────────────────────────
// `/mcp/agent` 必须先挂载，否则会被 `/mcp` 前缀吞掉（Express 前缀匹配）。
app.use('/mcp/agent', agentMcpRouter)
app.use('/mcp', mcpRouter)

// ── 链上只读数据 API ──────────────────────────────────────────────────────
app.use('/api/v1/chain', chainRouter)

app.use((_req, res) => {
  if (!res.headersSent) res.status(404).json({ error: 'Not found' })
})

app.use(globalErrorHandler)

// ── Graceful shutdown ──────────────────────────────────────────────────────
function shutdown(signal: string): void {
  console.log(`[Actora U3] ${signal} received — shutting down`)
  Promise.resolve(closePool()).finally(() => process.exit(0))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

app.listen(config.port, config.host, () => {
  console.log(`[Actora U3] Running on ${config.host}:${config.port}`)
  console.log(`[Actora U3] Mode: ${config.nodeEnv}`)
  console.log(
    remoteCallsEnabled()
      ? `[Actora U3] Cross-domain calls: remote → ${upstreamBaseUrl()} ` +
        `(${U3_REMOTE_ENDPOINT_COUNT} remote + ${U3_DIRECT_ENDPOINT_COUNT} direct, contract ${U3_CONTRACT_VERSION})`
      : '[Actora U3] Cross-domain calls: local imports (rollback mode)',
  )
})
