// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / chain registry helpers
// ---------------------------------------------------------------------------
// Chain-level primitives: default market chain, configured check, whitelist
// filtering, provider selection, registry flavor detection and its cache.
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { ZERO_ADDRESS } from '../../lib/constants'
import { CHAINS, getProvider, isCanonicalIdentity, type ChainKey } from '../chain-config'

/** 默认链（未显式指定时同步的对外市场默认链）。 */
export const DEFAULT_CHAIN: ChainKey = 'bsc'

/** 链是否已开通（IdentityRegistry + SubscriptionManager 均已配置真实地址）。 */
export function chainConfigured(chain: ChainKey): boolean {
  return CHAINS[chain].identityRegistry !== ZERO_ADDRESS && CHAINS[chain].subscriptionManager !== ZERO_ADDRESS
}

/**
 * 该 agentId 是否允许进入索引：legacy 链全收；canonical 共享单例只收白名单，
 * 避免 watcher 把外部项目铸造的 agent 写进我们的 agents 表。
 */
export function isIndexableAgent(chain: ChainKey, agentId: number): boolean {
  if (!isCanonicalIdentity(chain)) return true
  return CHAINS[chain].agentWhitelist.includes(agentId)
}

/** 按链选择 RPC provider（进程内单例，带 Keel 鉴权头；勿每次 new，会泄漏重试循环）。 */
export function chainProvider(chain: ChainKey): ethers.JsonRpcProvider {
  return getProvider(chain)
}

/**
 * 注册表实现风格（缓存）：
 *   - `legacy`  ：历史一代 / 早期 draft（有 `totalAgents` / `getAgentMetadata` 全量视图）
 *   - `standard`：canonical ERC-8004（无全量视图，owner 走 `ownerOf`，属性逐个 `getMetadata`，
 *                 ID 由 `Transfer` 日志派生，且为 0-based）
 * 探测方式：试读 `totalAgents()` —— 成功→legacy、revert→standard。结果按链缓存。
 */
export type RegistryFlavor = 'legacy' | 'standard'
const flavorCache = new Map<string, RegistryFlavor>()

/**
 * 判断错误是否为「合约 revert」（函数不存在 / 调用被拒绝），而非网络 / 传输错误。
 *
 * flavor 探测**只在确定 revert 时**才判定为 canonical：否则一次 RPC 限流 / 超时会把
 * legacy 链（BSC/ETH/Base）误判为 standard → 改用 `Registered` 日志派生（legacy 无该
 * 事件）→ 读到 0 个 agent 且被永久缓存，直到重启。传输类错误应上抛重试。
 */
function isRevertError(err: unknown): boolean {
  let cur: unknown = err
  for (let i = 0; i < 6 && cur; i++) {
    const e = cur as { name?: string; message?: string; cause?: unknown }
    if (typeof e.name === 'string' && /revert/i.test(e.name)) return true
    if (typeof e.message === 'string' && /revert/i.test(e.message)) return true
    cur = e.cause
  }
  return false
}

export async function detectFlavor(chain: ChainKey, contract: ethers.Contract): Promise<RegistryFlavor> {
  const cacheKey = `${chain}:${CHAINS[chain].identityRegistry.toLowerCase()}`
  const cached = flavorCache.get(cacheKey)
  if (cached) return cached

  let flavor: RegistryFlavor
  try {
    await contract.totalAgents()
    flavor = 'legacy'
  } catch (err) {
    if (!isRevertError(err)) throw err  // 传输错误：不缓存、上抛重试
    flavor = 'standard'
  }
  flavorCache.set(cacheKey, flavor)
  return flavor
}
