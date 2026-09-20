// ---------------------------------------------------------------------------
// Actora Gateway — infraX aa-relay 客户端 + AA SDK 基础设施
// ---------------------------------------------------------------------------
// 自动续订（ERC-4337）所有模块共用的低层能力：
//   - @0xinfrax/aa-sdk 动态加载（ESM-only，gateway 为 CJS）
//   - **按链**的 Kernel v3 AA 链配置（getAaChainConfig(chain)）+ 能力门禁
//     （aaChainSupported）—— 未部署 AA 栈的链明确报错，绝不回退到 OxaChain
//   - **按链**的续订目标解析（subscriptionManagerFor / escrowFor）
//   - aa-relay HTTP 调用（relayRequest，X-API-Key 鉴权）
//   - EIP-1559 fee 估算（estimateFees，失败兜底）
//   - session policy 编解码（parsePolicy / stringifyPolicy）
// 本模块为纯工具层，不触碰 DB / 不承载业务状态，供 aa-account /
// aa-session / aa-renewal 复用。
//
// ⚠️ 多链背景：subscription_id / plan_id 只在**链内**唯一（migration 035 把
//   subscription_plans / chain_subscriptions 主键改成 (chain, …)）。生产实测
//   subscription_id=1 同时存在于 base/bsc/oxachain，plan_id=1 三链价格差 10 倍。
//   故所有与订阅/套餐相关的解析都必须带链，见 services/aa-session 与 aa-renewal。
// ---------------------------------------------------------------------------

import { createPublicClient, http, toFunctionSelector, type Address, type Hex } from 'viem'
import { config } from '../config'
import { CHAINS } from '../services/chain-config'

/** aa-relay 服务维度标识（session store / 计费按 product 隔离） */
export const AA_RELAY_PRODUCT = 'actora-auto-renew'

/** 自动续订的目标链集合（= 市场链；sepolia 仅合约测试，不开放自动续订）。 */
export const AA_CHAINS = ['oxachain', 'bsc', 'ethereum', 'base'] as const
export type AaChain = (typeof AA_CHAINS)[number]

export function isAaChain(v: unknown): v is AaChain {
  return typeof v === 'string' && (AA_CHAINS as readonly string[]).includes(v)
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

/** 一条链的 AA 栈（EntryPoint v0.7 + Kernel v3 三件套 + RPC/chainId）。 */
interface AaStack {
  chainId: number
  rpcUrl: string
  entryPoint: string
  kernelFactory: string
  kernelImplementation: string
  ecdsaValidator: string
  sessionModule: string
  /** Kernel v3 实现版本（决定 `initialize` 参数个数；见 AA_KERNEL_VERSION） */
  kernelVersion: string
}

/**
 * 各链 AA 栈。OxaChain 已部署（生产地址来自 infraX AA_SDK_TECH_DESIGN §8.3）；
 * bsc/ethereum/base 由 `AA_<CHAIN>_*` 环境变量提供，**留空即该链不可用**。
 * 要放开一条链：补齐 EntryPoint/Kernel/validator/session module 地址 + 该链的
 * relay（infraX 侧四链已就绪）+ 智能账户 gas 与 escrow 金库。
 * 权威地址表与配置口径见 docs/aa-multichain-reply-infrax.md §2/§5。
 */
const AA_STACKS: Record<AaChain, Omit<AaStack, 'kernelVersion'>> = {
  oxachain: {
    chainId: config.chainIdOxaChain,
    rpcUrl: config.rpcUrlOxaChain,
    entryPoint: config.aaEntryPointOxaChain,
    kernelFactory: config.aaKernelFactoryOxaChain,
    kernelImplementation: config.aaKernelImplementationOxaChain,
    ecdsaValidator: config.aaEcdsaValidatorOxaChain,
    sessionModule: config.aaSessionModuleOxaChain,
  },
  bsc: { chainId: config.chainIdBsc, rpcUrl: config.rpcUrlBsc, ...config.aaStackBsc },
  ethereum: { chainId: config.chainIdEthereum, rpcUrl: config.rpcUrlEthereum, ...config.aaStackEthereum },
  base: { chainId: config.chainIdBase, rpcUrl: config.rpcUrlBase, ...config.aaStackBase },
}

/** 该链是否具备 AA 能力（EntryPoint/Kernel/validator/session module 四项齐全）。 */
export function aaChainSupported(chain: string): boolean {
  if (!isAaChain(chain)) return false
  const s = AA_STACKS[chain]
  return Boolean(
    s.entryPoint && s.kernelFactory && s.kernelImplementation && s.ecdsaValidator && s.sessionModule,
  )
}

/**
 * 各链的 Kernel v3 实现版本 —— 决定 `initialize` 的参数个数，**错则部署 revert**：
 *   - OxaChain：链上实现为 **v3.0-beta**（`initialize` 4 参数 `0x12af322c`，eth_call 实证；
 *     用 0.3.1 的 5 参数编码会 revert）；
 *   - BSC / ETH / BASE：走缺省 **0.3.1**（5 参数 initData）。infraX 口径明确
 *     `AA_<CHAIN>_KERNEL_VERSION` **不要设**（三链走缺省）。
 * 此前该值被写死成 `0.3.0-beta` 传给所有链 —— 三链一旦填了地址就会用错的 initData
 * 编码算出错的智能账户地址，故必须按链区分。
 */
export const AA_KERNEL_VERSION: Record<AaChain, string> = {
  oxachain: '0.3.0-beta',
  bsc: '0.3.1',
  ethereum: '0.3.1',
  base: '0.3.1',
}

/**
 * 各链 session validator 的**签名契约**（链上模块版本决定，**配错则每次 agent 调用恒 AA24**）：
 *   - OxaChain `0xfbbca78d…`：权限数组存链上，签名 = sessionId(32B) ‖ sig → `onchain`；
 *   - BSC / ETH / BASE（infraX 自研新模块）：链上只存 `permissionsHash`，签名需携带
 *     payload → `payload`（缺省 `onchain` 会静默失败，不报配置错）。
 *
 * 为什么在网关内置而不是读 env：本网关**自建 chainConfig**（不调 aa-sdk 的
 * `getChainConfig()`，见 docs/aa-multichain-reply2-infrax.md §4.1），env 版
 * `AA_<CHAIN>_SESSION_SIG_MODE` 不会流到 builder；显式按链传值可避免「env 没设就静默走
 * onchain」这一最危险的失败模式。取值与 aa-sdk 内置 `BUILTIN_CHAIN_DEFAULTS`（0.2.0）一致。
 */
export const AA_SESSION_SIG_MODE: Record<AaChain, 'onchain' | 'payload'> = {
  oxachain: 'onchain',
  bsc: 'payload',
  ethereum: 'payload',
  base: 'payload',
}

/** 取该链的 AA 栈；未知链或未部署 AA 栈的链**抛错**（不静默回退到 OxaChain）。 */
function requireAaStack(chain: string): AaStack {
  if (!isAaChain(chain)) {
    throw new Error(`unknown chain '${chain}' (expected one of ${AA_CHAINS.join('/')})`)
  }
  if (!aaChainSupported(chain)) {
    throw new Error(
      `auto-renew is not available on '${chain}': AA infrastructure (EntryPoint / Kernel / validator / session module) is not configured`,
    )
  }
  return { ...AA_STACKS[chain], kernelVersion: AA_KERNEL_VERSION[chain] }
}

/**
 * 该链的 SubscriptionManager —— chain 轨道的会话白名单 target 与续订 UserOp 目标。
 * 地址取 chain-config 的单一来源（`SUBSCRIPTION_MANAGER_*`）。
 */
export function subscriptionManagerFor(chain: string): Address {
  requireAaStack(chain)
  const addr = CHAINS[chain as AaChain].subscriptionManager
  if (!addr || addr.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`SubscriptionManager is not configured on '${chain}'`)
  }
  return addr as Address
}

/**
 * 该链的 escrow 金库 —— x402 轨道的续订目标（充值一期价格，网关按 Deposited
 * 事件记账续期）。与 services/x402.ts 的入账口径同源：OxaChain 沿用
 * X402_ESCROW_ADDRESS（回退 AA_ESCROW_ADDRESS），其余链需显式配置
 * `X402_<CHAIN>_ESCROW_ADDRESS`（infraX 口径）；未配置返回 null ⇒ 该链不能用
 * x402 轨道。**该地址必须与 payments 引擎 `tx.to == escrow` 判定所用地址同值**，
 * 否则充值上链成功但入账静默失败。
 */
export function escrowFor(chain: string): Address | null {
  const addr =
    chain === 'oxachain'
      ? config.x402EscrowAddress || config.aaEscrowAddress
      : chain === 'bsc'
        ? config.x402EscrowAddressBsc
        : chain === 'ethereum'
          ? config.x402EscrowAddressEthereum
          : chain === 'base'
            ? config.x402EscrowAddressBase
            : ''
  return addr ? (addr as Address) : null
}

/**
 * 该链的**AA 服务费金库**（relay A-10 计费，aa-funding 的资金预检项之一）。
 * OxaChain 用 aaEscrowAddress（`ESCROW_OXACHAIN_ADDRESS` → `AA_ESCROW_ADDRESS`）；
 * 其余链需显式配置 `ESCROW_<CHAIN>_ADDRESS`（infraX 口径），未配置返回 null
 * （该链的资金预检按不可用处理）。
 */
export function relayEscrowFor(chain: string): Address | null {
  const addr =
    chain === 'oxachain'
      ? config.aaEscrowAddress
      : chain === 'bsc'
        ? config.aaRelayEscrowBsc
        : chain === 'ethereum'
          ? config.aaRelayEscrowEthereum
          : chain === 'base'
            ? config.aaRelayEscrowBase
            : ''
  return addr ? (addr as Address) : null
}

/**
 * 该链的单次 relay 服务费预检阈值（wei，原生币计价）。留空回退全局
 * `AA_RELAY_SERVICE_FEE_WEI`（2.46e15 = OxaChain 现网实测单次预扣）。
 * 按链覆盖是必要的：ETH 主网一笔 UserOp 的 gas 远高于 OXA，用全局值会低估。
 * 待 infraX 给出按链口径后填值（见 docs/aa-multichain-requirements-infrax.md AA-MC-6）。
 */
export function relayServiceFeeWeiFor(chain: string): bigint {
  const perChain =
    chain === 'bsc'
      ? config.aaRelayServiceFeeBscWei
      : chain === 'ethereum'
        ? config.aaRelayServiceFeeEthereumWei
        : chain === 'base'
          ? config.aaRelayServiceFeeBaseWei
          : ''
  return BigInt(perChain || config.aaRelayServiceFeeWei)
}

/** 各链原生币符号（部署智能账户时的 chain 对象用）。 */
export const NATIVE_SYMBOL: Record<AaChain, string> = {
  oxachain: 'OXA',
  bsc: 'BNB',
  ethereum: 'ETH',
  base: 'ETH',
}

/**
 * aa-relay 的 chain 标识。`AA_RELAY_CHAIN` 是**我方**的键（把 'oxachain' 映射为
 * relay 侧使用的链标识），不是 relay 的单链约束 —— infraX 侧 relay 已四链就绪
 * （回执 E1），其余链按链名原样传参。
 */
export function relayChainFor(chain: string): string {
  return chain === 'oxachain' ? config.aaRelayChain : chain
}

/** SubscriptionManager.subscribe(uint256) selector（会话策略 target 与续订 UserOp 共用） */
export const SUBSCRIBE_SELECTOR: Hex = toFunctionSelector('subscribe(uint256)')

/**
 * ERC-20 `approve(address,uint256)` selector —— **ERC-20 计价订阅**（轨 A）的一次性授信。
 *
 * 为什么必须落在 approve 上（两条链上/协议约束叠加的结果）：
 *   1. 合约侧是 pull：SubscriptionManager.subscribe() 对 ERC-20 计划走
 *      `safeTransferFrom(msg.sender, address(this), plan.price)`（合约 L265），故智能账户
 *      必须先给 SubscriptionManager 授信；
 *   2. session key **不能调 `transferFrom`**（`0x23b872dd` 链上被拒，防绕过，见 infraX
 *      reply4 §1.1 边界 1）⇒ 授信只能由 session/owner 通过 `approve` 表达；
 *   3. `tokenLimits` 只对「本次调用的 target == token 合约」生效（SDK `session-validate`：
 *      `find(t => t.token === call.target)`），而 approve 正是该形态（金额取末位 uint256）。
 * 即：**ERC-20 订阅的金额级链上限额只作用在 approve 这一笔上**，subscribe 内部那次
 * pull 拿不到 token 金额约束（由 `targets`/`selectors`/`countLimit` 兜底）。
 */
export const ERC20_APPROVE_SELECTOR: Hex = toFunctionSelector('approve(address,uint256)')

/**
 * InfraXEscrow.deposit() selector —— **x402 轨道**续订 UserOp 的目标选择器。
 * x402 轨道的订阅由 escrow 充值入账（gateway/src/services/x402.ts 的 Deposited
 * 事件兜底），故自动续订要重放的是「再充一期价格到金库」，而不是 subscribe()。
 */
export const ESCROW_DEPOSIT_SELECTOR: Hex = toFunctionSelector('deposit()')

/** 固定 gas 上限（Kernel v3 ENABLE-mode 验证阶段安装模块，预留余量；EntryPoint 按实际用量结算，未用部分退还） */
export const AA_GAS = {
  callGasLimit: 1_500_000n,
  verificationGasLimit: 800_000n,
  preVerificationGas: 60_000n,
}

/** fee 估算失败兜底（1 gwei tip / 3 gwei cap，避免 0 被 bundler 拒绝） */
export const DEFAULT_FEE = { maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }

// @0xinfrax/aa-sdk 为 ESM-only（gateway 为 CJS），动态 import 一次并缓存
let aaModule: any = null
export async function loadAaSdk(): Promise<any> {
  if (!aaModule) aaModule = await import('@0xinfrax/aa-sdk')
  return aaModule
}

export function isAutoRenewEnabled(): boolean {
  return config.aaAutoRenewEnabled && Boolean(config.aaRelayUrl && config.aaRelayApiKey)
}

/** 按链的 Kernel v3 AA 链配置（默认 OxaChain，保持既有调用点行为不变）。 */
export function getAaChainConfig(chain: AaChain = 'oxachain'): any {
  const s = requireAaStack(chain)
  return {
    network: 'evm',
    chainId: s.chainId,
    entryPointVersion: '0.7',
    entryPoint: s.entryPoint as Address,
    rpcUrl: s.rpcUrl,
    kernelVersion: s.kernelVersion, // 按链：OxaChain 0.3.0-beta（4 参数），BSC/ETH/BASE 0.3.1（5 参数）
    // 按链：三链 payload（链上只存 permissionsHash）／OxaChain onchain。**必须显式传** ——
    // 本网关自建 chainConfig，aa-sdk 的 env 读取路径不经此处，缺省会静默走 onchain → 恒 AA24。
    sessionSigMode: AA_SESSION_SIG_MODE[chain],
    kernelFactory: s.kernelFactory as Address,
    kernelImplementation: s.kernelImplementation as Address,
    sessionModule: s.sessionModule as Address,
    validatorAddress: s.ecdsaValidator as Address,
    bundlers: [],
  }
}

export function aaPublicClient(chain: AaChain = 'oxachain') {
  return createPublicClient({ transport: http(requireAaStack(chain).rpcUrl) })
}

/**
 * aa-relay 返回非 2xx 或 `code !== 0` 时抛出，**携带 HTTP status**。
 * 区分 402 的意义：relay 是「先预扣后广播」——402 = 该链 escrow 预扣失败
 * （余额/限额不足，或 gas 高涨使预扣额顶到 perTx 上限，infraX reply2 §3.7），
 * **此时没有任何 UserOp 被广播**，故退避重试是安全的；其余 4xx/5xx 重试无意义。
 */
export class RelayRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** relay 业务码（json.code）；成功为 0。用于兼容「HTTP 200 + code=402」的返回形态 */
    readonly code?: number,
  ) {
    super(message)
    this.name = 'RelayRequestError'
  }

  /** 是否为「预扣失败」类错误（HTTP 402 或业务码 402）—— 唯一可退避重试的类别 */
  get isInsufficientFunds(): boolean {
    return this.status === 402 || this.code === 402
  }
}

/** aa-relay 统一调用（X-API-Key 鉴权；code!==0 或非 2xx 抛错）。
 *  timeoutMs：默认 30s；/v1/session/revoke(wait:true) 等同步接口需覆盖 relay 的
 *  charge（escrow 上链 ~12s）+ bundler 模拟/收据轮询（≤120s）总耗时 → 150s。
 *  /v1/userops 的长耗时广播请走 submitUserOp（异步 202 + 轮询，避免长连接超时）。 */
export async function relayRequest(path: string, body?: unknown, timeoutMs = 30_000): Promise<any> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${config.aaRelayUrl.replace(/\/+$/, '')}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.aaRelayApiKey },
      body: body === undefined ? undefined : JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
      signal: ctrl.signal,
    })
    const json = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: any } | null
    if (!res.ok || !json || json.code !== 0) {
      throw new RelayRequestError(
        `aa-relay ${path} failed: ${res.status} ${json?.message ?? JSON.stringify(json) ?? res.statusText}`,
        res.status,
        typeof json?.code === 'number' ? json.code : undefined,
      )
    }
    return json.data
  } finally {
    clearTimeout(timer)
  }
}

/**
 * `/v1/userops` 异步提交 + 轮询收据（infraX REQ-3 正式口径，2026-08-21）：
 * 提交 `wait:false` → 立即 202 + userOpHash（长连接解耦，避免代理/网关超时）；
 * 随后 GET `/v1/userops/:hash` 轮询状态机。异步收据后 relay 后台自动结算退差
 * （与同步同口径）。`pollMs` 内仍 pending 视为超时返回（预扣保留、仅告警），
 * 调用方按非致命处理。
 */
export interface UserOpSubmission {
  userOpHash: string
  status: 'pending' | 'confirmed' | 'reverted'
  receipt?: any
}

/** /v1/userops 提交 + 轮询（单次尝试；retry 逻辑见 submitUserOp）。 */
async function submitUserOpOnce(
  op: any,
  opts: { pollMs?: number; pollIntervalMs?: number; chain?: AaChain } = {},
): Promise<UserOpSubmission> {
  const { pollMs = 150_000, pollIntervalMs = 5_000, chain = 'oxachain' } = opts
  const res = await relayRequest('/v1/userops', { chain: relayChainFor(chain), op, wait: false }, 30_000)
  const userOpHash: string = res?.userOpHash ?? res?.opHash
  if (!userOpHash) throw new Error(`aa-relay /v1/userops (wait:false) returned no userOpHash: ${JSON.stringify(res)}`)
  let status: UserOpSubmission['status'] =
    res?.status === 'confirmed' || res?.status === 'reverted' ? res.status : 'pending'
  let receipt: any = res?.receipt ?? null
  const deadline = Date.now() + pollMs
  while (status === 'pending' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs))
    const q = await relayRequest(`/v1/userops/${userOpHash}`, undefined, 30_000)
    status = q?.status === 'confirmed' || q?.status === 'reverted' ? q.status : 'pending'
    receipt = q?.receipt ?? receipt
  }
  return { userOpHash, status, receipt }
}

/** /v1/userops 提交（402 时指数退避重试）。
 *
 *  为什么只重试 402：relay 先预扣后广播，402 = 预扣失败且**未广播**（幂等安全）。
 *  典型场景是 ETH 主网 gas 高涨使预扣额顶到 escrow 的 perTx 限额（infraX reply2 §3.7）——
 *  退避后 relay 按当时 gas 重算预扣，gas 回落即可通过；仍不通过则由调用方按常规失败处理
 *  （续订下一轮扫描再试，不会静默成功）。
 *  重试次数/退避基数见 config.aaRelay402Retries / aaRelay402BackoffSec（指数：1×→2×→4×）。 */
export async function submitUserOp(
  op: any,
  opts: {
    pollMs?: number
    pollIntervalMs?: number
    chain?: AaChain
    retries?: number
    backoffSec?: number
  } = {},
): Promise<UserOpSubmission> {
  const { retries = config.aaRelay402Retries, backoffSec = config.aaRelay402BackoffSec } = opts
  for (let attempt = 0; ; attempt++) {
    try {
      return await submitUserOpOnce(op, opts)
    } catch (err) {
      const retryable = err instanceof RelayRequestError && err.isInsufficientFunds && attempt < retries
      if (!retryable) throw err
      await new Promise((r) => setTimeout(r, backoffSec * 1000 * 2 ** attempt))
    }
  }
}

/**
 * 该链的 `maxFeePerGas` 上限（wei）；未配置返回 null = 不设上限。
 *
 * 为什么需要：relay 预扣额 = 固定费 + 预估 gas × maxFeePerGas，而 ETH 主网
 * `ESCROW_ETHEREUM_PER_TX_LIMIT = 0.05 ETH` —— gas ≥ ~14 gwei 时单次预扣即触顶 → 402
 * （infraX reply2 §3.7）。收敛上限可把预扣压在限额内；代价是 gas 高涨期间 UserOp 可能
 * 不被打包，由 `submitUserOp` 的 402 退避重试兜底。
 * OxaChain 沿用现状（不设上限），需要时再加。
 */
export function maxFeePerGasCapWei(chain: string): bigint | null {
  const gwei =
    chain === 'bsc'
      ? config.aaMaxFeePerGasGweiBsc
      : chain === 'ethereum'
        ? config.aaMaxFeePerGasGweiEthereum
        : chain === 'base'
          ? config.aaMaxFeePerGasGweiBase
          : ''
  const n = gwei ? Number.parseFloat(gwei) : Number.NaN
  return Number.isFinite(n) && n > 0 ? BigInt(Math.round(n * 1e9)) : null
}

/** 给估算出的 fee 套上限（只降不升；tip 同样不得高于 cap，否则 bundler 拒收） */
export function applyFeeCap(
  chain: string,
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } {
  const cap = maxFeePerGasCapWei(chain)
  if (!cap) return fees
  return {
    maxFeePerGas: fees.maxFeePerGas > cap ? cap : fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas > cap ? cap : fees.maxPriorityFeePerGas,
  }
}

/** EIP-1559 fee 估算（失败用兜底，不阻断流程）—— 按链取 gas 市场，再套该链上限。 */
export async function estimateFees(
  chain: AaChain = 'oxachain',
): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  let fees = { ...DEFAULT_FEE }
  try {
    const aa = await loadAaSdk()
    fees = await aa.estimateFeesPerGas(getAaChainConfig(chain))
  } catch {
    // 保持兜底值（1 gwei tip / 3 gwei cap，避免 0 被 bundler 拒绝）
  }
  return applyFeeCap(chain, fees)
}

/** policy_json（bigint 已字符串化）→ 还原为 aa-sdk 需要的 SessionPolicy。
 *  pg 会把 jsonb 列自动解析为 JS 对象，此处兼容 string 与 object 两种形态。 */
export function parsePolicy(raw: string | any): any {
  const p = typeof raw === 'string' ? JSON.parse(raw) : raw
  p.validAfter = BigInt(p.validAfter ?? '0')
  p.validUntil = BigInt(p.validUntil)
  p.permissions = (p.permissions ?? []).map((perm: any) => ({
    ...perm,
    valueLimit: perm.valueLimit !== undefined ? BigInt(perm.valueLimit) : undefined,
    dailyLimit: perm.dailyLimit !== undefined ? BigInt(perm.dailyLimit) : undefined,
    tokenLimits: (perm.tokenLimits ?? []).map((tl: any) => ({
      ...tl,
      maxPerTx: BigInt(tl.maxPerTx),
      maxDaily: BigInt(tl.maxDaily),
    })),
  }))
  return p
}

/** 序列化 policy（bigint → 字符串，JSONB 可存） */
export function stringifyPolicy(policy: any): string {
  return JSON.stringify(policy, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
}
