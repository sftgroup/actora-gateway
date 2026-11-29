// ---------------------------------------------------------------------------
// Actora Gateway — MCP Server (Model Context Protocol)
// ---------------------------------------------------------------------------
// Standard MCP JSON-RPC 2.0 endpoints. Multi-chain (BSC / Ethereum / Base).
//   POST /mcp            → all tools (53) — kept for backward compatibility
//   POST /mcp/platform   → developer tools (identity / subscription / listing / …)
//   POST /mcp/tenant     → B-side tools (chat / sessions / tasks / quota / plans)
//   POST /mcp/oauth      → OAuth directory entry (all tools; Bearer required, 401 at initialize)
//     tools/list  → tool definitions (definitions in mcp-tools.ts)
//     tools/call  → params.name + params.arguments.{chain:"bsc"|"ethereum"|"base"}
//                   (execution logic in mcp-executor.ts; default chain = bsc)
//     initialize  → handshake
//
// Claude Desktop config (all tools):
//   { "mcpServers": { "actora": { "url": "https://actora.codes/mcp" } } }
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import { config } from '../config'
import { MCP_TOOLS, PLATFORM_TOOL_NAMES, TENANT_TOOL_NAMES, toolHintsFor } from './mcp-tools'
import { executeToolCall } from '../domains/dev-ecosystem/services/mcp-executor'
import {
  authorizeKeelAgentCall,
  paymentTxFromHeaders,
  type Actora402Quote,
} from '../entries/u3-http-clients/payments'
import { allowsWrite, isJtiRevoked } from './oauth'
import { resolveTenantByApiKey } from '../middleware/auth'

const router = Router()

type Scope = 'all' | 'platform' | 'tenant'

const SERVER_INFO: Record<Scope, { name: string; version: string }> = {
  all: { name: 'actora-gateway', version: '0.2.2' },
  platform: { name: 'actora-platform', version: '0.2.2' },
  tenant: { name: 'actora-tenant', version: '0.2.2' },
}

function allows(scope: Scope, toolName: string): boolean {
  if (scope === 'platform') return PLATFORM_TOOL_NAMES.has(toolName)
  if (scope === 'tenant') return TENANT_TOOL_NAMES.has(toolName)
  return true
}

/**
 * `/mcp/oauth` 的鉴权挑战（RFC 9728 / RFC 6750）。
 * 目录客户端会先读 401 的 WWW-Authenticate 找到授权服务器元数据，再走 OAuth。
 */
function oauthChallenge(
  res: Response,
  id: unknown,
  status: 401 | 403,
  error: 'invalid_token' | 'insufficient_scope' | null,
  message: string
): void {
  const params = [`resource_metadata="${config.oauthIssuer}/.well-known/oauth-protected-resource"`]
  if (error) {
    params.push(`error="${error}"`, `error_description="${message}"`)
    if (error === 'insufficient_scope') params.push('scope="mcp:write"')
  }
  res.setHeader('WWW-Authenticate', `Bearer ${params.join(', ')}`)
  res.status(status).json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32001, message } })
}

function mcpHandler(scope: Scope, opts: { oauth?: boolean } = {}) {
  const oauth = opts.oauth === true
  return async (req: Request, res: Response) => {
    const { jsonrpc, id, method, params } = req.body

    if (jsonrpc !== '2.0') {
      res.status(400).json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } })
      return
    }

    // `/mcp/oauth`：令牌仍是网关 JWT，只在入口做「有效性 + 撤销」判定；
    // 工具内部的 tenantId 权限校验与老入口完全一致。
    // 目录客户端（Claude / Cursor）只有在「添加连接器」阶段就收到 401 才会走
    // 授权码流程，因此这里对包括 initialize / tools/list 在内的所有请求都要求令牌；
    // `/mcp`、`/mcp/platform` 保持匿名只读不变。
    let oauthClaims: Record<string, unknown> | null = null
    if (oauth) {
      const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? '').trim())
      if (!bearer) {
        oauthChallenge(res, id, 401, null, 'Authentication required')
        return
      }
      try {
        oauthClaims = jwt.verify(bearer[1].trim(), config.jwtSecret) as Record<string, unknown>
      } catch {
        oauthChallenge(res, id, 401, 'invalid_token', 'Access token is invalid or expired')
        return
      }
      if (oauthClaims.jti && (await isJtiRevoked(String(oauthClaims.jti)))) {
        oauthChallenge(res, id, 401, 'invalid_token', 'Access token has been revoked')
        return
      }
    }

    try {
      // 无钱包订阅者：Stripe 支付成功后领取的 API Key 走 X-Api-Key。
      // 与 JWT 等价地解析出 tenant 身份，交给工具执行器判定访问权。
      let apiKeyTenant: { id: string; walletAddress: string; planId: string; planSlug: string; quotaDaily: number } | undefined
      const apiKey = String(req.headers['x-api-key'] ?? '').trim()
      if (apiKey) {
        const t = await resolveTenantByApiKey(apiKey)
        if (!t) {
          res.status(401).json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32001, message: 'Invalid API key' } })
          return
        }
        if (t.status === 'suspended') {
          res.status(403).json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32003, message: 'Account suspended' } })
          return
        }
        apiKeyTenant = {
          id: t.id,
          walletAddress: t.walletAddress,
          planId: t.planId,
          planSlug: t.planSlug,
          quotaDaily: t.quotaDaily,
        }
      }

      switch (method) {
        case 'tools/list': {
          const tools = MCP_TOOLS
            .filter(t => allows(scope, t.name))
            .map(t => {
              // Directory clients (Claude, Cursor, Glama) require a title and
              // readOnly/destructive hints; see TOOL_HINTS in mcp-tools.ts.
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
          res.json({ jsonrpc: '2.0', id, result: { tools } })
          return
        }

        case 'tools/call': {
          const toolName = params?.name as string
          const toolArgs = { ...((params?.arguments ?? {}) as Record<string, unknown>) }

          // 目录型 MCP 客户端只能配置 HTTP 头，无法给每个工具塞 access_token：
          // 允许 `Authorization: Bearer <JWT>`，仅在工具未显式传 access_token 时注入。
          // 这里只补取值来源，JWT 校验与权限判定仍由各工具内部完成。
          const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? '').trim())
          if (bearer && !toolArgs.access_token) toolArgs.access_token = bearer[1].trim()

          if (!toolName) {
            res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: missing tool "name"' } })
            return
          }

          if (!MCP_TOOLS.some(t => t.name === toolName) || !allows(scope, toolName)) {
            res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${toolName}` } })
            return
          }

          // OAuth 入口：写工具必须持有 mcp:write（入口已保证令牌有效，此处只判 scope）；
          // 已登录但 scope 不足 → 403 insufficient_scope。
          if (oauth && !toolHintsFor(toolName).readOnly && !allowsWrite(oauthClaims?.scope)) {
            oauthChallenge(res, id, 403, 'insufficient_scope', 'mcp:write scope is required for this tool')
            return
          }

          // L0 游客限速需要客户端 IP：仅作为内部上下文传入，工具自身不暴露该字段。
          // 付费 Agent 的 x402 直付可用 `PAYMENT-SIGNATURE`（v2，取 funding tx）
          // 或 `X-PAYMENT: <txHash>`（v1）重试，也可用工具参数 payment_tx。
          // Keel 托管轨：未付款时下发标准 402 挑战（PAYMENT-REQUIRED）。
          const paymentTx = paymentTxFromHeaders(req.headers) ?? undefined
          const paymentGate = config.keelX402Enabled
            ? (quote: Actora402Quote, resourceUrl: string) =>
                authorizeKeelAgentCall(req, quote, resourceUrl)
            : undefined
          const result = await executeToolCall(toolName, toolArgs, {
            clientIp: req.ip,
            paymentTx,
            apiKeyTenant,
            resourceUrl: `${config.oauthIssuer}${req.originalUrl}`,
            paymentGate,
          })
          const payload =
            result && typeof result === 'object' ? (result as Record<string, unknown>) : null
          const errorCode = typeof payload?.error === 'string' ? payload.error : null

          // 402 挑战：v2 进 PAYMENT-REQUIRED 头，body 降级 v1（与 REST 入口同口径）。
          // 客户端必须看到 HTTP 402 才会发起 x402 付款，不能包成 200 的 JSON-RPC 结果。
          if (errorCode === 'payment_required') {
            const keelGate = payload?.keelGate as
              | { action: 'challenge'; status: number; headers: Record<string, string>; body: unknown }
              | undefined
            if (keelGate?.action === 'challenge') {
              for (const [key, value] of Object.entries(keelGate.headers)) res.set(key, value)
              res.set('Cache-Control', 'no-store')
              const gateBody =
                keelGate.body && typeof keelGate.body === 'object'
                  ? (keelGate.body as Record<string, unknown>)
                  : {}
              res.status(keelGate.status || 402).json({
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32402,
                  message: 'payment_required',
                  data: {
                    ...gateBody,
                    error: 'payment_required',
                    gateError: typeof gateBody.error === 'string' ? gateBody.error : undefined,
                    agentId: payload?.agentId,
                    chain: payload?.chain,
                    paymentRequired: payload?.paymentRequired,
                    instructions: payload?.instructions,
                  },
                },
              })
              return
            }
          }

          // 月度结算额度用尽：不扣款、不下发挑战，直接 503。
          if (errorCode === 'x402_settlement_quota_exhausted') {
            res.set('Cache-Control', 'no-store')
            res.status(503).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32503,
                message: 'x402_settlement_quota_exhausted',
                data: payload,
              },
            })
            return
          }

          // 单租户日结算上限：不扣款、不下发挑战，直接 503。
          if (errorCode === 'x402_daily_limit_exceeded') {
            res.set('Cache-Control', 'no-store')
            res.status(503).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32503,
                message: 'x402_daily_limit_exceeded',
                data: payload,
              },
            })
            return
          }

          // 平台 LLM 兜底额度 / Agent 日上限：不扣款、不下发挑战，直接 503。
          if (
            errorCode === 'agent_platform_quota_exhausted' ||
            errorCode === 'agent_platform_daily_limit_exceeded'
          ) {
            res.set('Cache-Control', 'no-store')
            res.status(503).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32503,
                message: errorCode,
                data: payload,
              },
            })
            return
          }

          // 单 Agent 频率限制：429 + Retry-After。
          if (errorCode === 'rate_limited') {
            const retryAfter = Number(payload?.retryAfter ?? 60)
            res.set('Cache-Control', 'no-store')
            res.set('Retry-After', String(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60))
            res.status(429).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32429,
                message: 'rate_limited',
                data: payload,
              },
            })
            return
          }

          // 收款方解析失败（系统异常）：失败关闭，503，不生成挑战。
          if (errorCode === 'x402_payee_unavailable') {
            res.set('Cache-Control', 'no-store')
            res.status(503).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32503,
                message: 'x402_payee_unavailable',
                data: payload,
              },
            })
            return
          }

          // 开发者尚未登记收款地址：x402 不可用，直接 409（不回落到平台地址）。
          if (errorCode === 'x402_payee_not_configured') {
            res.set('Cache-Control', 'no-store')
            res.status(409).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32409,
                message: 'x402_payee_not_configured',
                data: payload,
              },
            })
            return
          }

          // 开发者收款地址未完成 Keel 登记：不能收钱，直接 409。
          if (errorCode === 'x402_payee_not_ready') {
            res.set('Cache-Control', 'no-store')
            res.status(409).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32409,
                message: 'x402_payee_not_ready',
                data: payload,
              },
            })
            return
          }

          // 结算成功：PAYMENT-RESPONSE 回执走 HTTP 头，正文里不重复。
          const receiptHeaders = payload?.keelReceiptHeaders
          if (receiptHeaders && typeof receiptHeaders === 'object') {
            for (const [key, value] of Object.entries(receiptHeaders as Record<string, string>)) {
              res.set(key, value)
            }
          }
          const outbound =
            payload && 'keelReceiptHeaders' in payload
              ? Object.fromEntries(
                  Object.entries(payload).filter(([key]) => key !== 'keelReceiptHeaders'),
                )
              : result

          res.json({
            jsonrpc: '2.0', id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(outbound, null, 2) }],
              isError: Boolean(outbound && typeof outbound === 'object' && 'error' in outbound),
            },
          })
          return
        }

        case 'initialize':
          res.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', serverInfo: SERVER_INFO[scope], capabilities: { tools: {} } } })
          return

        case 'notifications/initialized':
          res.json({ jsonrpc: '2.0', id, result: {} })
          return

        default:
          res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      res.json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: `Internal error: ${msg}` } })
    }
  }
}

// ── MCP Router ──────────────────────────────────────────────────────────────

router.post('/', mcpHandler('all'))
router.post('/platform', mcpHandler('platform'))
router.post('/tenant', mcpHandler('tenant'))
// OAuth 目录入口（Claude Connectors 等）：同一套工具，差别只在 401/403 语义。
if (config.oauthEnabled) {
  router.post('/oauth', mcpHandler('all', { oauth: true }))
}

export default router
export { MCP_TOOLS }
