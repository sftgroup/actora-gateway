// ---------------------------------------------------------------------------
// Actora Gateway — MCP marketplace listing handlers (developer-facing)
// ---------------------------------------------------------------------------

import { gatewayAuthHeaders, gatewayDelete, gatewayGet, gatewayPost, gatewayPut } from '../gateway-client'
import type { ToolHandler } from '../types'

export const listingHandlers: Record<string, ToolHandler> = {
  'actora_listing_get': async ({ args }) => {
    const chainKey = String(args.chain ?? 'bsc').toLowerCase()
    return gatewayGet(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}`, {})
  },
  'actora_listing_set': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const body: Record<string, unknown> = {}
    for (const key of ['endpoint', 'protocol', 'visibility', 'pricingType', 'paymentLinkUrl'] as const) {
      if (args[key] !== undefined) body[key] = args[key]
    }
    if (args.priceUsdCents !== undefined) body.priceUsdCents = Number(args.priceUsdCents)
    if (args.tags !== undefined) body.tags = args.tags
    const chainKey = String(args.chain ?? 'bsc').toLowerCase()
    return gatewayPut(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}`, auth.headers, body)
  },
  'actora_listing_price': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const body: Record<string, unknown> = {}
    if (args.pricingType !== undefined) body.pricingType = args.pricingType
    if (args.priceUsdCents !== undefined) body.priceUsdCents = Number(args.priceUsdCents)
    const chainKey = String(args.chain ?? 'bsc').toLowerCase()
    return gatewayPut(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}/pricing`, auth.headers, body)
  },
  'actora_listing_delist': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const chainKey = String(args.chain ?? 'bsc').toLowerCase()
    return gatewayDelete(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}`, auth.headers)
  },
  'actora_endpoint_probe': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const chainKey = String(args.chain ?? 'bsc').toLowerCase()
    return gatewayPost(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}/probe`, auth.headers, {})
  },
}
