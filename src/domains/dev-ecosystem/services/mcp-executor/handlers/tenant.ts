// ---------------------------------------------------------------------------
// Actora Gateway — MCP tenant (B-side) handlers
// ---------------------------------------------------------------------------

import { gatewayAuthHeaders, gatewayGet } from '../gateway-client'
import type { ToolHandler } from '../types'

export const tenantHandlers: Record<string, ToolHandler> = {
  'actora_payload_key_list': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const chain = args.chain ? `?chain=${encodeURIComponent(String(args.chain))}` : ''
    return gatewayGet(`/agents/payload-keys/by-agent/${Number(args.agentId)}${chain}`, auth.headers)
  },
  'actora_tenant_plans': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    return gatewayGet('/tenant/plans', auth.headers)
  },
  'actora_tenant_usage': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const days = args.days === undefined ? 30 : Number(args.days)
    return gatewayGet(`/tenant/usage?days=${encodeURIComponent(String(days))}`, auth.headers)
  },
}
