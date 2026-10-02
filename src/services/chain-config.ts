// ---------------------------------------------------------------------------
// Actora Gateway — Chain Registry (single source of truth)
// ---------------------------------------------------------------------------
// Multi-chain (Sepolia + OxaChain + BSC/Ethereum/Base) RPC/chainId/contract-address map, sourced
// from config.ts. Consumed by the SDK-backed ChainDataReader and the MCP
// executor so the two stacks never drift on addresses.
// ---------------------------------------------------------------------------

import { config } from '../config'

export type ChainKey = 'sepolia' | 'oxachain' | 'bsc' | 'ethereum' | 'base'

/** 市场索引链（sepolia 测试网不进市场索引；ethereum/base 合约已开通，未配置地址时自动跳过）。 */
export const MARKET_CHAINS: ChainKey[] = ['oxachain', 'bsc', 'ethereum', 'base']

/**
 * 通用支付引擎（@0xinfrax/payments）已注册 chains 映射的链 —— 必须与
 * services/payments.ts 的 `chains` 字段保持一致（订阅访问解析需读该链的
 * SubscriptionManager）。2026-10-02 开通 ethereum/base：生产市场改由用户钱包所在链
 * （BSC/Ethereum/Base）发布与订阅，OxaChain 退为内部链。
 */
export const PAYMENT_CHAINS: readonly ChainKey[] = ['sepolia', 'oxachain', 'bsc', 'ethereum', 'base']

/** x402 收款 / MPP 渠道结算实际开通的链（测试网 sepolia + 生产 OxaChain）。 */
export const SETTLEMENT_CHAINS: readonly ChainKey[] = ['sepolia', 'oxachain']

/**
 * 链名归一化 —— 全网关唯一入口（审查 #12）。
 *
 * 语义：空输入（undefined / null / ''）→ fallback；非空但未注册 → **null**。
 * 返回 null 表示「无法识别的链」，调用方必须显式拒绝（400/503）——禁止再出现
 * 「非 sepolia 即 oxachain」的三元表达式：那会让 `?chain=bsc` 被静默当成
 * OxaChain 去校验与结算（资金路径错链）。
 */
export function normalizeChain(input: unknown, fallback: ChainKey = 'oxachain'): ChainKey | null {
  const raw = String(input ?? '').trim().toLowerCase()
  if (!raw) return fallback
  return CHAIN_KEYS.includes(raw as ChainKey) ? (raw as ChainKey) : null
}

/**
 * 归一化并做 rail 能力白名单校验。结果不落在 allowed 内（含未注册链）→ null。
 * 用于「该 rail 只在特定链开通」的场景（如 x402 只在 sepolia/oxachain）。
 */
export function normalizeChainIn(input: unknown, allowed: readonly ChainKey[], fallback?: ChainKey): ChainKey | null {
  const chain = normalizeChain(input, fallback ?? allowed[0])
  return chain !== null && allowed.includes(chain) ? chain : null
}

/**
 * x402 收款链（配置值 X402_CHAIN，非用户输入）。非法配置 → 回退 OxaChain 生产链
 * 并留下告警日志（配置信任边界，不因单个配置项写错而拒绝全部请求）。
 */
export function x402ChainKey(): ChainKey {
  const chain = normalizeChainIn(config.x402Chain, SETTLEMENT_CHAINS)
  if (chain) return chain
  console.warn(`[chain-config] X402_CHAIN="${config.x402Chain}" 不是已开通的 x402 链，回退 "oxachain"`)
  return 'oxachain'
}

/** MPP 渠道结算链（配置值 MPP_CHAIN，同上：非法配置回退 OxaChain 并告警）。 */
export function mppChainKey(): ChainKey {
  const chain = normalizeChainIn(config.mppChain, SETTLEMENT_CHAINS)
  if (chain) return chain
  console.warn(`[chain-config] MPP_CHAIN="${config.mppChain}" 不是已开通的 mpp 链，回退 "oxachain"`)
  return 'oxachain'
}

export interface ChainInfo {
  rpcUrl: string
  chainId: number
  identityRegistry: string
  subscriptionManager: string
  a2aProtocol: string
  reputationRegistry: string
  configurationRegistry: string
  multiEndpoint: string
  /** PlanCreated 历史扫描起始块（0 = genesis；部署后建议设为 SubscriptionManager 部署块）。 */
  plansSyncFromBlock: number
  /** Subscribed 历史扫描起始块（0 = genesis；部署后建议设为 SubscriptionManager 部署块）。 */
  subscriptionsSyncFromBlock: number
}

export const CHAINS: Record<ChainKey, ChainInfo> = {
  sepolia: {
    rpcUrl: config.rpcUrl,
    chainId: config.chainId,
    identityRegistry: config.identityRegistry,
    subscriptionManager: config.subscriptionManager,
    a2aProtocol: config.a2aProtocol,
    reputationRegistry: config.reputationRegistry,
    configurationRegistry: config.configurationRegistry,
    multiEndpoint: config.multiEndpoint,
    plansSyncFromBlock: config.plansSyncFromBlock,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlock,
  },
  oxachain: {
    rpcUrl: config.rpcUrlOxaChain,
    chainId: config.chainIdOxaChain,
    identityRegistry: config.identityRegistryOxaChain,
    subscriptionManager: config.subscriptionManagerOxaChain,
    a2aProtocol: config.a2aProtocolOxaChain,
    reputationRegistry: config.reputationRegistryOxaChain,
    configurationRegistry: config.configurationRegistryOxaChain,
    multiEndpoint: config.multiEndpointOxaChain,
    plansSyncFromBlock: config.plansSyncFromBlock,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlock,
  },
  bsc: {
    rpcUrl: config.rpcUrlBsc,
    chainId: config.chainIdBsc,
    identityRegistry: config.identityRegistryBsc,
    subscriptionManager: config.subscriptionManagerBsc,
    a2aProtocol: config.a2aProtocolBsc,
    reputationRegistry: config.reputationRegistryBsc,
    configurationRegistry: config.configurationRegistryBsc,
    multiEndpoint: config.multiEndpointBsc,
    plansSyncFromBlock: config.plansSyncFromBlockBsc,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlockBsc,
  },
  // ── 预留：Ethereum / Base（合约未部署，地址为 ZERO_ADDRESS → watcher 自动跳过）──
  ethereum: {
    rpcUrl: config.rpcUrlEthereum,
    chainId: config.chainIdEthereum,
    identityRegistry: config.identityRegistryEthereum,
    subscriptionManager: config.subscriptionManagerEthereum,
    a2aProtocol: config.a2aProtocolEthereum,
    reputationRegistry: config.reputationRegistryEthereum,
    configurationRegistry: config.configurationRegistryEthereum,
    multiEndpoint: config.multiEndpointEthereum,
    plansSyncFromBlock: config.plansSyncFromBlockEthereum,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlockEthereum,
  },
  base: {
    rpcUrl: config.rpcUrlBase,
    chainId: config.chainIdBase,
    identityRegistry: config.identityRegistryBase,
    subscriptionManager: config.subscriptionManagerBase,
    a2aProtocol: config.a2aProtocolBase,
    reputationRegistry: config.reputationRegistryBase,
    configurationRegistry: config.configurationRegistryBase,
    multiEndpoint: config.multiEndpointBase,
    plansSyncFromBlock: config.plansSyncFromBlockBase,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlockBase,
  },
}

/** 已注册链名的运行时集合（normalizeChain 的白名单来源，即 CHAINS 的键）。 */
const CHAIN_KEYS = Object.keys(CHAINS) as ChainKey[]
