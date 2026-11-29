// ---------------------------------------------------------------------------
// Actora Gateway — MCP reputation handlers (official canonical ERC-8004)
// ---------------------------------------------------------------------------

import type { Address } from 'viem'
import { ZERO_ADDRESS } from '../../../../../lib/constants'
import { isEvmAddress } from '../../../../../lib/address'
import { reputationChainPort } from '../../../../../shared/contracts'
import type { ToolHandler } from '../types'

// 口径 A：有 Oracle 时只采信 Oracle；否则回退到 getClients 的全量 client
// （过滤零地址）。getSummary 的 clients 不得为空（合约会 revert），空数组
// 直接返回 0 条，不做无意义调用。
export const reputationHandlers: Record<string, ToolHandler> = {
  'actora_reputation_get': async ({ args, ck, chainLabel, chainId }) => {
    const agentId = Number(args.agentId)
    const port = reputationChainPort()
    const oracle = port.oracleAddressFor(ck)
    const clients = isEvmAddress(oracle)
      ? [oracle as Address]
      : (await port.readCanonicalClients(ck, agentId)).filter(a => a.toLowerCase() !== ZERO_ADDRESS)
    const summary = await port.readCanonicalSummary(ck, agentId, clients, '', '')
    // summaryValue / 10^summaryValueDecimals 归一到自然单位（0–100 分口径）。
    const averageScore = summary ? Number(summary.value) / 10 ** summary.valueDecimals : 0
    return { agentId, averageScore, reviewCount: summary?.count ?? 0, chain: chainLabel, chainId }
  },
  'actora_reputation_reviews': async ({ args, ck, chainLabel, chainId }) => {
    const agentId = Number(args.agentId)
    const port = reputationChainPort()
    const clients = (await port.readCanonicalClients(ck, agentId))
      .filter(a => a.toLowerCase() !== ZERO_ADDRESS)
    const reviews: any[] = []
    for (const client of clients) {
      const lastIdx = await port.readCanonicalLastIndex(ck, agentId, client)
      for (let i = 1; i <= lastIdx; i++) {
        const fb = await port.readCanonicalFeedback(ck, agentId, client, i)
        if (fb) {
          reviews.push({
            reviewer: client,
            score: Number(fb.value) / 10 ** fb.valueDecimals,
            tag1: fb.tag1,
            tag2: fb.tag2,
            isRevoked: fb.isRevoked,
          })
        }
      }
    }
    return { agentId, reviews, chain: chainLabel, chainId }
  },
  'actora_reputation_rate': async ({ ck, chainLabel, chainId }) => {
    return { _writeOp: true, message: `WRITE. Rate via wallet client on ${chainLabel}.`, contract: reputationChainPort().reputationAddressFor(ck), chain: chainLabel, chainId }
  },
}
