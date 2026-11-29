// ---------------------------------------------------------------------------
// Actora Gateway — MCP agent spec / config handlers (platform DB)
// ---------------------------------------------------------------------------

import { readAgentSpecRow, SPEC_CONFIG_FIELDS } from '../agent-spec'
import type { ToolHandler } from '../types'

export const configHandlers: Record<string, ToolHandler> = {
  'actora_config_get': async ({ args, ck, chainLabel, chainId }) => {
    const spec = await readAgentSpecRow(ck, Number(args.agentId))
    if (!spec) return { error: `AgentSpec not found for #${Number(args.agentId)} on ${chainLabel}` }
    const key = String(args.configKey ?? '')
    const field = SPEC_CONFIG_FIELDS.find((f) => f.key === key)
    if (!field) {
      return {
        error: `unknown config key "${key}"`,
        availableKeys: SPEC_CONFIG_FIELDS.map((f) => f.key),
      }
    }
    const value = spec[key]
    return {
      agentId: Number(args.agentId),
      configKey: key,
      configValue: value === null || value === undefined ? null : value,
      dataType: field.dataType,
      description: field.description,
      isActive: value !== null && value !== undefined,
      source: 'agent_specs',
      chain: chainLabel,
      chainId,
    }
  },
  'actora_config_list': async ({ args, ck, chainLabel, chainId }) => {
    const spec = await readAgentSpecRow(ck, Number(args.agentId))
    if (!spec) return { error: `AgentSpec not found for #${Number(args.agentId)} on ${chainLabel}` }
    return {
      agentId: Number(args.agentId),
      configs: SPEC_CONFIG_FIELDS.map((f) => {
        const value = spec[f.key]
        return {
          configKey: f.key,
          configValue: value === null || value === undefined ? null : value,
          dataType: f.dataType,
          description: f.description,
          isActive: value !== null && value !== undefined,
        }
      }),
      specVersion: spec.spec_version,
      origin: spec.origin,
      updatedAt: spec.updated_at,
      source: 'agent_specs',
      chain: chainLabel,
      chainId,
    }
  },
  'actora_config_set': async ({ args, ck, chainLabel, chainId }) => {
    return {
      _writeOp: true,
      message: 'Config writes are owner-signed on the platform API — not available over MCP.',
      method: 'PATCH',
      endpoint: `/api/v1/agents/${ck}/${Number(args.agentId)}`,
      note: 'Send the owner JWT (Authorization: Bearer …) with { name, description, category, tags, capabilities } to update the AgentSpec.',
      chain: chainLabel,
      chainId,
    }
  },
}
