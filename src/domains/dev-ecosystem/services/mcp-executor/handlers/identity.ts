// ---------------------------------------------------------------------------
// Actora Gateway — MCP identity tool handlers (SDK-backed via ChainDataReader)
// ---------------------------------------------------------------------------

import { config } from '../../../../../config'
import { listOwnedAgentIds } from '../../../../../entries/u3-http-clients/identity-market'
import { chainDataReader } from '../../../../../services/chain-data-reader'
import { isCanonicalIdentity } from '../../../../../services/chain-config'
import type { ToolHandler } from '../types'

export const identityHandlers: Record<string, ToolHandler> = {
  'actora_identity_list': async ({ args, ck, chainLabel, chainId }) => {
    const owner = args.ownerAddress as string
    const ids = await listOwnedAgentIds(ck, owner)
    return { agentIds: ids, owner, chain: chainLabel, chainId }
  },
  'actora_identity_get': async ({ args, ck, chainLabel, chainId }) => {
    const agentId = Number(args.agentId)
    const exists = await chainDataReader.agentExists(ck, agentId)
    // canonical 链上 agentId（十几万～几十万）远大于白名单规模，listAgents 会按白名单
    // 过滤 → 自发布 Agent 的 tokenURI 被读成 null。直读 NFT 即可绕过白名单。
    const tokenURI = exists ? await chainDataReader.getTokenURI(ck, agentId) : null
    return { agentId, exists, tokenURI, chain: chainLabel, chainId }
  },
  'actora_identity_exists': async ({ args, ck, chainLabel, chainId }) => {
    return { exists: await chainDataReader.agentExists(ck, Number(args.agentId)), chain: chainLabel, chainId }
  },
  'actora_identity_total_count': async ({ ck, chainLabel, chainId }) => {
    const total = await chainDataReader.totalAgents(ck)
    // canonical 注册表是跨项目共享单例，全量计数需要扫 38 万+ 日志，因此这里返回的是
    // 平台索引白名单规模。用 scope 明确口径，避免调用方误当成链上总量。
    return { totalAgents: total, scope: isCanonicalIdentity(ck) ? 'whitelist' : 'registry', chain: chainLabel, chainId }
  },
  'actora_identity_list_all': async ({ args, ck, chainLabel, chainId }) => {
    const total = await chainDataReader.totalAgents(ck)
    if (total <= 0) return { agents: [], total: 0, chain: chainLabel, chainId }
    const fromId = Math.max(1, Number(args.fromId ?? 1))
    const toId = Math.min(total, Number(args.toId ?? total))
    const activeOnly = args.activeOnly === true || args.activeOnly === 'true'
    const capabilities = String(args.capabilities ?? '')
      .split(',').map(s => s.trim()).filter(Boolean)

    const agents = await chainDataReader.listAgents(ck, {
      fromId,
      toId,
      activeOnly,
      capabilities: capabilities.length > 0 ? capabilities : undefined,
      batchSize: config.agentsIndexBatchSize,
    })
    return { agents, total: agents.length, range: { fromId, toId }, chain: chainLabel, chainId }
  },
  'actora_identity_metadata': async ({ args, ck, chainLabel, chainId }) => {
    const agentId = Number(args.agentId)
    // 不能用 listAgents 判存在：canonical 的 listAgents 只遍历白名单，而自发布 /
    // 第三方 Agent 的 ID 不在白名单里，会被误判为 exists=false。直读链上即可。
    const exists = await chainDataReader.agentExists(ck, agentId)
    if (!exists) return { agentId, exists: false, chain: chainLabel, chainId }
    const meta = await chainDataReader.getAgentMetadata(ck, agentId)
    return { agentId, ...meta, exists: true, chain: chainLabel, chainId }
  },
  'actora_identity_register': async ({ chain, chainLabel, chainId }) => {
    return { _writeOp: true, message: `WRITE. Use a wallet client to sign and submit to ${chainLabel}.`, contract: chain.identityRegistry, chain: chainLabel, chainId }
  },
}
