// ---------------------------------------------------------------------------
// Actora U3 — G2 identity-market 适配层
// ---------------------------------------------------------------------------
// 本地函数保持原 import；U3_REMOTE_CALLS=1 时改走 G2 内部端点
// （模块级 `{ fn, args }` 契约，见 gateway/src/routes/internal-agent-access.ts）。
// 失败语义与原实现对齐：listOwned → []，access → 未放行，isFree → false。
// ---------------------------------------------------------------------------

import * as agentAccess from '../../services/agent-access'
import * as freeAgent from '../../services/free-agent'
import type { ChainKey } from '../../services/chain-config'
import { remoteCallsEnabled } from './config'
import { postJson } from './http'

export type { AgentAccessResolution } from '../../services/agent-access'

export const listOwnedAgentIds: typeof agentAccess.listOwnedAgentIds = async (chain, owner) => {
  if (!remoteCallsEnabled()) return agentAccess.listOwnedAgentIds(chain, owner)
  try {
    const out = await postJson<unknown>('identityListOwned', {
      fn: 'listOwnedAgentIds',
      args: { chain, owner },
    })
    return Array.isArray(out) ? out.map(Number).filter((id) => Number.isInteger(id)) : []
  } catch {
    return []
  }
}

export const resolveAgentAccess: typeof agentAccess.resolveAgentAccess = async (
  subscriber,
  agentId,
  chain,
) => {
  if (!remoteCallsEnabled()) return agentAccess.resolveAgentAccess(subscriber, agentId, chain)
  try {
    const out = await postJson<{ chain?: string; granted?: boolean }>(
      'identityResolveAccess',
      { fn: 'resolveAgentAccess', args: { subscriber, agentId, chain } },
    )
    return {
      chain: (typeof out.chain === 'string' ? out.chain : chain ?? 'bsc') as ChainKey,
      granted: out.granted === true,
    }
  } catch {
    return { chain: (chain ?? 'bsc') as ChainKey, granted: false }
  }
}

export const isFreeAgent: typeof freeAgent.isFreeAgent = async (agentId, chain) => {
  if (!remoteCallsEnabled()) return freeAgent.isFreeAgent(agentId, chain)
  try {
    const out = await postJson<unknown>('identityIsFree', {
      fn: 'isFreeAgent',
      args: { agentId, chain },
    })
    return out === true
  } catch {
    return false
  }
}
