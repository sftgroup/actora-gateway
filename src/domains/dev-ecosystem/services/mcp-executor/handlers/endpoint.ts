// ---------------------------------------------------------------------------
// Actora Gateway — MCP endpoint handlers (platform DB)
// ---------------------------------------------------------------------------

import { config } from '../../../../../config'
import { readAgentEndpointRows } from '../agent-spec'
import type { ToolHandler } from '../types'

export const endpointHandlers: Record<string, ToolHandler> = {
  'actora_endpoint_list': async ({ args, ck, chainLabel, chainId }) => {
    const endpoints = await readAgentEndpointRows(ck, Number(args.agentId), false)
    return { agentId: Number(args.agentId), endpoints, source: 'agent_endpoints', chain: chainLabel, chainId }
  },
  'actora_endpoint_active': async ({ args, ck, chainLabel, chainId }) => {
    const endpoints = await readAgentEndpointRows(ck, Number(args.agentId), true)
    return { agentId: Number(args.agentId), endpoints, source: 'agent_endpoints', chain: chainLabel, chainId }
  },
  'actora_endpoint_best_mcp': async ({ args, ck, chainLabel, chainId }) => {
    const endpoints = await readAgentEndpointRows(ck, Number(args.agentId), true)
    const mcp = endpoints.find((e) => e.kind === 'mcp')
    return { agentId: Number(args.agentId), mcpUrl: mcp ? mcp.url : null, source: 'agent_endpoints', chain: chainLabel, chainId }
  },
  'actora_endpoint_status': async ({ args }) => {
    // T7：owner 维度聚合，直接复用 REST（同一查询，避免两处口径漂移）。
    const token = args.access_token as string
    if (!token) return { error: 'access_token required' }
    const res = await fetch(`http://127.0.0.1:${config.port}/api/v1/tenant/endpoints`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok) return { error: `HTTP ${res.status}`, detail: (await res.text()).slice(0, 2000) }
    return res.json()
  },
}
