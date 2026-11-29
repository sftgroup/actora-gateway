// ---------------------------------------------------------------------------
// Actora Gateway — MCP tool handler registry
// ---------------------------------------------------------------------------

import type { ToolHandler } from '../types'
import { agentCallHandler } from './agent-call'
import { a2aHandlers } from './a2a'
import { centralHandlers } from './central'
import { configHandlers } from './config'
import { endpointHandlers } from './endpoint'
import { gatewayHandlers } from './gateway'
import { identityHandlers } from './identity'
import { listingHandlers } from './listing'
import { reputationHandlers } from './reputation'
import { subscriptionHandlers } from './subscription'
import { tenantHandlers } from './tenant'

export const handlers: Record<string, ToolHandler> = {
  ...identityHandlers,
  ...subscriptionHandlers,
  ...centralHandlers,
  ...a2aHandlers,
  ...reputationHandlers,
  ...configHandlers,
  ...endpointHandlers,
  ...gatewayHandlers,
  ...listingHandlers,
  ...tenantHandlers,
  'actora_agent_call': agentCallHandler,
}
