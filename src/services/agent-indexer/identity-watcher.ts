// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / IdentityRegistry Transfer watcher
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { ZERO_ADDRESS } from '../../lib/constants'
import { CHAINS, MARKET_CHAINS, isCanonicalIdentity } from '../chain-config'
import { chainConfigured, chainProvider, isIndexableAgent } from './chain'
import { IDENTITY_ABI } from './abi'
import { syncAgentId, removeAgent } from './agents'
import { startLogPoller } from './poller'
import { AGENT_TRANSFER_CURSOR } from './logs'

/**
 * Watch IdentityRegistry Transfer events on all market chains and keep the
 * agents table fresh:
 * - mint / ownership transfer (to != 0x0) → upsert the agent (re-reads chain state)
 * - burn (to == 0x0) → remove the agent row
 * Covers AgentRegistered indirectly (mint emits Transfer from 0x0).
 */
export function startAgentTransferWatchers(): void {
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) {
      console.warn(`[agent-indexer] ${chain} not configured yet — agent watcher skipped`)
      continue
    }

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].identityRegistry, IDENTITY_ABI, provider)

    // canonical 是跨项目共享单例（BSC 38 万+ agent），全量 Transfer 每秒都有大量
    // 无关日志；必须把白名单 tokenId 下推到 topic3 由 RPC 过滤，否则单次 getLogs
    // 就会因结果条数超限被上游拒绝（`limit exceeded`）。白名单为空时直接不订阅
    // （身份/归属由 syncAgents 白名单同步 + reconcileAllAgentOwners 兜底）。
    const whitelist = CHAINS[chain].agentWhitelist
    const canonical = isCanonicalIdentity(chain)
    const extraTopics = canonical
      ? [null, null, whitelist.map((id) => ethers.toBeHex(id, 32))]
      : undefined

    if (canonical && whitelist.length === 0) {
      console.warn(
        `[agent-indexer] ${chain} identity is canonical but CANONICAL_AGENT_WHITELIST is empty — agent Transfer watcher skipped`
      )
      continue
    }

    startLogPoller({
      label: `agent Transfer [${chain}]`,
      chain,
      provider,
      contract,
      filter: contract.filters.Transfer(),
      extraTopics,
      onLog: async (log) => {
        const to = String(log.args.to)
        const agentId = Number(log.args.tokenId)
        if (!isIndexableAgent(chain, agentId)) return
        if (to.toLowerCase() === ZERO_ADDRESS) {
          await removeAgent(agentId, chain)
          return
        }
        // 抛错则整块重试（游标不前进），避免「事件丢了但游标已过」的静默滞后。
        const ok = await syncAgentId(agentId, chain)
        if (!ok) console.warn(`[agent-indexer] sync returned nothing for #${agentId} on ${chain}`)
      },
      // 游标持久化：重启后从上次扫到的块续扫，不再丢弃停机窗口内的 Transfer。
      // 首次运行（无游标）从链头开始而不是 `identitySyncFromBlock`：那是全量同步的
      // 起点，BSC 上意味着 160 万块、800 次 getLogs，会和 agent-discovery / 订阅
      // 轮询抢 60 rpm 的公共 RPC。历史归属由启动时的 reconcileAllAgentOwners 兜底。
      cursor: { name: AGENT_TRANSFER_CURSOR, chain, fromBlock: 0 },
    })

    console.log(`[agent-indexer] Event-driven sync watcher started for ${chain}`)
  }
}
