// ---------------------------------------------------------------------------
// Actora Gateway — PaymentsService assembly (generic engine + Actora store)
// ---------------------------------------------------------------------------
// Maps Actora environment config onto the generic @0xinfrax/payments module.
// The engine itself has zero Actora knowledge; everything Actora-specific
// (tables, subscription business) lives in payments-bridge.ts.
// ---------------------------------------------------------------------------

import { PaymentsService, PgAuthorizationStore } from '@keelcodes/payments'
import { config } from '../config'
import { getPool } from '../lib/db'
import { x402ChainKey, x402CollectorFor, x402EscrowFor, CHAINS, SETTLEMENT_CHAINS, type ChainKey } from './chain-config'
import { isAaChain } from '../lib/aa-relay'
import { keelStablecoinDecimals } from '../lib/aa-keel'
import { actoraPaymentStore } from './payments-bridge'

/** 引擎未导出该类型（adapters/x402.d.ts 内部类型），按契约本地声明。 */
interface X402CollectorConfig {
  payTo: string
  priceWei: string
  maxAmountWei?: string
  escrow?: { address: string }
}

/** x402 结算链（配置值，非法则回退 bsc）——引擎与其 escrow 地址共用同一判定。 */
const chain = x402ChainKey()

/**
 * P6.1：逐链 collector。默认链的取值在顶层字段（payTo/priceWei/maxAmountWei/escrow），
 * 其它链写入 `collectors`；引擎对「不在 collectors 且不等于默认链」的链抛
 * `NOT_CONFIGURED`（409）—— 绝不拿默认链收款人顶替。
 */
const defaultCollector = x402CollectorFor(chain)
const collectors: Record<string, X402CollectorConfig> = {}
for (const slot of SETTLEMENT_CHAINS) {
  if (slot === chain) continue
  const col = x402CollectorFor(slot)
  if (!col) continue
  const escrow = x402EscrowFor(slot)
  collectors[slot] = {
    payTo: col.payTo,
    priceWei: col.priceWei,
    ...(col.maxAmountWei ? { maxAmountWei: col.maxAmountWei } : {}),
    ...(escrow ? { escrow: { address: escrow } } : {}),
  }
}

/** 默认链的 escrow（逐链配置优先；sepolia 用顶层 `X402_ESCROW_ADDRESS`）。 */
const defaultEscrow = x402EscrowFor(chain as ChainKey)

/**
 * 链槽位。`rpcHeaders` 是 Keel Chain RPC 的鉴权头：SDK 运行时（adapters/chain.js）
 * 会读取它注入 viem transport，但 0.3.0 的 d.ts 尚未导出该字段 → 下方 as 桥接。
 */
type RpcChainSlot = {
  rpcUrl: string
  chainId: number
  subscriptionManager: string
  rpcHeaders: Record<string, string>
}

const chainSlots: Record<'sepolia' | 'bsc' | 'ethereum' | 'base', RpcChainSlot> = {
  sepolia: {
    rpcUrl: CHAINS.sepolia.rpcUrl,
    chainId: config.chainId,
    subscriptionManager: config.subscriptionManager,
    rpcHeaders: CHAINS.sepolia.rpcHeaders,
  },
  // BSC 主网（2026-09-17 市场开通）：订阅访问 on-chain 解析读 BSC SubscriptionManager。
  bsc: {
    rpcUrl: CHAINS.bsc.rpcUrl,
    chainId: config.chainIdBsc,
    subscriptionManager: config.subscriptionManagerBsc,
    rpcHeaders: CHAINS.bsc.rpcHeaders,
  },
  // Ethereum / Base 主网（2026-10-02 开通）：用户发布与订阅改走自己钱包所在的链，
  // 这两条作为对外市场链，需在此注册才能校验/结算其订阅。
  ethereum: {
    rpcUrl: CHAINS.ethereum.rpcUrl,
    chainId: config.chainIdEthereum,
    subscriptionManager: config.subscriptionManagerEthereum,
    rpcHeaders: CHAINS.ethereum.rpcHeaders,
  },
  base: {
    rpcUrl: CHAINS.base.rpcUrl,
    chainId: config.chainIdBase,
    subscriptionManager: config.subscriptionManagerBase,
    rpcHeaders: CHAINS.base.rpcHeaders,
  },
}

export const paymentsService = new PaymentsService({
  store: actoraPaymentStore,
  chains: chainSlots as any,
  x402: {
    // 未配置默认链 collector 时整条轨道关闭（避免用空 payTo 生成 402）。
    enabled: config.x402Enabled && defaultCollector !== null,
    payTo: defaultCollector?.payTo ?? config.x402PayTo,
    priceWei: defaultCollector?.priceWei ?? config.x402PriceWei,
    chain: x402ChainKey(),
    ...(defaultCollector?.maxAmountWei ? { maxAmountWei: defaultCollector.maxAmountWei } : {}),
    // OE-5 escrow（金库托管）：@0xinfrax/payments ≥0.1.4（AX-1 服务层透传已修复）。
    // 配置后 verify 双路径兼容：native 直转 payTo 仍可入账；资金优先经 InfraXEscrow
    // 托管（tx.to==escrow + Deposited 事件）。地址按 x402 结算链取（未配置则该链只走 EOA 直转）。
    escrow: defaultEscrow ? { address: defaultEscrow } : undefined,
    // P6.1：非默认链的 collector（缺配的链不入表 → 引擎 409 NOT_CONFIGURED）。
    collectors: Object.keys(collectors).length > 0 ? collectors : undefined,
    // P3 形状变更（payments 0.2.2）：`stablecoin` 单对象 → `stablecoins` **数组**
    // （一链可多币，各币自带 priceWei / chain）。网关目前按结算链配单币。
    stablecoins:
      config.stablecoinEnabled && config.stablecoinAsset
        ? [
            {
              enabled: true,
              asset: config.stablecoinAsset,
              // 精度按结算链取：BSC 的 Binance-Peg USDC 是 18 位，ETH/Base 是 6 位。
              // 显式 STABLECOIN_DECIMALS 仍可覆盖（如接入其他币种的包装版本）。
              decimals: config.stablecoinDecimals ?? (isAaChain(chain) ? keelStablecoinDecimals(chain) : 6),
              priceWei: config.stablecoinPriceWei,
              domainName: config.stablecoinDomainName,
              permit2: config.stablecoinPermit2,
            },
          ]
        : undefined,
  },
  // a2a rail: enabled when the x402 verification engine is on (module default).
  a2a: { enabled: config.x402Enabled },
  // Period-authorization seam: module-owned payment_authorizations table.
  authorizations: new PgAuthorizationStore(getPool()),
  logger: {
    info: (msg) => console.log(`[payments] ${msg}`),
    warn: (msg) => console.warn(`[payments] ${msg}`),
    error: (msg) => console.error(`[payments] ${msg}`),
  },
})
