// ---------------------------------------------------------------------------
// Actora Gateway — MCP Server (Model Context Protocol)
// ---------------------------------------------------------------------------
// Standard MCP JSON-RPC 2.0 endpoints. Multi-chain (BSC / Ethereum / Base).
//   POST /mcp            → all tools (52) — kept for backward compatibility
//   POST /mcp/platform   → developer tools (identity / subscription / listing / …)
//   POST /mcp/tenant     → B-side tools (chat / sessions / tasks / quota / plans)
//     tools/list  → tool definitions (definitions in mcp-tools.ts)
//     tools/call  → params.name + params.arguments.{chain:"bsc"|"ethereum"|"base"}
//                   (execution logic in mcp-executor.ts; default chain = bsc)
//     initialize  → handshake
//
// Claude Desktop config (all tools):
//   { "mcpServers": { "actora": { "url": "https://actora.codes/mcp" } } }
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { MCP_TOOLS, PLATFORM_TOOL_NAMES, TENANT_TOOL_NAMES, toolHintsFor } from './mcp-tools'
import { executeToolCall } from './mcp-executor'

const router = Router()

type Scope = 'all' | 'platform' | 'tenant'

const SERVER_INFO: Record<Scope, { name: string; version: string }> = {
  all: { name: 'actora-gateway', version: '0.2.0' },
  platform: { name: 'actora-platform', version: '0.2.0' },
  tenant: { name: 'actora-tenant', version: '0.2.0' },
}

function allows(scope: Scope, toolName: string): boolean {
  if (scope === 'platform') return PLATFORM_TOOL_NAMES.has(toolName)
  if (scope === 'tenant') return TENANT_TOOL_NAMES.has(toolName)
  return true
}

function mcpHandler(scope: Scope) {
  return async (req: Request, res: Response) => {
    const { jsonrpc, id, method, params } = req.body

    if (jsonrpc !== '2.0') {
      res.status(400).json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } })
      return
    }

    try {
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

          const result = await executeToolCall(toolName, toolArgs)
          res.json({
            jsonrpc: '2.0', id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              isError: result && typeof result === 'object' && 'error' in result,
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

export default router
export { MCP_TOOLS }
