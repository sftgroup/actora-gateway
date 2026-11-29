// ---------------------------------------------------------------------------
// Actora Gateway — Chain Data Reader (SDK-based)
// ---------------------------------------------------------------------------
// Independent, reusable on-chain read utility for the Gateway. Wraps the
// @actora/sdk `AgentRegistry` / `SubscriptionManager` / `subscribeToEvents`
// primitives (the same logic validated end-to-end against production in
// examples/sdk-chain-read.ts) behind a dual-chain (Sepolia + 内部测试链 L1)
// read-only service. Also re-exports the underlying viem public client so
// callers can do arbitrary contract reads when needed.
//
// Design notes:
//   - Read-only: all write operations require a caller-owned wallet client.
//     The SDK classes require a WalletClient at construction; we pass a
//     well-known placeholder account that is never used for signing.
//   - Lazily caches clients/contracts per chain (single instance exported).
//   - Tolerant tokenURI parsing comes from the SDK (v0.8.1+), matching the
//     agent-indexer behaviour (malformed base64 / unterminated JSON repaired).
// ---------------------------------------------------------------------------

import { createPublicClient, createWalletClient } from 'viem'
import type { Address, PublicClient, WalletClient } from 'viem'
import { AgentRegistry, SubscriptionManager, subscribeToEvents } from '@actora/sdk'
import type { AgentSummary, ActoraChainEvent, ActoraEventType, PlanDetail, SubscriptionDetail } from '@actora/sdk'
import { CHAINS, rpcTransport, isCanonicalIdentity } from './chain-config'
import type { ChainInfo, ChainKey } from './chain-config'
import { ZERO_ADDRESS } from '../lib/constants'
import { getSharedBlockNumber } from './block-head-cache'

export type { ChainKey }

/** Minimal ABI for raw viem reads the SDK does not wrap yet. */
const PLATFORM_FEES_ABI = [
  { name: 'platformFeeCollector', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
] as const

const ERC20_BALANCE_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] },
] as const

// SDK classes require a WalletClient at construction but we never sign —
// construct one without an account (read-only). ChainDataReader is strictly
// read-only; all writes must be done by a caller-owned wallet client.

// ── Logger ─────────────────────────────────────────────────────────────────
// Gateway has no logger lib; console-based with a shared prefix so the chain
// read path is greppable in pm2 logs (`grep "chain-data"`).
export const log = {
  info: (msg: string, ...args: unknown[]) => console.log(`[chain-data] ${msg}`, ...args),
  warn: (msg: string, ...args: unknown[]) => console.warn(`[chain-data] ${msg}`, ...args),
  error: (msg: string, ...args: unknown[]) => console.error(`[chain-data] ${msg}`, ...args),
}

export interface ListAgentsOptions {
  fromId?: number
  toId?: number
  activeOnly?: boolean
  capabilities?: string[]
  batchSize?: number
}

export class ChainDataReader {
  private clients: Partial<Record<ChainKey, PublicClient>> = {}
  private registries: Partial<Record<ChainKey, AgentRegistry>> = {}
  private subscriptions: Partial<Record<ChainKey, SubscriptionManager>> = {}

  /** Resolve chain config; throws on unknown chain. */
  private resolve(chain: ChainKey): ChainInfo {
    const info = CHAINS[chain]
    if (!info) {
      log.warn(`resolve() rejected unknown chain "${chain}"`)
      throw new Error(`Unknown chain: "${chain}". Must be "sepolia", "bsc", "ethereum" or "base".`)
    }
    return info
  }

  /**
   * 链合约是否已部署（IdentityRegistry/SubscriptionManager 地址非 ZERO_ADDRESS）。
   * ethereum/base 为预留链，未部署前返回 false，调用方应返回 pending/空结果。
   */
  isChainConfigured(chain: ChainKey): boolean {
    const info = CHAINS[chain]
    return !!info && info.identityRegistry !== ZERO_ADDRESS && info.subscriptionManager !== ZERO_ADDRESS
  }

  /** Cached viem public client for a chain. */
  getPublicClient(chain: ChainKey): PublicClient {
    const key = this.resolve(chain)
    if (!this.clients[chain]) {
      this.clients[chain] = createPublicClient({ transport: rpcTransport(chain) }) as unknown as PublicClient
      log.info(`public client created (chain=${chain}, rpc=${key.rpcUrl})`)
    }
    return this.clients[chain]!
  }

  // SDK requires a WalletClient at construction; we never sign, so the client
  // is created without an account. Casts: viem's factory functions return a
  // wider type than the SDK's (account=undefined) PublicClient/WalletClient.
  private makeReadonlyWallet(chain: ChainKey): WalletClient {
    return createWalletClient({ transport: rpcTransport(chain) }) as unknown as WalletClient
  }

  /** Current block number of a chain. */
  async getBlockNumber(chain: ChainKey): Promise<number> {
    // 走跨进程共享缓存（Redis），避免各单元重复请求 eth_blockNumber。
    const bn = await getSharedBlockNumber(chain, async () => Number(await this.getPublicClient(chain).getBlockNumber()))
    log.info(`getBlockNumber(chain=${chain}) → ${bn}`)
    return bn
  }

  private getRegistry(chain: ChainKey): AgentRegistry {
    if (!this.registries[chain]) {
      const info = this.resolve(chain)
      this.registries[chain] = new AgentRegistry({
        contractAddress: info.identityRegistry as Address,
        publicClient: this.getPublicClient(chain),
        walletClient: createWalletClient({ transport: rpcTransport(chain) }),
        // canonical ERC-8004 无全量视图，日志派生（Registered/Transfer）从部署块起扫
        fromBlock: info.identitySyncFromBlock,
      })
      log.info(`AgentRegistry ready (chain=${chain}, address=${info.identityRegistry})`)
    }
    return this.registries[chain]!
  }

  private getSubscription(chain: ChainKey): SubscriptionManager {
    if (!this.subscriptions[chain]) {
      const info = this.resolve(chain)
      this.subscriptions[chain] = new SubscriptionManager({
        contractAddress: info.subscriptionManager as Address,
        publicClient: this.getPublicClient(chain),
        walletClient: this.makeReadonlyWallet(chain),
      })
      log.info(`SubscriptionManager ready (chain=${chain}, address=${info.subscriptionManager})`)
    }
    return this.subscriptions[chain]!
  }

  // ── IdentityRegistry reads ──────────────────────────────────────────────

  /** Total number of registered agents (monotonic max agent ID). */
  async totalAgents(chain: ChainKey): Promise<number> {
    // canonical 共享单例的 totalAgents 需要全量日志推导（38 万+），对外只暴露我们索引的白名单规模。
    if (isCanonicalIdentity(chain)) {
      const n = CHAINS[chain].agentWhitelist.length
      log.info(`totalAgents(chain=${chain}, canonical) → ${n} (whitelist)`)
      return n
    }
    const n = await this.getRegistry(chain).totalAgents()
    log.info(`totalAgents(chain=${chain}) → ${n}`)
    return n
  }

  /**
   * Batch-read agents in a contiguous ID range with optional filters
   * (equivalent to SDK `getAllAgents`; tolerant of malformed tokenURIs).
   */
  async listAgents(chain: ChainKey, options: ListAgentsOptions = {}): Promise<AgentSummary[]> {
    const t0 = Date.now()
    try {
      // canonical：只遍历白名单（避免 SDK 从 0 扫到 38 万），逐 id 直读。
      if (isCanonicalIdentity(chain)) {
        const from = options.fromId ?? Number.NEGATIVE_INFINITY
        const to = options.toId ?? Number.POSITIVE_INFINITY
        const picked = CHAINS[chain].agentWhitelist.filter((id) => id >= from && id <= to)
        const registry = this.getRegistry(chain)
        const agents: AgentSummary[] = []
        for (const id of picked) {
          const [agent] = await registry.getAllAgents({ ...options, fromId: id, toId: id, batchSize: 1 })
          if (agent) agents.push(agent)
        }
        log.info(`listAgents(chain=${chain}, canonical) → ${agents.length}/${picked.length} in ${Date.now() - t0}ms`)
        return agents
      }
      const agents = await this.getRegistry(chain).getAllAgents(options)
      log.info(
        `listAgents(chain=${chain}, ${JSON.stringify(options)}) → ${agents.length} agents in ${Date.now() - t0}ms`
      )
      return agents
    } catch (err) {
      log.error(`listAgents(chain=${chain}, ${JSON.stringify(options)}) failed: ${(err as Error).message}`)
      throw err
    }
  }

  /** Structured metadata for one agent (on-chain attrs + tokenURI JSON). */
  async getAgentMetadata(chain: ChainKey, agentId: number) {
    try {
      const meta = await this.getRegistry(chain).getAgentMetadata(agentId)
      log.info(`getAgentMetadata(chain=${chain}, agentId=${agentId}) → name="${meta.name}" isActive=${meta.isActive}`)
      return meta
    } catch (err) {
      log.error(`getAgentMetadata(chain=${chain}, agentId=${agentId}) failed: ${(err as Error).message}`)
      throw err
    }
  }

  /** 原始链上属性（含 encryptedPayloadCid / eciesEncryptedKey / payload_key_id）。 */
  async getAgentAttributes(chain: ChainKey, agentId: number): Promise<Record<string, string>> {
    return await this.getRegistry(chain).getAttributes(agentId)
  }

  /** Check if an agent ID exists on-chain. */
  async agentExists(chain: ChainKey, agentId: number): Promise<boolean> {
    const ok = await this.getRegistry(chain).agentExists(agentId)
    log.info(`agentExists(chain=${chain}, agentId=${agentId}) → ${ok}`)
    return ok
  }

  /**
   * On-chain tokenURI for one agent.
   * 与 listAgents 不同：canonical 链上 agentId 远大于白名单规模，listAgents 会按白名单
   * 过滤 → 自发布 Agent 会被漏掉（tokenURI 读成 null）。这里直接读 NFT。
   */
  async getTokenURI(chain: ChainKey, agentId: number): Promise<string | null> {
    try {
      return await this.getRegistry(chain).tokenURI(agentId)
    } catch (err) {
      log.warn(`getTokenURI(chain=${chain}, agentId=${agentId}) failed: ${(err as Error).message}`)
      return null
    }
  }

  /** All agent IDs owned by an address. */
  async getAgentsByOwner(chain: ChainKey, owner: Address): Promise<number[]> {
    const ids = await this.getRegistry(chain).getAgentsByOwner(owner)
    log.info(`getAgentsByOwner(chain=${chain}, owner=${owner}) → ${ids.length} ids`)
    return ids
  }

  // ── SubscriptionManager reads ───────────────────────────────────────────

  /** Full plan details; `price` is a bigint (convert to string for JSON). */
  async getPlan(chain: ChainKey, planId: number): Promise<PlanDetail> {
    try {
      const plan = await this.getSubscription(chain).getPlan(planId)
      log.info(
        `getPlan(chain=${chain}, planId=${planId}) → agentId=${plan.agentId} price=${plan.price} period="${plan.period}" active=${plan.active}`
      )
      return plan
    } catch (err) {
      log.error(`getPlan(chain=${chain}, planId=${planId}) failed: ${(err as Error).message}`)
      throw err
    }
  }

  /** Whether a wallet has an active subscription for an agent. */
  async hasActiveSubscription(chain: ChainKey, subscriber: Address, agentId: number): Promise<boolean> {
    const active = await this.getSubscription(chain).hasActiveSubscription(subscriber, agentId)
    log.info(`hasActiveSubscription(chain=${chain}, subscriber=${subscriber}, agentId=${agentId}) → ${active}`)
    return active
  }

  /** Full subscription detail for one subscription ID. */
  async getSubscriptionDetail(chain: ChainKey, subscriptionId: number): Promise<SubscriptionDetail | null> {
    try {
      const d = await this.getSubscription(chain).getSubscriptionDetail(subscriptionId)
      log.info(`getSubscriptionDetail(chain=${chain}, subscriptionId=${subscriptionId}) → agentId=${d.agentId} status=${d.status}`)
      return d
    } catch (err) {
      log.error(`getSubscriptionDetail(chain=${chain}, subscriptionId=${subscriptionId}) failed: ${(err as Error).message}`)
      return null
    }
  }

  /** All subscription IDs owned by a wallet (v2: uint256[] of IDs). */
  async getUserSubscriptions(chain: ChainKey, user: Address): Promise<number[]> {
    const ids = await this.getSubscription(chain).getUserSubscriptions(user)
    log.info(`getUserSubscriptions(chain=${chain}, user=${user}) → ${ids.length} ids`)
    return ids
  }

  /** Platform fee in basis points. */
  async platformFeeBps(chain: ChainKey): Promise<number> {
    const fee = await this.getSubscription(chain).getPlatformFeeBps()
    log.info(`platformFeeBps(chain=${chain}) → ${fee}`)
    return fee
  }

  /**
   * Platform fees held by the fee collector for a token
   * (address(0) = native ETH/内部测试币).
   *
   * ERC8004SubscriptionManager pushes fees to `platformFeeCollector` at payment
   * time (no escrow), so the collector balance is the protocol's fee revenue.
   */
  async platformFeesCollected(chain: ChainKey, token: Address = ZERO_ADDRESS): Promise<bigint> {
    const info = this.resolve(chain)
    const publicClient = this.getPublicClient(chain)
    const collector = await publicClient.readContract({
      address: info.subscriptionManager as Address,
      abi: PLATFORM_FEES_ABI,
      functionName: 'platformFeeCollector',
    }) as Address

    const fees = token === ZERO_ADDRESS
      ? await publicClient.getBalance({ address: collector })
      : await publicClient.readContract({
          address: token,
          abi: ERC20_BALANCE_ABI,
          functionName: 'balanceOf',
          args: [collector],
        }) as bigint

    log.info(`platformFeesCollected(chain=${chain}, token=${token}) → ${fees}`)
    return fees
  }

  /** 原生币余额（归集 worker / settler 水位检查）。 */
  async getNativeBalance(chain: ChainKey, owner: string): Promise<bigint> {
    return this.getPublicClient(chain).getBalance({ address: owner as Address })
  }

  /** ERC-20 余额（归集 worker / 存款对账脚本）。 */
  async getErc20Balance(chain: ChainKey, token: string, owner: string): Promise<bigint> {
    return await this.getPublicClient(chain).readContract({
      address: token as Address,
      abi: ERC20_BALANCE_ABI,
      functionName: 'balanceOf',
      args: [owner as Address],
    }) as bigint
  }

  // ── Event stream ────────────────────────────────────────────────────────

  /**
   * Watch on-chain events (Transfer / AgentRegistered on IdentityRegistry,
   * PlanCreated / SubscriptionCreated on SubscriptionManager). Returns an unsubscribe fn.
   */
  async watchEvents(
    chain: ChainKey,
    events: ActoraEventType[],
    onEvent: (event: ActoraChainEvent) => void,
    fromBlock?: number
  ): Promise<() => void> {
    const info = this.resolve(chain)
    log.info(`watchEvents started (chain=${chain}, events=${events.join(',')}${fromBlock !== undefined ? `, fromBlock=${fromBlock}` : ''})`)
    const unwatch = await subscribeToEvents(this.getPublicClient(chain), {
      identityRegistryAddress: info.identityRegistry as Address,
      subscriptionManagerAddress: info.subscriptionManager as Address,
      events,
      onEvent,
      fromBlock,
    })
    return () => {
      unwatch()
      log.info(`watchEvents stopped (chain=${chain}, events=${events.join(',')})`)
    }
  }
}

/** Singleton instance shared across Gateway routes/services. */
export const chainDataReader = new ChainDataReader()
