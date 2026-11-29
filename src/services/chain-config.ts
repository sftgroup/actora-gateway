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

// ── 429 退避重试（RPC 配额耗尽）────────────────────────────────────────────
// Keel chain-rpc 在共享配额打满时会对 eth_blockNumber 等高频读返回 HTTP 429。
// viem 内建重试虽然也覆盖 429，但 base 仅 150ms、无抖动，g3/g5 会同步重试再次撞车。
// 这里在 transport 层接管 429：指数退避 + equal jitter，并尊重 Retry-After。
// 仅重试 429；其余状态码与网络错误原样透传（不改变资金/结算路径语义）。

export interface Rpc429RetryPolicy {
  /** 最多重试次数（不含首次请求）。 */
  maxRetries: number
  /** 指数退避基数（ms）。 */
  baseDelayMs: number
  /** 单次等待上限（ms）。 */
  maxDelayMs: number
}

function envInt(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const raw = env[name]
  const n = Number(raw)
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : def
}

/**
 * 从 env 解析 429 重试策略：
 *   RPC_429_MAX_RETRIES（默认 3）、RPC_429_BASE_DELAY_MS（默认 500）、
 *   RPC_429_MAX_DELAY_MS（默认 2000）。
 * 注意：viem http() 默认 10s 超时覆盖整次 fetch（含 sleep），默认预算约 3.5s；
 * 调大重试次数/上限时需同时调大调用方 timeout，否则会被超时中止。
 */
export function rpc429PolicyFromEnv(env: NodeJS.ProcessEnv = process.env): Rpc429RetryPolicy {
  return {
    maxRetries: envInt(env, 'RPC_429_MAX_RETRIES', 3),
    baseDelayMs: envInt(env, 'RPC_429_BASE_DELAY_MS', 500),
    maxDelayMs: envInt(env, 'RPC_429_MAX_DELAY_MS', 2_000),
  }
}

/** 解析 `Retry-After`（秒数或 HTTP-date）；无法解析返回 null。 */
export function parseRetryAfterMs(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

/**
 * 第 `attempt` 次（0 起）重试前的等待时长：
 *   - 有 Retry-After → 采用（封顶 maxDelayMs）；
 *   - 否则 baseDelay * 2^attempt，封顶后做 equal jitter（一半固定 + 一半随机）。
 */
export function compute429DelayMs(
  attempt: number,
  policy: Rpc429RetryPolicy,
  retryAfter: string | null,
  rand: () => number = Math.random,
): number {
  const fromHeader = parseRetryAfterMs(retryAfter)
  if (fromHeader !== null) return Math.min(policy.maxDelayMs, Math.max(0, fromHeader))
  const capped = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt))
  if (capped <= 0) return 0
  return Math.round(capped / 2 + rand() * (capped / 2))
}

export interface RpcFetch429Options {
  policy?: Rpc429RetryPolicy
  rand?: () => number
  sleep?: (ms: number) => Promise<void>
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * 构造带 429 退避的 fetch。请求体通过 `Request.clone()` 复用，POST body 不会被读空。
 * 导出供单测注入 `policy` / `rand` / `sleep`（不触网、不真实等待）。
 */
export function createRpcFetch429(opts: RpcFetch429Options = {}) {
  const policy = opts.policy ?? rpc429PolicyFromEnv()
  const rand = opts.rand ?? Math.random
  const sleep = opts.sleep ?? defaultSleep
  return async function rpcFetch429(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    const request = new Request(input, init)
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(request.clone())
      if (response.status !== 429 || attempt >= policy.maxRetries) return response
      const delay = compute429DelayMs(attempt, policy, response.headers.get('retry-after'), rand)
      // 丢弃 429 响应体，释放连接；失败忽略。
      try { await response.body?.cancel() } catch { /* ignore */ }
      console.warn(`[chain-config] RPC 429 — ${delay}ms 后重试 (${attempt + 1}/${policy.maxRetries})`)
      await sleep(delay)
    }
  }
}

const rpcFetch429 = createRpcFetch429()

/**
 * 构建带鉴权头的 viem transport —— 所有 viem 客户端（public / wallet / AA SDK 注入）
 * 都应经此创建，避免下沉到 Keel 后因缺 `Authorization: Bearer` 收到 401。
 *
 * 429 退避由 `rpcFetch429` 统一处理；`retryCount: 0` 关闭 viem 内建重试，
 * 避免两层重试在配额耗尽时叠加放大请求量。
 */
export function rpcTransport(chain: ChainKey): Transport {
  const headers = rpcHeadersFor(chain)
  return http(rpcUrlFor(chain), {
    fetchFn: rpcFetch429,
    retryCount: 0,
    ...(Object.keys(headers).length > 0 ? { fetchOptions: { headers } } : {}),
  })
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
 * 单次 HTTP 请求里最多合并几个 JSON-RPC 调用。
 *
 * Keel chain-rpc 自 2026-11-07 起限制 `batch ≤ 20`，超限直接返回 `400 / -32600
 * batch size exceeds 20`。ethers v6 的 `JsonRpcProvider` 默认 `batchMaxCount = 100`，
 * 并发的读调用会被合并成一个大 batch（实测出现过 batch=80），因此必须显式压到 20；
 * 设为 1 会关闭 batching（每个调用一个请求，RPM 会翻几倍），不采用。
 */
export const MAX_RPC_BATCH = 20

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
      batchMaxCount: MAX_RPC_BATCH,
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
 * P0-3：读链入口应走内网（同 VPC），避免绕 Cloudflare 多跳往返。
 *
 * 2026-11-08 起 Keel 收敛入口：`rpc-gw.0xainet.top` 是官方推荐的专线入口，**不再告警**；
 * 2026-11-12 起新增的独立 RPC 入口 `rpc.keel.codes`（HA）同样**不再告警**；
 * `keel.codes`（公网 CF 路径，仍可用但多跳）与 `infrax.0xainet.top`（旧域名，已下线
 * Chain-RPC 路由）仍需提示。地址由 InfraX 提供（放行安全组），这里只告警不拒绝启动：
 * 地址切换属于 .env 变更，改完重启即生效。
 */
const ALLOWED_GATEWAY_RPC_HOSTS = ['rpc.keel.codes']
const PUBLIC_GATEWAY_RPC_HOSTS = ['keel.codes', 'infrax.0xainet.top']

export function warnIfPublicGatewayRpc(): void {
  const entries: Array<[string, string]> = [
    ['CHAIN_RPC_URL', config.chainRpcUrl],
    ['CHAIN_RPC_URL_SEPOLIA', config.chainRpcUrlSepolia],
    ['CHAIN_RPC_URL_BSC', config.chainRpcUrlBsc],
    ['CHAIN_RPC_URL_ETHEREUM', config.chainRpcUrlEthereum],
    ['CHAIN_RPC_URL_BASE', config.chainRpcUrlBase],
  ]
  for (const [name, url] of entries) {
    if (!url) continue
    const host = (() => {
      try {
        return new URL(url).hostname.toLowerCase()
      } catch {
        return ''
      }
    })()
    if (ALLOWED_GATEWAY_RPC_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) continue
    if (!PUBLIC_GATEWAY_RPC_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) continue
    console.warn(
      `[chain-config] ${name} 指向公网网关 ${host} —— 请改用 Keel 独立 RPC 入口` +
        '（https://rpc.keel.codes/v1/jsonrpc/<chain>，读写）、专线入口' +
        '（https://rpc-gw.0xainet.top/v1/jsonrpc/<chain>）或同 VPC 内网入口' +
        '（http://10.x.x.x:9130/v1/wallet/chain/rpc/<chain>），否则会多跳公网往返并挤占上游 RPM 配额。'
    )
  }
}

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
