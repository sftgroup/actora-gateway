// ---------------------------------------------------------------------------
// Actora Gateway — 信誉链上读取集中层
// ---------------------------------------------------------------------------
// 把「官方 canonical ReputationRegistry / PaymentReputationOracle / RPC」的读取
// 全部收口到这里，便于：
//   1. reputation-indexer / reputation-lens / mcp-executor 复用同一套调用；
//   2. 单测直接 mock 本模块，不触网。
//
// 地址口径：
//   - 官方 canonical ReputationRegistry 三链（bsc / ethereum / base）同址
//     `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`。sepolia 未部署 canonical，
//     回退到 CHAINS.sepolia.reputationRegistry（legacy，仅供测试网读取）。
//   - PaymentReputationOracle 来自 CHAINS[chain].paymentReputationOracle（空串 = 未部署）。
//     chain-config.ts 的类型尚未声明该可选字段时，用局部结构断言读取，保持零耦合。
// ---------------------------------------------------------------------------

import { createPublicClient, parseAbi } from 'viem'
import type { Address, PublicClient } from 'viem'
import { CHAINS, rpcTransport } from './chain-config'
import type { ChainKey } from './chain-config'
import { CANONICAL_REPUTATION_ABI, CANONICAL_REPUTATION_REGISTRY } from './reputation-abi'

/** PaymentReputationOracle V1/V2（V2 为 V1 超集，见 contracts/src/erc8004-extensions/）。 */
export const PAYMENT_REPUTATION_ORACLE_ABI = parseAbi([
  'function getPaymentReputation(uint256 agentId) view returns (uint256 weight, uint256 settledCount)',
  // P4.3：由 Oracle 合约自身写入 canonical（client = Oracle 地址）。
  'function mirrorToRegistry(uint256 agentId)',
  // V2：免签名订阅结算（证据直读 SubscriptionManager）+ 防重放锚点。
  'function submitSubscriptionSettlement(uint256 agentId, address subscriber, uint256 subscriptionId)',
  'function lastSubscriptionIdOf(address subscriber, uint256 agentId) view returns (uint256)',
])

/** chain-config 中 P3 新增的可选字段（类型可能尚未同步，读侧做结构断言）。 */
interface ChainReputationExtras {
  paymentReputationOracle?: string
  paymentReputationOracleV2?: string
  reputationSyncFromBlock?: number
}

function chainExtras(chain: ChainKey): ChainReputationExtras {
  return CHAINS[chain] as unknown as ChainReputationExtras
}

/** 该链 PaymentReputationOracleV2 地址；空串表示未部署（V2 能力关闭）。 */
export function oracleV2AddressFor(chain: ChainKey): string {
  return (chainExtras(chain).paymentReputationOracleV2 ?? '').trim()
}

/**
 * 该链实际使用的 PaymentReputationOracle 地址：V2 优先，未配置回退 V1。
 * 读聚合信誉 / 镜像 / 提交结算全部经此解析，避免 V2 上线后仍读写旧合约。
 */
export function oracleAddressFor(chain: ChainKey): string {
  return oracleV2AddressFor(chain) || (chainExtras(chain).paymentReputationOracle ?? '').trim()
}

/** 该链 canonical ReputationRegistry 地址（三链同址；sepolia 回退历史地址）。 */
export function reputationAddressFor(chain: ChainKey): string {
  if (chain === 'bsc' || chain === 'ethereum' || chain === 'base') {
    return CANONICAL_REPUTATION_REGISTRY
  }
  return CHAINS[chain].reputationRegistry
}

/** 该链信誉事件历史扫描起始块（0 → 首轮以最新块为起点）。 */
export function reputationSyncFromBlockFor(chain: ChainKey): number {
  return Number(chainExtras(chain).reputationSyncFromBlock ?? 0)
}

// ── viem client 缓存 ────────────────────────────────────────────────────────

const clients: Partial<Record<ChainKey, PublicClient>> = {}

function clientFor(chain: ChainKey): PublicClient {
  if (!clients[chain]) {
    clients[chain] = createPublicClient({ transport: rpcTransport(chain) })
  }
  return clients[chain]!
}

function isAddress(value: string): value is Address {
  return /^0x[0-9a-fA-F]{40}$/.test(value)
}

// ── 归一化返回结构（索引器 / 透镜共用） ─────────────────────────────────────

export interface OracleReputation {
  /** WAD（1e18）定点权重，见 PaymentReputationOracle.getPaymentReputation。 */
  weight: bigint
  settledCount: bigint
}

export interface CanonicalSummary {
  count: number
  value: bigint
  valueDecimals: number
}

export interface CanonicalFeedback {
  value: bigint
  valueDecimals: number
  tag1: string
  tag2: string
  isRevoked: boolean
}

export interface NewFeedbackLog {
  agentId: number
  clientAddress: string
  feedbackIndex: number
  value: string
  valueDecimals: number
  tag1: string
  tag2: string
  endpoint: string
  feedbackUri: string
  feedbackHash: string
  blockNumber: number
  txHash: string
  logIndex: number
}

export interface FeedbackRevokedLog {
  agentId: number
  clientAddress: string
  feedbackIndex: number
  blockNumber: number
  txHash: string
  logIndex: number
}

// ── Oracle 客观分读取 ───────────────────────────────────────────────────────

/**
 * 读取 Oracle 聚合信誉。未部署 / 地址非法 / RPC 失败 → null（调用方按「暂无数据」处理）。
 * 返回值 weight 为 WAD 定点；settledCount 为该 agent 已计入的结算笔数。
 */
export async function readOracleReputation(chain: ChainKey, agentId: number): Promise<OracleReputation | null> {
  const oracle = oracleAddressFor(chain)
  if (!isAddress(oracle)) return null
  try {
    const r = (await clientFor(chain).readContract({
      address: oracle,
      abi: PAYMENT_REPUTATION_ORACLE_ABI,
      functionName: 'getPaymentReputation',
      args: [BigInt(agentId)],
    })) as readonly [bigint, bigint]
    return { weight: r[0], settledCount: r[1] }
  } catch (err) {
    console.warn(`[reputation-chain] getPaymentReputation failed (${chain}#${agentId}):`, (err as Error).message)
    return null
  }
}

// ── canonical ReputationRegistry 读取 ───────────────────────────────────────

/**
 * getSummary 聚合读取。
 * ⚠️ 合约为 `clientAddresses.length === 0` 时 revert，因此空数组直接返回 null，
 *    不发无意义（且必然失败）的 RPC。
 */
export async function readCanonicalSummary(
  chain: ChainKey,
  agentId: number,
  clientAddresses: Address[],
  tag1 = '',
  tag2 = '',
): Promise<CanonicalSummary | null> {
  if (clientAddresses.length === 0) return null
  try {
    const r = (await clientFor(chain).readContract({
      address: reputationAddressFor(chain) as Address,
      abi: CANONICAL_REPUTATION_ABI,
      functionName: 'getSummary',
      args: [BigInt(agentId), clientAddresses, tag1, tag2],
    })) as readonly [bigint, bigint, number]
    return { count: Number(r[0]), value: r[1], valueDecimals: Number(r[2]) }
  } catch (err) {
    console.warn(`[reputation-chain] getSummary failed (${chain}#${agentId}):`, (err as Error).message)
    return null
  }
}

export async function readCanonicalClients(chain: ChainKey, agentId: number): Promise<Address[]> {
  try {
    const r = (await clientFor(chain).readContract({
      address: reputationAddressFor(chain) as Address,
      abi: CANONICAL_REPUTATION_ABI,
      functionName: 'getClients',
      args: [BigInt(agentId)],
    })) as readonly Address[]
    return [...r]
  } catch (err) {
    console.warn(`[reputation-chain] getClients failed (${chain}#${agentId}):`, (err as Error).message)
    return []
  }
}

export async function readCanonicalLastIndex(
  chain: ChainKey,
  agentId: number,
  clientAddress: Address,
): Promise<number> {
  try {
    const r = (await clientFor(chain).readContract({
      address: reputationAddressFor(chain) as Address,
      abi: CANONICAL_REPUTATION_ABI,
      functionName: 'getLastIndex',
      args: [BigInt(agentId), clientAddress],
    })) as bigint
    return Number(r)
  } catch {
    return 0
  }
}

export async function readCanonicalFeedback(
  chain: ChainKey,
  agentId: number,
  clientAddress: Address,
  feedbackIndex: number,
): Promise<CanonicalFeedback | null> {
  try {
    const r = (await clientFor(chain).readContract({
      address: reputationAddressFor(chain) as Address,
      abi: CANONICAL_REPUTATION_ABI,
      functionName: 'readFeedback',
      args: [BigInt(agentId), clientAddress, BigInt(feedbackIndex)],
    })) as readonly [bigint, number, string, string, boolean]
    return {
      value: r[0],
      valueDecimals: Number(r[1]),
      tag1: r[2],
      tag2: r[3],
      isRevoked: r[4],
    }
  } catch {
    return null
  }
}

// ── 索引器链上扫描 ─────────────────────────────────────────────────────────

export async function getLatestReputationBlock(chain: ChainKey): Promise<number> {
  return Number(await clientFor(chain).getBlockNumber())
}

/** 扫描区间内的 NewFeedback 事件（已解码为扁平结构）。 */
export async function getNewFeedbackLogs(
  chain: ChainKey,
  fromBlock: number,
  toBlock: number,
): Promise<NewFeedbackLog[]> {
  const logs = await clientFor(chain).getContractEvents({
    address: reputationAddressFor(chain) as Address,
    abi: CANONICAL_REPUTATION_ABI,
    eventName: 'NewFeedback',
    fromBlock: BigInt(fromBlock),
    toBlock: BigInt(toBlock),
  })
  return logs.map((log) => {
    const a = log.args
    return {
      agentId: Number(a.agentId),
      clientAddress: String(a.clientAddress),
      feedbackIndex: Number(a.feedbackIndex),
      value: (a.value as bigint).toString(),
      valueDecimals: Number(a.valueDecimals),
      tag1: String(a.tag1 ?? ''),
      tag2: String(a.tag2 ?? ''),
      endpoint: String(a.endpoint ?? ''),
      feedbackUri: String(a.feedbackURI ?? ''),
      feedbackHash: String(a.feedbackHash ?? ''),
      blockNumber: Number(log.blockNumber),
      txHash: String(log.transactionHash),
      logIndex: Number(log.logIndex),
    }
  })
}

/** 扫描区间内的 FeedbackRevoked 事件。 */
export async function getFeedbackRevokedLogs(
  chain: ChainKey,
  fromBlock: number,
  toBlock: number,
): Promise<FeedbackRevokedLog[]> {
  const logs = await clientFor(chain).getContractEvents({
    address: reputationAddressFor(chain) as Address,
    abi: CANONICAL_REPUTATION_ABI,
    eventName: 'FeedbackRevoked',
    fromBlock: BigInt(fromBlock),
    toBlock: BigInt(toBlock),
  })
  return logs.map((log) => {
    const a = log.args
    return {
      agentId: Number(a.agentId),
      clientAddress: String(a.clientAddress),
      feedbackIndex: Number(a.feedbackIndex),
      blockNumber: Number(log.blockNumber),
      txHash: String(log.transactionHash),
      logIndex: Number(log.logIndex),
    }
  })
}
