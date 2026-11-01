// ---------------------------------------------------------------------------
// Actora Gateway — Chain Registry (single source of truth)
// ---------------------------------------------------------------------------
// Multi-chain (Sepolia + BSC/Ethereum/Base) RPC/chainId/contract-address map, sourced
// from config.ts. Consumed by the SDK-backed ChainDataReader and the MCP
// executor so the two stacks never drift on addresses.
// ---------------------------------------------------------------------------

import { http } from 'viem'
import type { Transport } from 'viem'
import { FetchRequest, JsonRpcProvider } from 'ethers'
import { config } from '../config'
import { ZERO_ADDRESS } from '../lib/constants'

export type ChainKey = 'sepolia' | 'bsc' | 'ethereum' | 'base'

/** 市场索引链（sepolia 测试网不进市场索引；ethereum/base 合约已开通，未配置地址时自动跳过）。 */
export const MARKET_CHAINS: ChainKey[] = ['bsc', 'ethereum', 'base']

/**
 * 通用支付引擎（@0xinfrax/payments）已注册 chains 映射的链 —— 必须与
 * services/payments.ts 的 `chains` 字段保持一致（订阅访问解析需读该链的
 * SubscriptionManager）。生产市场由用户钱包所在链（BSC/Ethereum/Base）发布与订阅。
 */
export const PAYMENT_CHAINS: readonly ChainKey[] = ['sepolia', 'bsc', 'ethereum', 'base']

/**
 * x402 收款 / MPP 渠道实际开通的链（P6.1：三链一次接齐，sepolia 保留作测试）。
 * 逐链收款人/单价由 `x402CollectorFor()` 判定：非缺省链缺配 → 409 NOT_CONFIGURED。
 */
export const SETTLEMENT_CHAINS: readonly ChainKey[] = ['sepolia', 'bsc', 'ethereum', 'base']

/**
 * 链名归一化 —— 全网关唯一入口（审查 #12）。
 *
 * 语义：空输入（undefined / null / ''）→ fallback；非空但未注册 → **null**。
 * 返回 null 表示「无法识别的链」，调用方必须显式拒绝（400/503）——禁止再出现
 * 「非 sepolia 即默认链」的三元表达式：那会让 `?chain=xxx` 被静默当成
 * 默认链 去校验与结算（资金路径错链）。
 */
export function normalizeChain(input: unknown, fallback: ChainKey = 'bsc'): ChainKey | null {
  const raw = String(input ?? '').trim().toLowerCase()
  if (!raw) return fallback
  return CHAIN_KEYS.includes(raw as ChainKey) ? (raw as ChainKey) : null
}

/**
 * 归一化并做 rail 能力白名单校验。结果不落在 allowed 内（含未注册链）→ null。
 * 用于「该 rail 只在特定链开通」的场景（如 x402 只在 sepolia/内部测试链）。
 */
export function normalizeChainIn(input: unknown, allowed: readonly ChainKey[], fallback?: ChainKey): ChainKey | null {
  const chain = normalizeChain(input, fallback ?? allowed[0])
  return chain !== null && allowed.includes(chain) ? chain : null
}

/**
 * x402 收款链（配置值 X402_CHAIN，非用户输入）。非法配置 → 回退生产链
 * 并留下告警日志（配置信任边界，不因单个配置项写错而拒绝全部请求）。
 */
export function x402ChainKey(): ChainKey {
  const chain = normalizeChainIn(config.x402Chain, SETTLEMENT_CHAINS)
  if (chain) return chain
  console.warn(`[chain-config] X402_CHAIN="${config.x402Chain}" 不是已开通的 x402 链，回退 "bsc"`)
  return 'bsc'
}

/** x402 escrow 金库地址（按链；未配置返回空串，表示该链只走 EOA 直转）。 */
export function x402EscrowFor(chain: ChainKey): string {
  switch (chain) {
    case 'sepolia':
      return config.x402EscrowAddressSepolia
    case 'bsc':
      return config.x402EscrowAddressBsc
    case 'ethereum':
      return config.x402EscrowAddressEthereum
    case 'base':
      return config.x402EscrowAddressBase
    default:
      return ''
  }
}

/**
 * 该链的 x402 收款配置（P6.1）。
 *
 * 语义（2026-10-22 口径 #5）：
 *   - 逐链显式声明 `X402_<CHAIN>_PAY_TO` + `_PRICE_WEI`；**成组**才算开通；
 *   - 缺省链（`X402_CHAIN`）允许回退顶层 `X402_PAY_TO` / `X402_PRICE_WEI`（历史行为）；
 *   - 其它链缺配 → 返回 null，调用方必须回 409（绝不拿默认链收款人顶替）。
 * `PRICE_WEI` 必须是纯十进制整数串；非法视为未配置。
 */
export interface X402Collector {
  payTo: string
  priceWei: string
  maxAmountWei: string
  /** 配置来源：per-chain（逐链显式）或 default（缺省链回退顶层）。 */
  source: 'per-chain' | 'default'
}

export function x402CollectorFor(chain: ChainKey): X402Collector | null {
  const perChain: Record<ChainKey, { payTo: string; priceWei: string; maxAmountWei: string }> = {
    sepolia: { payTo: config.x402PayTo, priceWei: config.x402PriceWei, maxAmountWei: '' },
    bsc: { payTo: config.x402PayToBsc, priceWei: config.x402PriceWeiBsc, maxAmountWei: config.x402MaxAmountWeiBsc },
    ethereum: {
      payTo: config.x402PayToEthereum,
      priceWei: config.x402PriceWeiEthereum,
      maxAmountWei: config.x402MaxAmountWeiEthereum,
    },
    base: { payTo: config.x402PayToBase, priceWei: config.x402PriceWeiBase, maxAmountWei: config.x402MaxAmountWeiBase },
  }
  const cfg = perChain[chain]
  const valid = (c: { payTo: string; priceWei: string }) =>
    /^0x[0-9a-fA-F]{40}$/.test(c.payTo) && /^\d+$/.test(c.priceWei) && BigInt(c.priceWei) > 0n

  if (valid(cfg)) {
    return { ...cfg, source: 'per-chain' }
  }
  if (chain === x402ChainKey()) {
    const fallback = { payTo: config.x402PayTo, priceWei: config.x402PriceWei, maxAmountWei: '' }
    if (valid(fallback)) return { ...fallback, source: 'default' }
  }
  return null
}

export interface ChainInfo {
  rpcUrl: string
  /** 该链 RPC 的鉴权头（Keel wallet chain-rpc 的 `Authorization: Bearer`；走公共节点时为空对象）。 */
  rpcHeaders: Record<string, string>
  chainId: number
  identityRegistry: string
  subscriptionManager: string
  a2aProtocol: string
  reputationRegistry: string
  configurationRegistry: string
  multiEndpoint: string
  /** PaymentReputationOracle（P4；空 = 该链未部署，能力关闭）。 */
  paymentReputationOracle: string
  /** PaymentReputationOracleV2（ERC-1271 + 订阅结算；空 = 该链未部署，读/写优先走它）。 */
  paymentReputationOracleV2: string
  /** ValidationRegistry（P5；空 = 该链未部署，能力关闭）。 */
  validationRegistry: string
  /** SettlementRegistry（WS9 结算承诺中继；空 = 该链不开通）。 */
  settlementRegistry: string
  /** PlanCreated 历史扫描起始块（0 = genesis；部署后建议设为 SubscriptionManager 部署块）。 */
  plansSyncFromBlock: number
  /** SubscriptionCreated 历史扫描起始块（0 = genesis；部署后建议设为 SubscriptionManager 部署块）。 */
  subscriptionsSyncFromBlock: number
  /** IdentityRegistry 日志（Registered/Transfer）扫描起始块（0 = genesis；canonical 注册表建议设为部署块）。 */
  identitySyncFromBlock: number
  /** canonical ReputationRegistry `NewFeedback` 扫描起始块（0 = 从最新块开始）。 */
  reputationSyncFromBlock: number
  /** canonical 身份索引白名单（非空且地址为 canonical 时，索引器只处理这些 id）。 */
  agentWhitelist: number[]
}

/** 各链的默认（公共节点）RPC —— WS3 前的直连口径，留作回滚兜底。 */
const DEFAULT_RPC_URL: Record<ChainKey, string> = {
  sepolia: config.rpcUrl,
  bsc: config.rpcUrlBsc,
  ethereum: config.rpcUrlEthereum,
  base: config.rpcUrlBase,
}

/**
 * WS3: 该链实际使用的 RPC。Chain RPC（:9130）下沉入口优先，否则回退默认公共节点。
 *   优先级：CHAIN_RPC_URL_<CHAIN>（按链）> CHAIN_RPC_URL（统一，支持 `{chain}` 占位）> 默认。
 * 全部留空 = 现状（公共节点）——改 env 重启即完成「切回」回滚。
 * 单一解析入口：所有 RPC 客户端（chain-data-reader / payments 引擎 / aa-relay）都经
 * `CHAINS[chain].rpcUrl` 取值，避免各自直读 config 造成下沉不彻底。
 */
export function rpcUrlFor(chain: ChainKey): string {
  const perChain: Record<ChainKey, string> = {
    sepolia: config.chainRpcUrlSepolia,
    bsc: config.chainRpcUrlBsc,
    ethereum: config.chainRpcUrlEthereum,
    base: config.chainRpcUrlBase,
  }
  if (perChain[chain]) return perChain[chain]
  if (config.chainRpcUrl) return config.chainRpcUrl.replace('{chain}', chain)
  return DEFAULT_RPC_URL[chain]
}

/**
 * 该链是否走 CHAIN_RPC_URL* 下沉入口（而非默认公共节点）。
 * 鉴权头只对下沉入口发送 —— 公共节点不需要、也不应拿到我们的 key。
 */
function usesChainRpcGateway(chain: ChainKey): boolean {
  const perChain: Record<ChainKey, string> = {
    sepolia: config.chainRpcUrlSepolia,
    bsc: config.chainRpcUrlBsc,
    ethereum: config.chainRpcUrlEthereum,
    base: config.chainRpcUrlBase,
  }
  return Boolean(perChain[chain] || config.chainRpcUrl)
}

/**
 * 该链 RPC 的鉴权头。
 *   优先级：CHAIN_RPC_KEY_<CHAIN> > CHAIN_RPC_KEY；均未配置或走公共节点 → `{}`。
 * Keel B 端 chain-rpc（`/v1/wallet/chain/rpc/<chain>`）**只认
 * `Authorization: Bearer sk_wallet_*`**：X-API-Key / X-Service-Key 一律 401
 * （旧的 rx_/bx_ 是另一套产品，端点也不同）。
 */
export function rpcHeadersFor(chain: ChainKey): Record<string, string> {
  if (!usesChainRpcGateway(chain)) return {}
  const perChain: Record<ChainKey, string> = {
    sepolia: config.chainRpcKeySepolia,
    bsc: config.chainRpcKeyBsc,
    ethereum: config.chainRpcKeyEthereum,
    base: config.chainRpcKeyBase,
  }
  const key = perChain[chain] || config.chainRpcKey
  return key ? { Authorization: `Bearer ${key}` } : {}
}

/**
 * 构建带鉴权头的 viem transport —— 所有 viem 客户端（public / wallet / AA SDK 注入）
 * 都应经此创建，避免下沉到 Keel 后因缺 `Authorization: Bearer` 收到 401。
 */
export function rpcTransport(chain: ChainKey): Transport {
  const headers = rpcHeadersFor(chain)
  return http(
    rpcUrlFor(chain),
    Object.keys(headers).length > 0 ? { fetchOptions: { headers } } : undefined,
  )
}

/**
 * 构建带鉴权头的 ethers `FetchRequest` —— 供 `new JsonRpcProvider(request)` 使用
 * （ethers v6 的 provider 接受 FetchRequest，替代只支持 URL 的字符串重载）。
 */
export function rpcFetchRequestFor(chain: ChainKey): FetchRequest {
  const request = new FetchRequest(rpcUrlFor(chain))
  for (const [name, value] of Object.entries(rpcHeadersFor(chain))) request.setHeader(name, value)
  return request
}

const providerCache = new Map<ChainKey, JsonRpcProvider>()

/**
 * 进程内单例 ethers provider（每链一个）。
 *
 * **必须复用，不要每次 `new`**：ethers v6 在启动探测 `getNetwork()` 失败后会每秒
 * 重试且不退出；公共/网关 RPC 一旦 503（如 Keel 上游 RPM 打满），每个新建的
 * provider 都会留下一个每秒 `eth_chainId` 的重试循环，把配额彻底打穿。
 * 同时传 `staticNetwork: true` + 已知 chainId，跳过启动探测，省掉一次 eth_chainId。
 */
export function getProvider(chain: ChainKey): JsonRpcProvider {
  let provider = providerCache.get(chain)
  if (!provider) {
    provider = new JsonRpcProvider(rpcFetchRequestFor(chain), CHAINS[chain].chainId, {
      staticNetwork: true,
    })
    providerCache.set(chain, provider)
  }
  return provider
}

export const CHAINS: Record<ChainKey, ChainInfo> = {
  sepolia: {
    rpcUrl: rpcUrlFor('sepolia'),
    rpcHeaders: rpcHeadersFor('sepolia'),
    chainId: config.chainId,
    identityRegistry: config.identityRegistry,
    subscriptionManager: config.subscriptionManager,
    a2aProtocol: config.a2aProtocol,
    reputationRegistry: config.reputationRegistry,
    configurationRegistry: config.configurationRegistry,
    multiEndpoint: config.multiEndpoint,
    paymentReputationOracle: '',
    paymentReputationOracleV2: '',
    validationRegistry: '',
    settlementRegistry: '',
    plansSyncFromBlock: config.plansSyncFromBlock,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlock,
    identitySyncFromBlock: config.identitySyncFromBlock,
    reputationSyncFromBlock: 0,
    agentWhitelist: [],
  },
  bsc: {
    rpcUrl: rpcUrlFor('bsc'),
    rpcHeaders: rpcHeadersFor('bsc'),
    chainId: config.chainIdBsc,
    identityRegistry: config.identityRegistryBsc,
    subscriptionManager: config.subscriptionManagerBsc,
    a2aProtocol: config.a2aProtocolBsc,
    reputationRegistry: config.reputationRegistryBsc,
    configurationRegistry: config.configurationRegistryBsc,
    multiEndpoint: config.multiEndpointBsc,
    paymentReputationOracle: config.paymentReputationOracleBsc,
    paymentReputationOracleV2: config.paymentReputationOracleV2Bsc,
    validationRegistry: config.validationRegistryBsc,
    settlementRegistry: config.settlementRegistryBsc,
    plansSyncFromBlock: config.plansSyncFromBlockBsc,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlockBsc,
    identitySyncFromBlock: config.identitySyncFromBlockBsc,
    reputationSyncFromBlock: config.reputationSyncFromBlockBsc,
    agentWhitelist: config.canonicalAgentWhitelist?.bsc ?? [],
  },
  // ── 预留：Ethereum / Base（合约未部署，地址为 ZERO_ADDRESS → watcher 自动跳过）──
  ethereum: {
    rpcUrl: rpcUrlFor('ethereum'),
    rpcHeaders: rpcHeadersFor('ethereum'),
    chainId: config.chainIdEthereum,
    identityRegistry: config.identityRegistryEthereum,
    subscriptionManager: config.subscriptionManagerEthereum,
    a2aProtocol: config.a2aProtocolEthereum,
    reputationRegistry: config.reputationRegistryEthereum,
    configurationRegistry: config.configurationRegistryEthereum,
    multiEndpoint: config.multiEndpointEthereum,
    paymentReputationOracle: config.paymentReputationOracleEthereum,
    paymentReputationOracleV2: config.paymentReputationOracleV2Ethereum,
    validationRegistry: config.validationRegistryEthereum,
    settlementRegistry: config.settlementRegistryEthereum,
    plansSyncFromBlock: config.plansSyncFromBlockEthereum,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlockEthereum,
    identitySyncFromBlock: config.identitySyncFromBlockEthereum,
    reputationSyncFromBlock: config.reputationSyncFromBlockEthereum,
    agentWhitelist: config.canonicalAgentWhitelist?.ethereum ?? [],
  },
  base: {
    rpcUrl: rpcUrlFor('base'),
    rpcHeaders: rpcHeadersFor('base'),
    chainId: config.chainIdBase,
    identityRegistry: config.identityRegistryBase,
    subscriptionManager: config.subscriptionManagerBase,
    a2aProtocol: config.a2aProtocolBase,
    reputationRegistry: config.reputationRegistryBase,
    configurationRegistry: config.configurationRegistryBase,
    multiEndpoint: config.multiEndpointBase,
    paymentReputationOracle: config.paymentReputationOracleBase,
    paymentReputationOracleV2: config.paymentReputationOracleV2Base,
    validationRegistry: config.validationRegistryBase,
    settlementRegistry: config.settlementRegistryBase,
    plansSyncFromBlock: config.plansSyncFromBlockBase,
    subscriptionsSyncFromBlock: config.subscriptionsSyncFromBlockBase,
    identitySyncFromBlock: config.identitySyncFromBlockBase,
    reputationSyncFromBlock: config.reputationSyncFromBlockBase,
    agentWhitelist: config.canonicalAgentWhitelist?.base ?? [],
  },
}

/**
 * 该链是否已切到 ERC-8004 canonical 身份单例。
 *
 * canonical 是跨项目共享单例（BSC 38 万+ agent），**不能**做全量枚举 / 日志派生；
 * 所有身份读取路径必须改走 DB 或白名单。
 */
export function isCanonicalIdentity(chain: ChainKey): boolean {
  const address = CHAINS[chain]?.identityRegistry
  const canonical = config.canonicalIdentityRegistry
  return (
    typeof address === 'string' &&
    typeof canonical === 'string' &&
    address.toLowerCase() === canonical.toLowerCase()
  )
}

/** 已注册链名的运行时集合（normalizeChain 的白名单来源，即 CHAINS 的键）。 */
const CHAIN_KEYS = Object.keys(CHAINS) as ChainKey[]

/**
 * 启动期链槽校验（P1.3 遗留项）。
 *
 * 为什么必须启动即报错：链槽缺项不会让该链「自动关闭」，而是到第一个请求才暴露 ——
 * 订阅访问解析读不到 SubscriptionManager 会静默判「无权限」，或由 x402 缺 collector
 * 返回 409，运维看到的是业务异常而不是配置错误。这里在 listen 之前把所有缺项列全。
 *
 * 只校验网关实际用于支付/结算的链（`PAYMENT_CHAINS`）；返回问题清单，空数组 = 通过。
 */
export function validateChainSlots(chains: readonly ChainKey[] = PAYMENT_CHAINS): string[] {
  const problems: string[] = []
  for (const chain of chains) {
    const slot = CHAINS[chain]
    if (!slot) {
      problems.push(`${chain}: chain slot is not registered`)
      continue
    }
    if (!/^https?:\/\//i.test(slot.rpcUrl)) {
      problems.push(`${chain}: rpcUrl "${slot.rpcUrl}" is not an http(s) URL`)
    }
    if (!Number.isSafeInteger(slot.chainId) || slot.chainId <= 0) {
      problems.push(`${chain}: chainId ${slot.chainId} is invalid`)
    }
    const sm = String(slot.subscriptionManager ?? '')
    if (!/^0x[0-9a-fA-F]{40}$/.test(sm) || sm.toLowerCase() === ZERO_ADDRESS) {
      problems.push(
        `${chain}: subscriptionManager "${sm}" is missing (on-chain subscription access cannot be resolved)`
      )
    }
  }
  return problems
}
