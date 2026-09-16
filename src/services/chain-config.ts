// ---------------------------------------------------------------------------
// Actora Gateway — Chain Registry (single source of truth)
// ---------------------------------------------------------------------------
// Dual-chain (Sepolia + OxaChain L1) RPC/chainId/contract-address map, sourced
// from config.ts. Consumed by the SDK-backed ChainDataReader and the MCP
// executor so the two stacks never drift on addresses.
// ---------------------------------------------------------------------------

import { config } from '../config'

export type ChainKey = 'sepolia' | 'oxachain' | 'bsc' | 'ethereum' | 'base'

/** 市场索引链（sepolia 测试网不进市场索引；ethereum/base 为预留，合约未部署时自动跳过）。 */
export const MARKET_CHAINS: ChainKey[] = ['oxachain', 'bsc', 'ethereum', 'base']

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
