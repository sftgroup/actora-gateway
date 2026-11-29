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
import type { ReputationChainPort } from '../shared/contracts'
import { CANONICAL_REPUTATION_ABI, CANONICAL_REPUTATION_REGISTRY } from './reputation-abi'
import { getSharedBlockNumber } from './block-head-cache'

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

// ── 严格读取（/internal/v1 契约用）───────────────────────────────────────────
// 既有 read* 函数把失败归一为 null / []（供索引器、透镜「暂无数据」使用）；
// 内部端点需要区分「无数据」与「未部署 / 超时 / RPC 失败」，因此另开严格版本，
// 共同点：都只读链上状态，不改变任何声誉计算口径。

export type ReputationReadFailure = 'not_deployed' | 'timeout' | 'rpc_error'

/** 严格读取失败原因；由路由层映射为 503 / 504 / 502 明确错误码。 */
export class ReputationReadError extends Error {
  constructor(
    readonly reason: ReputationReadFailure,
    message: string,
  ) {
    super(message)
    this.name = 'ReputationReadError'
  }
}

const DEFAULT_READ_TIMEOUT_MS = 3000

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown; message?: unknown }
  const name = typeof e.name === 'string' ? e.name : ''
  const code = typeof e.code === 'string' ? e.code : ''
  const message = typeof e.message === 'string' ? e.message : ''
  if (name === 'TimeoutError' || name === 'AbortError') return true
  if (code === 'TIMEOUT' || code === 'ETIMEDOUT') return true
  return /timed?\s*out|timeout/i.test(message)
}

/** 给 viem 读调用加超时；超时抛 ReputationReadError('timeout')。 */
async function withReadTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  // 超时后原 promise 仍可能 reject；提前挂 catch，避免 unhandledRejection。
  void work.catch(() => {})
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ReputationReadError('timeout', `${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function strictRead<T>(label: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  try {
    return await withReadTimeout(run(), timeoutMs, label)
  } catch (err) {
    if (err instanceof ReputationReadError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new ReputationReadError(
      isTimeoutError(err) ? 'timeout' : 'rpc_error',
      `${label} failed: ${message}`,
    )
  }
}

/** 严格版 Oracle 读取：未部署 → not_deployed；超时 / RPC 失败 → 对应原因。 */
export async function readOracleReputationStrict(
  chain: ChainKey,
  agentId: number,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<OracleReputation> {
  const oracle = oracleAddressFor(chain)
  if (!isAddress(oracle)) {
    throw new ReputationReadError(
      'not_deployed',
      `PaymentReputationOracle not configured for chain ${chain}`,
    )
  }
  return strictRead(`getPaymentReputation(${chain}#${agentId})`, timeoutMs, async () => {
    const r = (await clientFor(chain).readContract({
      address: oracle,
      abi: PAYMENT_REPUTATION_ORACLE_ABI,
      functionName: 'getPaymentReputation',
      args: [BigInt(agentId)],
    })) as readonly [bigint, bigint]
    return { weight: r[0], settledCount: r[1] }
  })
}

/**
 * 严格版 getSummary：空 clientAddresses 直接返回 null（合约会 revert，不发无意义 RPC）；
 * 其余失败抛 ReputationReadError。
 */
export async function readCanonicalSummaryStrict(
  chain: ChainKey,
  agentId: number,
  clientAddresses: Address[],
  tag1 = '',
  tag2 = '',
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<CanonicalSummary | null> {
  if (clientAddresses.length === 0) return null
  const registry = reputationAddressFor(chain)
  if (!isAddress(registry)) {
    throw new ReputationReadError(
      'not_deployed',
      `ReputationRegistry not configured for chain ${chain}`,
    )
  }
  return strictRead(`getSummary(${chain}#${agentId})`, timeoutMs, async () => {
    const r = (await clientFor(chain).readContract({
      address: reputationAddressFor(chain) as Address,
      abi: CANONICAL_REPUTATION_ABI,
      functionName: 'getSummary',
      args: [BigInt(agentId), clientAddresses, tag1, tag2],
    })) as readonly [bigint, bigint, number]
    return { count: Number(r[0]), value: r[1], valueDecimals: Number(r[2]) }
  })
}

/** 严格版 getClients：超时 / RPC 失败抛 ReputationReadError（空列表是合法结果）。 */
export async function readCanonicalClientsStrict(
  chain: ChainKey,
  agentId: number,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<Address[]> {
  const registry = reputationAddressFor(chain)
  if (!isAddress(registry)) {
    throw new ReputationReadError(
      'not_deployed',
      `ReputationRegistry not configured for chain ${chain}`,
    )
  }
  return strictRead(`getClients(${chain}#${agentId})`, timeoutMs, async () => {
    const r = (await clientFor(chain).readContract({
      address: reputationAddressFor(chain) as Address,
      abi: CANONICAL_REPUTATION_ABI,
      functionName: 'getClients',
      args: [BigInt(agentId)],
    })) as readonly Address[]
    return [...r]
  })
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
  // 与 g3 A2A worker 共享短缓存，避免两进程重复打 eth_blockNumber 配额。
  return getSharedBlockNumber(chain, async () => Number(await clientFor(chain).getBlockNumber()))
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

// ── P3-3a A 段：端口实现对象（仅供组合根装配） ─────────────────────────────
// 契约侧 chain 用 string（§7.8.1），这里单点收窄为内部 ChainKey / Address；
// 只做类型断言，不加 try/catch、不改默认值与返回语义（失败仍返回 null / []）。
export const reputationChainPort: ReputationChainPort = {
  readOracleReputation: (chain, agentId) => readOracleReputation(chain as ChainKey, agentId),
  oracleAddressFor: (chain) => oracleAddressFor(chain as ChainKey),
  reputationAddressFor: (chain) => reputationAddressFor(chain as ChainKey),
  readCanonicalClients: (chain, agentId) => readCanonicalClients(chain as ChainKey, agentId),
  readCanonicalFeedback: (chain, agentId, clientAddress, feedbackIndex) =>
    readCanonicalFeedback(chain as ChainKey, agentId, clientAddress as Address, feedbackIndex),
  readCanonicalLastIndex: (chain, agentId, clientAddress) =>
    readCanonicalLastIndex(chain as ChainKey, agentId, clientAddress as Address),
  readCanonicalSummary: (chain, agentId, clientAddresses, tag1, tag2) =>
    readCanonicalSummary(chain as ChainKey, agentId, clientAddresses as Address[], tag1, tag2),
}
