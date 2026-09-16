// ---------------------------------------------------------------------------
// Actora Gateway — Chain Registry (single source of truth)
// ---------------------------------------------------------------------------
// Dual-chain (Sepolia + OxaChain L1) RPC/chainId/contract-address map, sourced
// from config.ts. Consumed by the SDK-backed ChainDataReader and the MCP
// executor so the two stacks never drift on addresses.
// ---------------------------------------------------------------------------

import { config } from '../config'

export type ChainKey = 'sepolia' | 'oxachain' | 'bsc'

/** 市场索引链（sepolia 测试网不进入市场索引，避免污染公开 Agent 列表）。 */
export const MARKET_CHAINS: ChainKey[] = ['oxachain', 'bsc']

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
}
