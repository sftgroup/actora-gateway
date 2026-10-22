// ---------------------------------------------------------------------------
// Actora Gateway — infraX aa-relay 客户端 + AA SDK 基础设施
// ---------------------------------------------------------------------------
// 自动续订（ERC-4337）所有模块共用的低层能力：
//   - @keelcodes/sdk/aa 加载（CJS，require 一次并缓存）
//   - **按链**的 Kernel v3 AA 链配置（getAaChainConfig(chain)）+ 能力门禁
//     （aaChainSupported）—— 未部署 AA 栈的链明确报错，绝不回退到 内部测试链
//   - **按链**的续订目标解析（subscriptionManagerFor / escrowFor）
//   - Keel AA HTTP 调用（relayRequest → `https://keel.codes/v1/wallet/session/*`，X-API-Key 鉴权）
//   - EIP-1559 fee 估算（estimateFees，失败兜底）
//   - session policy 编解码（parsePolicy / stringifyPolicy）
// 本模块为纯工具层，不触碰 DB / 不承载业务状态，供 aa-account /
// aa-session / aa-renewal 复用。
//
// ⚠️ 多链背景：subscription_id / plan_id 只在**链内**唯一（migration 035 把
//   subscription_plans / chain_subscriptions 主键改成 (chain, …)）。生产实测
//   subscription_id=1 同时存在于 base/bsc，plan_id=1 两链价格差 10 倍。
//   故所有与订阅/套餐相关的解析都必须带链，见 services/aa-session 与 aa-renewal。
// ---------------------------------------------------------------------------

import { createPublicClient, toFunctionSelector, type Address, type Hex } from 'viem'
import { config } from '../config'
import { CHAINS, rpcTransport, x402EscrowFor } from '../services/chain-config'
import { ZERO_ADDRESS } from './constants'

/** aa-relay 服务维度标识（session store / 计费按 product 隔离） */
export const AA_RELAY_PRODUCT = 'actora-auto-renew'

/** 自动续订的目标链集合（= 市场链；sepolia 仅合约测试，不开放自动续订）。 */
export const AA_CHAINS = ['bsc', 'ethereum', 'base'] as const
export type AaChain = (typeof AA_CHAINS)[number]

export function isAaChain(v: unknown): v is AaChain {
  return typeof v === 'string' && (AA_CHAINS as readonly string[]).includes(v)
}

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
 * 各链 AA 栈。bsc/ethereum/base 由 `AA_<CHAIN>_*` 环境变量提供，
 * **留空即该链不可用**。要放开一条链：补齐 EntryPoint/Kernel/validator/session
 * module 地址 + 该链的 relay + 智能账户 gas 与 escrow 金库。
 * 权威地址表与配置口径见 docs/aa-multichain-reply-infrax.md §2/§5。
 */
const AA_STACKS: Record<AaChain, Omit<AaStack, 'kernelVersion'>> = {
  bsc: { chainId: config.chainIdBsc, rpcUrl: CHAINS.bsc.rpcUrl, ...config.aaStackBsc },
  ethereum: { chainId: config.chainIdEthereum, rpcUrl: CHAINS.ethereum.rpcUrl, ...config.aaStackEthereum },
  base: { chainId: config.chainIdBase, rpcUrl: CHAINS.base.rpcUrl, ...config.aaStackBase },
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
 *   - BSC / ETH / BASE：走缺省 **0.3.1**（5 参数 initData）。infraX 口径明确
 *     `AA_<CHAIN>_KERNEL_VERSION` **不要设**（三链走缺省）。
 * 此前该值被写死成 `0.3.0-beta` 传给所有链 —— 三链一旦填了地址就会用错的 initData
 * 编码算出错的智能账户地址，故必须按链区分（当前三链一致，仍保留按链表以便日后分化）。
 */
export const AA_KERNEL_VERSION: Record<AaChain, string> = {
  bsc: '0.3.1',
  ethereum: '0.3.1',
  base: '0.3.1',
}

/**
 * 各链 session validator 的**签名契约**（链上模块版本决定，**配错则每次 agent 调用恒 AA24**）：
 *   - BSC / ETH / BASE（infraX 自研新模块）：链上只存 `permissionsHash`，签名需携带
 *     payload → `payload`（缺省 `onchain` 会静默失败，不报配置错）。
 *
 * 为什么在网关内置而不是读 env：本网关**自建 chainConfig**（不调 aa-sdk 的
 * `getChainConfig()`，见 docs/aa-multichain-reply2-infrax.md §4.1），env 版
 * `AA_<CHAIN>_SESSION_SIG_MODE` 不会流到 builder；显式按链传值可避免「env 没设就静默走
 * onchain」这一最危险的失败模式。取值与 aa-sdk 内置 `BUILTIN_CHAIN_DEFAULTS`（0.2.0）一致。
 */
export const AA_SESSION_SIG_MODE: Record<AaChain, 'onchain' | 'payload'> = {
  bsc: 'payload',
  ethereum: 'payload',
  base: 'payload',
}

/** 取该链的 AA 栈；未知链或未部署 AA 栈的链**抛错**（不静默回退到 内部测试链）。 */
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
 * 事件记账续期）。与 services/x402.ts 的入账口径同源（`x402EscrowFor`）：
 * 各链需显式配置 `X402_<CHAIN>_ESCROW_ADDRESS`（infraX 口径）；未配置返回 null
 * ⇒ 该链不能用 x402 轨道。**该地址必须与 payments 引擎 `tx.to == escrow` 判定所用
 * 地址同值**，否则充值上链成功但入账静默失败。
 */
export function escrowFor(chain: string): Address | null {
  const addr = isAaChain(chain) ? x402EscrowFor(chain) : ''
  return addr ? (addr as Address) : null
}

/**
 * 该链的**AA 服务费金库**（relay A-10 计费，aa-funding 的资金预检项之一）。
 * 需显式配置 `ESCROW_<CHAIN>_ADDRESS`（infraX 口径），未配置返回 null
 * （该链的资金预检按不可用处理）。
 */
export function relayEscrowFor(chain: string): Address | null {
  const addr =
    chain === 'bsc'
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
 * `AA_RELAY_SERVICE_FEE_WEI`（2.46e15 = 内部测试链 现网实测单次预扣）。
 * 按链覆盖是必要的：ETH 主网一笔 UserOp 的 gas 远高于 内部测试币，用全局值会低估。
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
  bsc: 'BNB',
  ethereum: 'ETH',
  base: 'ETH',
}

/**
 * aa-relay 的 chain 标识。infraX 侧 relay 按市场链名原样传参；
 * `AA_RELAY_CHAIN` 是历史遗留的映射键，已无需要映射的链，保留配置项以兼容既有部署。
 */
export function relayChainFor(chain: string): string {
  return chain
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

/**
 * 固定 gas 上限（EntryPoint 按实际用量结算，未用部分退还）。
 *
 * 取值 = Keel SDK 2.3.2 的 DEFAULT_OP_GAS：真实用量 ~300k，800k/600k 已留足余量。
 * ⚠️ 不能开太大：token paymaster 在 validation 阶段按 `maxFeePerGas × 全部 gas 上限`
 * **预扣**稳定币（postOp 退差），1.5M/800k 的旧值在 ETH 主网能预扣 ~2.4 USDC，
 * 小额账户直接 AA33。
 */
export const AA_GAS = {
  callGasLimit: 800_000n,
  verificationGasLimit: 600_000n,
  preVerificationGas: 100_000n,
}

/** fee 估算失败兜底（1 gwei tip / 3 gwei cap，避免 0 被 bundler 拒绝） */
export const DEFAULT_FEE = { maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }

// @keelcodes/sdk/aa 为 CJS（可同步 require），加载一次并缓存
let keelAa: any = null
export function loadKeelAa(): any {
  if (!keelAa) keelAa = require('@keelcodes/sdk/aa')
  return keelAa
}

export function isAutoRenewEnabled(): boolean {
  if (!config.aaAutoRenewEnabled || !config.aaRelayUrl || !config.aaRelayApiKey) return false
  // 标准 Bundler RPC 走 wallet 模块 key（sk_wallet_*）；legacy 沿用 relay key。
  return config.aaBundlerMode === 'legacy' || Boolean(config.aaBundlerApiKey)
}

/** 按链的 Kernel v3 AA 链配置（默认 BSC）。 */
export function getAaChainConfig(chain: AaChain = 'bsc'): any {
  const s = requireAaStack(chain)
  return {
    network: 'evm',
    chainId: s.chainId,
    entryPointVersion: '0.7',
    entryPoint: s.entryPoint as Address,
    rpcUrl: s.rpcUrl,
    kernelVersion: s.kernelVersion, // 按链（当前 BSC/ETH/BASE 均为 0.3.1，5 参数 initData）
    // 按链：三链 payload（链上只存 permissionsHash）。**必须显式传** ——
    // 本网关自建 chainConfig，aa-sdk 的 env 读取路径不经此处，缺省会静默走 onchain → 恒 AA24。
    sessionSigMode: AA_SESSION_SIG_MODE[chain],
    kernelFactory: s.kernelFactory as Address,
    kernelImplementation: s.kernelImplementation as Address,
    sessionModule: s.sessionModule as Address,
    validatorAddress: s.ecdsaValidator as Address,
    bundlers: [],
  }
}

export function aaPublicClient(chain: AaChain = 'bsc') {
  return createPublicClient({ transport: rpcTransport(chain) })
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

/**
 * 标准 ERC-4337 Bundler RPC 错误（JSON-RPC 2.0 `error` 对象）。
 * 与 RelayRequestError 的关键差异：余额不足不是 HTTP 402，而是 **HTTP 200 +
 * `error.data.httpStatus === 402`**（Keel 2026-10-20 契约），**不可退避重试**。
 */
export class BundlerRpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: { code?: string; httpStatus?: number } & Record<string, unknown>,
  ) {
    super(message)
    this.name = 'BundlerRpcError'
  }

  /** 余额不足（充值后重新提交，禁止重试） */
  get isInsufficientFunds(): boolean {
    return this.data?.httpStatus === 402 || this.data?.code === 'INSUFFICIENT_BALANCE'
  }
}

/** 标准 Bundler RPC 端点：`{AA_BUNDLER_URL}/v1/bundler/{chain}` */
export function bundlerRpcUrl(chain: AaChain = 'bsc'): string {
  return `${config.aaBundlerUrl.replace(/\/+$/, '')}/v1/bundler/${chain}`
}

/** 标准 Bundler JSON-RPC 调用（Bearer sk_wallet_*；单请求，不自动 batch）。 */
export async function bundlerRpc(
  chain: AaChain,
  method: string,
  params: unknown[],
  timeoutMs = 30_000,
): Promise<any> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(bundlerRpcUrl(chain), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.aaBundlerApiKey}`,
      },
      body: JSON.stringify(
        { jsonrpc: '2.0', id: Date.now(), method, params },
        (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
      ),
      signal: ctrl.signal,
    })
    const body = (await res.json().catch(() => null)) as
      | { result?: any; error?: { code?: number; message?: string; data?: any } }
      | null
    if (!res.ok) {
      throw new BundlerRpcError(
        `bundler ${method} HTTP ${res.status}: ${body?.error?.message ?? res.statusText}`,
        res.status,
        body?.error?.data,
      )
    }
    if (!body || body.error) {
      throw new BundlerRpcError(
        `bundler ${method} failed: ${body?.error?.message ?? 'empty response'}`,
        typeof body?.error?.code === 'number' ? body.error.code : -32603,
        body?.error?.data,
      )
    }
    return body.result
  } finally {
    clearTimeout(timer)
  }
}

/** aa-relay 统一调用（Keel canonical 入口 `https://keel.codes`；code!==0 或非 2xx 抛错）。
 *  鉴权**只发** `Authorization: Bearer`：canonical `/v1/wallet/session/*` 认 `sk_wallet_*`
 *  的 Bearer；`/aa-relay/` 前缀入口对 bridge key 同样认 Bearer。
 *  ⚠️ 不能同时带 `X-API-Key` —— 实测 wallet key 下 Bearer+X-API-Key 会被 X-API-Key
 *  分支判 401（`{"code":"UNAUTHORIZED"}`）。
 *  timeoutMs：默认 30s；`/v1/wallet/session/revoke`(wait:true) 等同步接口需覆盖 relay 的
 *  charge（escrow 上链 ~12s）+ bundler 模拟/收据轮询（≤120s）总耗时 → 150s。
 *  UserOp 的长耗时广播请走 submitUserOp（异步 202 + 轮询，避免长连接超时）。 */
export async function relayRequest(path: string, body?: unknown, timeoutMs = 30_000): Promise<any> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${config.aaRelayUrl.replace(/\/+$/, '')}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.aaRelayApiKey}`,
      },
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
 * legacy 通道：`/v1/wallet/session/userops` 异步提交 + 轮询收据（infraX REQ-3 正式口径，2026-08-21）：
 * 提交 `wait:false` → 立即 202 + userOpHash（长连接解耦，避免代理/网关超时）；
 * 随后 GET `/v1/wallet/session/userops/:hash` 轮询状态机。异步收据后 relay 后台自动结算退差
 * （与同步同口径）。`pollMs` 内仍 pending 视为超时返回（预扣保留、仅告警），
 * 调用方按非致命处理。
 */
export interface UserOpSubmission {
  userOpHash: string
  status: 'pending' | 'confirmed' | 'reverted'
  receipt?: any
}

/** legacy：`/v1/wallet/session/userops` 提交 + 轮询（单次尝试；retry 见 submitUserOp）。 */
async function submitUserOpLegacyOnce(
  op: any,
  opts: { pollMs?: number; pollIntervalMs?: number; chain?: AaChain } = {},
): Promise<UserOpSubmission> {
  const { pollMs = 150_000, pollIntervalMs = 5_000, chain = 'bsc' } = opts
  const res = await relayRequest('/v1/wallet/session/userops', { chain: relayChainFor(chain), op, wait: false }, 30_000)
  const userOpHash: string = res?.userOpHash ?? res?.opHash
  if (!userOpHash) throw new Error(`aa-relay /v1/wallet/session/userops (wait:false) returned no userOpHash: ${JSON.stringify(res)}`)
  let status: UserOpSubmission['status'] =
    res?.status === 'confirmed' || res?.status === 'reverted' ? res.status : 'pending'
  let receipt: any = res?.receipt ?? null
  const deadline = Date.now() + pollMs
  while (status === 'pending' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs))
    const q = await relayRequest(`/v1/wallet/session/userops/${userOpHash}`, undefined, 30_000)
    status = q?.status === 'confirmed' || q?.status === 'reverted' ? q.status : 'pending'
    receipt = q?.receipt ?? receipt
  }
  return { userOpHash, status, receipt }
}

/**
 * standard：`eth_sendUserOperation` → `eth_getUserOperationReceipt` 轮询。
 * 与 legacy 同语义（立即返回 hash、后台结算退差）；不重试——余额不足时
 * Keel 返回 `error.data.httpStatus=402`，重试只会重复失败，充值后重新提交。
 */
async function submitUserOpStandardOnce(
  op: any,
  opts: { pollMs?: number; pollIntervalMs?: number; chain?: AaChain } = {},
): Promise<UserOpSubmission> {
  const { pollMs = 150_000, pollIntervalMs = 5_000, chain = 'bsc' } = opts
  const cfg = getAaChainConfig(chain)
  const rpcOp = loadKeelAa().userOpToRpc(op)
  const userOpHash: string = await bundlerRpc(chain, 'eth_sendUserOperation', [rpcOp, cfg.entryPoint])
  if (!userOpHash) throw new Error(`bundler eth_sendUserOperation returned no userOpHash: ${JSON.stringify(userOpHash)}`)

  let status: UserOpSubmission['status'] = 'pending'
  let receipt: any = null
  const deadline = Date.now() + pollMs
  while (status === 'pending' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs))
    const q = await bundlerRpc(chain, 'eth_getUserOperationReceipt', [userOpHash])
    if (!q) continue
    receipt = q.receipt ?? q
    status = q.success === true || q.receipt?.status === '0x1' ? 'confirmed' : 'reverted'
  }
  return { userOpHash, status, receipt }
}

/** UserOp 提交（按 `AA_BUNDLER_MODE` 选择通道）。
 *
 *  legacy 模式仅在 402 时指数退避重试：relay 先预扣后广播，402 = 预扣失败且
 *  **未广播**（幂等安全）。典型场景是 ETH 主网 gas 高涨使预扣额顶到 escrow 的
 *  perTx 限额（infraX reply2 §3.7）——退避后 relay 按当时 gas 重算预扣。
 *  standard（默认）**不重试任何错误**：余额不足是 HTTP 200 + data.httpStatus=402，
 *  充值后重新提交即可；网关侧由下一轮扫描自然重试。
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
  if (config.aaBundlerMode !== 'legacy') return submitUserOpStandardOnce(op, opts)
  const { retries = config.aaRelay402Retries, backoffSec = config.aaRelay402BackoffSec } = opts
  for (let attempt = 0; ; attempt++) {
    try {
      return await submitUserOpLegacyOnce(op, opts)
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
 * 未配置的链不设上限。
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
  chain: AaChain = 'bsc',
): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  let fees = { ...DEFAULT_FEE }
  try {
    const est = await aaPublicClient(chain).estimateFeesPerGas()
    fees = {
      maxFeePerGas: est.maxFeePerGas ?? DEFAULT_FEE.maxFeePerGas,
      maxPriorityFeePerGas: est.maxPriorityFeePerGas ?? DEFAULT_FEE.maxPriorityFeePerGas,
    }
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
