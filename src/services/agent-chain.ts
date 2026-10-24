// ---------------------------------------------------------------------------
// Actora Gateway — Agent Chain Reads (ERC-8004 IdentityRegistry)
// ---------------------------------------------------------------------------
// P2 后端唯一链读入口：认领 / 上架 / 发现器都经本文件读链，便于单测整体 mock。
// 只依赖 CHAINS[chain] + rpcTransport(chain)（带 Keel `Authorization: Bearer` 鉴权头），
// 不使用公共节点裸 URL。
// ---------------------------------------------------------------------------

import { createPublicClient, parseAbiItem } from 'viem'
import type { Address, PublicClient } from 'viem'
import { CHAINS, rpcTransport } from './chain-config'
import { ZERO_ADDRESS } from '../lib/constants'

/** P2 只处理三条生产链（sepolia 测试网不进候选池 / 市场）。 */
export type AgentChainKey = 'bsc' | 'ethereum' | 'base'

export const AGENT_CHAIN_KEYS: readonly AgentChainKey[] = ['bsc', 'ethereum', 'base']

/** 官方 ERC-8004 canonical IdentityRegistry（BSC / Ethereum / Base 三链同址）。 */
const CANONICAL_IDENTITY_REGISTRY = '0x8004A169FB4a3325136EB29fA0CeB6D2e539a432'

/** 链名归一化：非 bsc/ethereum/base 一律 null（调用方必须拒绝）。 */
export function parseAgentChain(value: unknown): AgentChainKey | null {
  const raw = String(value ?? '').trim().toLowerCase()
  return (AGENT_CHAIN_KEYS as readonly string[]).includes(raw) ? (raw as AgentChainKey) : null
}

/**
 * agentId 校验：正整数，且不超过 PostgreSQL INTEGER 上限（列定义为 INTEGER）。
 * 非法返回 null。
 */
export function parseAgentId(value: unknown): number | null {
  const raw = typeof value === 'number' ? String(value) : String(value ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) return null
  return id
}

/**
 * 该链实际使用的 IdentityRegistry 地址。
 * 生产环境通过 IDENTITY_REGISTRY_<CHAIN> 指向官方 canonical 单例；若该链尚未
 * 配置（默认 ZERO_ADDRESS），回退到三链同址的 canonical 地址，避免发现器在
 * Ethereum / Base 上静默空转。不修改 config.ts / chain-config.ts。
 */
export function identityRegistryFor(chain: AgentChainKey): Address {
  const configured = CHAINS[chain]?.identityRegistry
  if (configured && configured.toLowerCase() !== ZERO_ADDRESS) return configured as Address
  return CANONICAL_IDENTITY_REGISTRY
}

/** canonical IdentityRegistry 的 Registered 事件（owner 字段即注册时的 owner）。 */
const REGISTERED_EVENT = parseAbiItem(
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
)

const OWNER_OF_ABI = parseAbiItem('function ownerOf(uint256 agentId) view returns (address)')
const AGENT_WALLET_ABI = parseAbiItem('function getAgentWallet(uint256 agentId) view returns (address)')

export interface AgentRegisteredEvent {
  chain: AgentChainKey
  agentId: bigint
  owner: string
  tokenURI: string
  blockNumber: bigint
  txHash: string
}

const clients: Partial<Record<AgentChainKey, PublicClient>> = {}

function clientFor(chain: AgentChainKey): PublicClient {
  if (!clients[chain]) {
    clients[chain] = createPublicClient({ transport: rpcTransport(chain) }) as unknown as PublicClient
  }
  return clients[chain]!
}

/** ownerOf(agentId)；revert（未铸造 / 已销毁）或链读失败 → null。 */
export async function readAgentOwner(chain: AgentChainKey, agentId: bigint): Promise<string | null> {
  try {
    const owner = await clientFor(chain).readContract({
      address: identityRegistryFor(chain),
      abi: [OWNER_OF_ABI] as const,
      functionName: 'ownerOf',
      args: [agentId],
    })
    return owner ? String(owner) : null
  } catch {
    return null
  }
}

/** getAgentWallet(agentId)；未绑定（零地址 / revert / 读失败）→ null。 */
export async function readAgentWallet(chain: AgentChainKey, agentId: bigint): Promise<string | null> {
  try {
    const wallet = await clientFor(chain).readContract({
      address: identityRegistryFor(chain),
      abi: [AGENT_WALLET_ABI] as const,
      functionName: 'getAgentWallet',
      args: [agentId],
    })
    if (!wallet) return null
    const addr = String(wallet)
    return addr.toLowerCase() === ZERO_ADDRESS ? null : addr
  } catch {
    return null
  }
}

/** 区间扫描 Registered 事件（区间由调用方控制，避免 Keel 无 archive 时超限）。 */
export async function readRegisteredEvents(
  chain: AgentChainKey,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<AgentRegisteredEvent[]> {
  const logs = await clientFor(chain).getLogs({
    address: identityRegistryFor(chain),
    event: REGISTERED_EVENT,
    fromBlock,
    toBlock,
  })

  const events: AgentRegisteredEvent[] = []
  for (const log of logs) {
    const args = (log as any).args as
      | { agentId?: bigint; agentURI?: string; owner?: string }
      | undefined
    if (!args?.agentId) continue
    events.push({
      chain,
      agentId: args.agentId,
      owner: args.owner ?? '',
      tokenURI: args.agentURI ?? '',
      blockNumber: log.blockNumber,
      txHash: log.transactionHash,
    })
  }
  return events
}

/** 该链最新区块号。 */
export async function latestBlockNumber(chain: AgentChainKey): Promise<bigint> {
  return clientFor(chain).getBlockNumber()
}
