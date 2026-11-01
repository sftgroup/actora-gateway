// ---------------------------------------------------------------------------
// Actora Gateway — Keel SDK v1（@keelcodes/sdk 2.3.x）适配层
// ---------------------------------------------------------------------------
// 2.3.x 把 AA 会话模型从「Kernel v3 session **module** + permissionsHash」换成
// 「KeelSessionValidator 副本（slot）+ PolicyHook + policyData」：
//   policyData = abi.encode(version=1, validAfter, validUntil, Rule[])
//   UserOp 摘要 = keccak256(userOpHash ‖ keccak256(policyData))
//   signature   = sessionId(32B) ‖ policyData ‖ sessionKeySig(65B)
// 链上只存 keccak256(policyData)，因此 **policy 必须与 enable 时逐字节一致**。
//
// 本模块只承载 v1 模型的能力，不替换 lib/aa-relay（旧 v0 引擎仍在服务）：
//   · Sdk 加载（CJS，直接 require）
//   · 按链 ChainAAConfig（内置三链地址 + 我方 RPC / bundler）
//   · fee 估算（viem + BSC tip 下限 + 现有 cap）
//   · 存量 policy_json → v1 SessionPolicy 的规范化（拒绝 v0 的 allowAnyTransfer 哨兵）
//   · agent 侧 UserOp（buildKeelSessionUserOp 封装）
//   · owner 侧 enable / revoke UserOp（2.3.2 起由 SDK 构造，输出待签名 digest）
//   · Kernel v3.1 首笔部署参数与反事实地址预测
// ---------------------------------------------------------------------------

import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'
import { config } from '../config'
import { CHAINS } from '../services/chain-config'
import { DEFAULT_FEE, applyFeeCap, type AaChain } from './aa-relay'

/** @keelcodes/sdk/aa 为 CJS，可同步 require；缓存一次。 */
let keelSdk: any = null
export function loadKeelSdk(): any {
  if (!keelSdk) keelSdk = require('@keelcodes/sdk/aa')
  return keelSdk
}

/**
 * 该链的 v1 ChainAAConfig：取 SDK 内置三链地址（validator / hook / paymaster /
 * EntryPoint），仅覆盖 RPC 与 bundler。
 *
 * bundler 默认走我方 `AA_BUNDLER_URL`，与旧引擎 `bundlerRpc()` 的拼接口径一致；
 * `AA_BUNDLER_MODE=legacy` 时不启用（legacy 走 relay 的 /v1/wallet/session/userops）。
 */
export function keelChainConfigFor(chain: AaChain): any {
  const sdk = loadKeelSdk()
  const base = String(config.aaBundlerUrl || '').replace(/\/+$/, '')
  const bundlerUrl = base ? `${base}/v1/bundler/${chain}` : undefined
  return sdk.keelChainConfig(chain, {
    rpcUrl: CHAINS[chain].rpcUrl,
    ...(bundlerUrl ? { bundlerUrl } : {}),
    ...(config.aaBundlerApiKey ? { bundlerHeaders: { 'X-API-Key': config.aaBundlerApiKey } } : {}),
  })
}

/** 该链 slot 0 的 session validator（v1 模型下「是否已安装 session」的判定地址）。 */
export function keelSessionValidatorFor(chain: AaChain): Address {
  const sdk = loadKeelSdk()
  const cfg = keelChainConfigFor(chain)
  return sdk.resolveKeelValidator(cfg, 0) as Address
}

/**
 * 各链 tip 下限。BSC 的 baseFee 为 0，`estimateFeesPerGas` 可能返回 0，
 * 而 0 tip 的 UserOp 会「打包成功但不付费」——必须显式抬到 1 gwei。
 */
const MIN_TIP_WEI: Record<AaChain, bigint> = {
  bsc: 1_000_000_000n,
  ethereum: 0n,
  base: 0n,
}

/** EIP-1559 fee 估算（viem）→ tip 下限 → 该链 cap。失败用兜底值，不阻断流程。 */
export async function estimateKeelFees(chain: AaChain): Promise<{
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
}> {
  let fees = { ...DEFAULT_FEE }
  try {
    const client = sdkPublicClient(chain)
    const est = await client.estimateFeesPerGas()
    if (est.maxFeePerGas && est.maxPriorityFeePerGas) {
      fees = { maxFeePerGas: est.maxFeePerGas, maxPriorityFeePerGas: est.maxPriorityFeePerGas }
    }
  } catch {
    // 保持兜底值
  }
  const floor = MIN_TIP_WEI[chain]
  if (fees.maxPriorityFeePerGas < floor) fees.maxPriorityFeePerGas = floor
  if (fees.maxFeePerGas < fees.maxPriorityFeePerGas) fees.maxFeePerGas = fees.maxPriorityFeePerGas
  return applyFeeCap(chain, fees)
}

function sdkPublicClient(chain: AaChain) {
  return loadKeelSdk().keelPublicClient(chain, CHAINS[chain].rpcUrl)
}

/**
 * 把库里 `policy_json`（或 v0 结构）规范化为 v1 `SessionPolicy`。
 *
 * 与 v0 的唯一不兼容点是 `allowAnyTransfer` 哨兵：v1 的 `toKeelRules()` 要求每条
 * permission 至少有一个 target，**不再支持任意地址的原生币转账**。
 *
 * ERC-20 不受此限制：Rule 的 target 是 token 合约，收款人写在
 * `transfer(address,uint256)` 的 calldata 里，任意收款人均可（selector 需为 0xa9059cbb）。
 * 因此按次支付若收款方动态变化，应改用 USDC 等 ERC-20，而不是原生币。
 *
 * 遇到哨兵直接报错，由调用方决定改用 ERC-20 规则或固定收款地址，绝不静默放行。
 */
export class UnsupportedPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedPolicyError'
  }
}

export interface KeelSessionPolicy {
  network?: 'evm'
  sessionId: string
  signer: Address
  validAfter: bigint
  validUntil: bigint
  permissions: Array<{
    targets: Address[]
    selectors?: Hex[]
    valueLimit?: bigint
    countLimit?: number
    dailyLimit?: bigint
    tokenLimits?: Array<{ token: Address; maxPerTx: bigint; maxDaily: bigint }>
  }>
}

export function normalizeSessionPolicy(raw: string | any): KeelSessionPolicy {
  const p = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!p?.sessionId) throw new UnsupportedPolicyError('policy.sessionId is required')
  if (!p?.signer) throw new UnsupportedPolicyError('policy.signer is required')
  const permissions = (p.permissions ?? []).map((perm: any, i: number) => {
    if (perm.allowAnyTransfer) {
      throw new UnsupportedPolicyError(
        `policy.permissions[${i}].allowAnyTransfer is not supported by the v1 session validator — use explicit target whitelist`,
      )
    }
    const targets = (perm.targets ?? []).map((t: string) => t as Address)
    if (targets.length === 0) {
      throw new UnsupportedPolicyError(
        `policy.permissions[${i}] has no target — the v1 validator rejects empty target lists`,
      )
    }
    return {
      targets,
      ...(perm.selectors?.length ? { selectors: perm.selectors as Hex[] } : {}),
      ...(perm.valueLimit !== undefined
        ? { valueLimit: BigInt(perm.valueLimit) }
        : {}),
      ...(perm.countLimit !== undefined ? { countLimit: Number(perm.countLimit) } : {}),
      ...(perm.dailyLimit !== undefined ? { dailyLimit: BigInt(perm.dailyLimit) } : {}),
      ...(perm.tokenLimits?.length
        ? {
            tokenLimits: perm.tokenLimits.map((tl: any) => ({
              token: tl.token as Address,
              maxPerTx: BigInt(tl.maxPerTx),
              maxDaily: BigInt(tl.maxDaily),
            })),
          }
        : {}),
    }
  })
  return {
    network: 'evm',
    sessionId: String(p.sessionId),
    signer: p.signer as Address,
    validAfter: BigInt(p.validAfter ?? 0),
    validUntil: BigInt(p.validUntil),
    permissions,
  }
}

/** ERC-20 `transfer(address,uint256)` selector（v1 的 token 规则必须显式收它）。 */
export const ERC20_TRANSFER_SELECTOR: Hex = '0xa9059cbb'

/**
 * ERC-20 转账调用：target 是 **token 合约**，收款人在 calldata 里。
 * v1 的 Rule 按 target 维度生效，因此这正是「任意收款人」的唯一可行形态。
 */
export function erc20TransferCall(
  token: Address,
  to: Address,
  amount: bigint,
): { target: Address; value: bigint; data: Hex } {
  return {
    target: token,
    value: 0n,
    data: encodeFunctionData({
      abi: parseAbi(['function transfer(address to, uint256 amount) returns (bool)']),
      functionName: 'transfer',
      args: [to, amount],
    }),
  }
}

/** 单币种按次规则：token 合约 + transfer selector + 单笔/周期金额上限 + 次数上限。 */
export function tokenTransferPermission(p: {
  token: Address
  maxPerTx: bigint
  maxDaily: bigint
  maxCalls: number
}): KeelSessionPolicy['permissions'][number] {
  return {
    targets: [p.token],
    selectors: [ERC20_TRANSFER_SELECTOR],
    countLimit: p.maxCalls,
    tokenLimits: [{ token: p.token, maxPerTx: p.maxPerTx, maxDaily: p.maxDaily }],
  }
}

/**
 * agent（session key）侧 UserOp：即签即广播前的一步。
 *
 * 优先由调用方传入 relay 预分配的 `nonce`（`POST /v1/wallet/session/nonce/allocate`），
 * 避免并发下从链上读到同一个 nonce；未传时退回链上 `getNonce`（串行场景）。
 *
 * 传 `paymaster` 时改走本地组装：SDK 2.3.2 的 `buildKeelSessionUserOp` 还**不带**
 * paymaster 字段，而 paymaster 字段参与 userOpHash —— 必须「先放字段 → 再算 hash →
 * 再签」，顺序不能反（倒过来签出的签名链上必失败）。
 */
export async function buildAgentSessionOp(p: {
  chain: AaChain
  account: Address
  policy: KeelSessionPolicy
  slot: number
  agentIndex?: number | bigint
  nonce?: bigint
  call: { target: Address; value?: bigint; data: Hex }
  sessionPrivateKey: Hex
  gas?: Record<string, bigint>
  paymaster?: KeelPaymaster
}): Promise<any> {
  const sdk = loadKeelSdk()
  const cfg = keelChainConfigFor(p.chain)

  if (!p.paymaster) {
    return sdk.buildKeelSessionUserOp({
      ...(p.nonce !== undefined ? {} : { client: sdkPublicClient(p.chain) }),
      chainConfig: cfg,
      account: p.account,
      policy: p.policy,
      slot: p.slot,
      ...(p.agentIndex !== undefined ? { agentIndex: p.agentIndex } : {}),
      ...(p.nonce !== undefined ? { nonce: p.nonce } : {}),
      call: { target: p.call.target, value: p.call.value ?? 0n, data: p.call.data },
      agentSigner: sdk.privateKeySigner(p.sessionPrivateKey),
      gas: p.gas ?? {},
    })
  }

  const nonce =
    p.nonce ??
    ((await sdkPublicClient(p.chain).readContract({
      address: cfg.entryPoint,
      abi: NONCE_ABI,
      functionName: 'getNonce',
      args: [p.account, sdk.validatorNonceKey(sdk.resolveKeelValidator(cfg, p.slot), p.agentIndex ?? 0)],
    })) as bigint)

  const op: any = {
    ...sdk.buildUserOpWithCallData({
      sender: p.account,
      nonce,
      callData: sdk.encodeExecuteUserOp(sdk.encodeExecute(p.call.target, p.call.value ?? 0n, p.call.data)),
      gas: p.gas ?? {},
    }),
    paymaster: p.paymaster.address,
    paymasterData: sdk.buildTokenPaymasterData({
      token: p.paymaster.token,
      ...(p.paymaster.clientPrice !== undefined ? { clientPrice: p.paymaster.clientPrice } : {}),
    }),
    paymasterVerificationGasLimit: p.paymaster.verificationGasLimit ?? DEFAULT_PAYMASTER_GAS.verificationGasLimit,
    paymasterPostOpGasLimit: p.paymaster.postOpGasLimit ?? DEFAULT_PAYMASTER_GAS.postOpGasLimit,
  }

  const policyData = sdk.encodeKeelPolicyData(p.policy) as Hex
  const userOpHash = sdk.getUserOpHash(op, cfg.entryPoint, cfg.chainId) as Hex
  const sig = await sdk
    .privateKeySigner(p.sessionPrivateKey)
    .signUserOp(sdk.keelSessionDigest(userOpHash, policyData))
  return {
    ...op,
    signature: sdk.encodeKeelSessionSignature({ sessionId: p.policy.sessionId, policyData, sig }),
  }
}

/** token paymaster：gas 由 paymaster 垫付，按 `token` 向智能账户结算。 */
export interface KeelPaymaster {
  address: Address
  token: Address
  /** 客户端报价（只有比链上价更保守时生效） */
  clientPrice?: bigint
  verificationGasLimit?: bigint
  postOpGasLimit?: bigint
}

/** paymaster 两段 gas 上限默认值（postOp 必须 ≥ refundPostopCost 40000）。 */
const DEFAULT_PAYMASTER_GAS = { verificationGasLimit: 200_000n, postOpGasLimit: 60_000n }

/** 该链的 KeelTokenPaymaster（三链同址）；token 缺省用 SDK 内置 USDC。 */
export function keelTokenPaymasterFor(chain: AaChain, token?: string | null): KeelPaymaster {
  const sdk = loadKeelSdk()
  return {
    address: sdk.KEEL_TOKEN_PAYMASTER as Address,
    token: (token || sdk.KEEL_USDC[chain]) as Address,
  }
}

/** 该链稳定币精度（BSC 的 Binance-Peg USDC 是 18 位，其余 6 位）。 */
export function keelStablecoinDecimals(chain: AaChain): number {
  return Number(loadKeelSdk().KEEL_USDC_DECIMALS[chain])
}

/** 该链的 USDC（SDK 内置地址表）：按次定价的唯一结算资产。 */
export function keelUsdcFor(chain: AaChain): { address: string; decimals: number; symbol: 'USDC' } {
  const sdk = loadKeelSdk()
  const address = sdk.KEEL_USDC?.[chain]
  if (!address) throw new Error(`USDC address is not configured for chain "${chain}"`)
  return {
    address: String(address).toLowerCase(),
    decimals: keelStablecoinDecimals(chain),
    symbol: 'USDC',
  }
}

const NONCE_ABI = parseAbi(['function getNonce(address sender, uint256 key) view returns (uint256)'])

/**
 * owner 侧 enable UserOp（**未签名**）：2.3.2 起由 SDK 构造。
 *
 *   callData = enableCallData ?? execute(installModule(KeelSessionValidator, …))
 *   nonce    = root 通道 getNonce(account, 0)（ENABLE 模式与 relay 的 enableCallData
 *              **不通用**，按 ENABLE 提交会 revert）
 *   factory  = 仅在 `deploy` 时携带（relay 不代部署）
 *
 * 返回的 `userOpHash` 即 owner 裸签（eth_sign / account.sign）的 32 字节 digest。
 */
export async function buildOwnerEnable(p: {
  chain: AaChain
  owner: Address
  account?: Address
  enableCallData?: Hex
  policy?: KeelSessionPolicy
  slot: number
  deploy?: boolean | { salt?: bigint }
  nonce?: bigint
  gas?: Record<string, bigint>
}): Promise<{ account: Address; op: any; userOpHash: Hex }> {
  const sdk = loadKeelSdk()
  return sdk.buildOwnerEnableUserOp({
    ...(p.nonce !== undefined ? {} : { client: sdkPublicClient(p.chain) }),
    chainConfig: keelChainConfigFor(p.chain),
    owner: p.owner,
    ...(p.account ? { account: p.account } : {}),
    ...(p.enableCallData ? { enableCallData: p.enableCallData } : {}),
    ...(p.policy ? { policy: p.policy } : {}),
    slot: p.slot,
    ...(p.deploy !== undefined ? { deploy: p.deploy } : {}),
    ...(p.nonce !== undefined ? { nonce: p.nonce } : {}),
    gas: p.gas ?? {},
  })
}

/**
 * owner 侧撤销 UserOp（**未签名**）：两段 batch 一笔上链 ——
 *   ① uninstallModule(VALIDATOR, '0x')
 *   ② uninstallModule(HOOK, abi.encode(sessionId))
 * 只发 ① 会在 hook 里残留 session（union 准入语义 → 旧策略仍生效）。
 *
 * nonce 走 root 通道；上链后 policy 随 hook.onUninstall 清除，无需 invalidateNonce。
 * 提交时必须把本函数的 `op` + `userOpHash` 原样回传给 relay `/v1/wallet/session/revoke`。
 */
export async function buildOwnerRevoke(p: {
  chain: AaChain
  account: Address
  slot: number
  sessionId: string
  nonce?: bigint
  gas?: Record<string, bigint>
}): Promise<{ account: Address; op: any; userOpHash: Hex }> {
  const sdk = loadKeelSdk()
  return sdk.buildOwnerRevokeUserOp({
    ...(p.nonce !== undefined ? {} : { client: sdkPublicClient(p.chain) }),
    chainConfig: keelChainConfigFor(p.chain),
    account: p.account,
    slot: p.slot,
    sessionId: p.sessionId,
    ...(p.nonce !== undefined ? { nonce: p.nonce } : {}),
    gas: p.gas ?? {},
  })
}

/**
 * owner 侧 enable 的 callData（本地编码；与 relay `/v1/wallet/session` 返回的
 * `enableCallData` 逐字节一致，已对拍）。
 *
 * 需要「安装 + 一次性授信」同笔完成时用它并在 `extra` 里追加调用 —— relay 的
 * enableCallData 只有 installModule 一段，无法拼批量。
 */
const ERC7579_MODULE_ABI = parseAbi([
  'function installModule(uint256 moduleTypeId, address module, bytes initData)',
])

export function keelEnableCallData(p: {
  chain: AaChain
  account: Address
  policy: KeelSessionPolicy
  slot: number
  /** 同账户换 key / 轮换传 KEEL_HOOK_FLAG_FORCE（0xff）；首次安装用缺省 0x00 */
  hookFlag?: Hex
  /** 与安装同笔执行的追加调用（如 `token.approve(SubscriptionManager, cap)`） */
  extra?: Array<{ target: Address; value?: bigint; data: Hex }>
}): Hex {
  const sdk = loadKeelSdk()
  const cfg = keelChainConfigFor(p.chain)
  const install = encodeFunctionData({
    abi: ERC7579_MODULE_ABI,
    functionName: 'installModule',
    args: [
      1n,
      sdk.resolveKeelValidator(cfg, p.slot) as Address,
      sdk.encodeKeelValidatorInstallData({
        enableData: sdk.encodeKeelEnableData(p.policy),
        hook: sdk.resolveKeelHook(cfg, p.slot) as Address,
        hookData: sdk.encodeKeelHookData(p.policy, p.hookFlag),
      }),
    ],
  })
  if (!p.extra?.length) return sdk.encodeExecute(p.account, 0n, install) as Hex
  return sdk.encodeExecuteBatch([
    { target: p.account, value: 0n, data: install },
    ...p.extra.map((e) => ({ target: e.target, value: e.value ?? 0n, data: e.data })),
  ]) as Hex
}

/** UserOp 的数值字段（JSONB 存取后需还原为 bigint；`toHex(string)` 会按 UTF-8 编码）。 */
const USEROP_BIGINT_FIELDS = [
  'nonce',
  'callGasLimit',
  'verificationGasLimit',
  'preVerificationGas',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'paymasterVerificationGasLimit',
  'paymasterPostOpGasLimit',
] as const

/** `{ account, op, userOpHash }` 草稿序列化（bigint → 字符串，JSONB 可存）。 */
export function stringifyOwnerDraft(draft: { account: Address; op: any; userOpHash: Hex }): string {
  return JSON.stringify(draft, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
}

/**
 * 还原 enable 草稿。confirm 必须提交 **enable 时冻结的这份 op** —— userOpHash 绑定
 * nonce 与 gas，重新估算会得到不同摘要（用户签名失配）。
 */
export function parseOwnerDraft(raw: string | any): { account: Address; op: any; userOpHash: Hex } {
  const d = typeof raw === 'string' ? JSON.parse(raw) : raw
  const op = { ...(d.op ?? {}) }
  for (const k of USEROP_BIGINT_FIELDS) {
    if (op[k] !== undefined && op[k] !== null) op[k] = BigInt(op[k])
  }
  return { account: d.account as Address, op, userOpHash: d.userOpHash as Hex }
}

/** Kernel v3.1 首笔部署参数：`factory` + `createAccount(initializeData, salt=0)`。 */
export function kernelFactoryData(
  chain: AaChain,
  owner: Address,
  salt?: bigint,
): { factory: Address; factoryData: Hex } {
  return loadKeelSdk().encodeKernelFactoryData(keelChainConfigFor(chain), owner, salt ?? 0n)
}

/**
 * 反事实地址预测（纯 CREATE2 view）。**不要**用 `EntryPoint.getSenderAddress`：
 * 部分 RPC 拒绝 eth_call 内的 CREATE2 模拟。
 */
export async function predictAccount(
  chain: AaChain,
  owner: Address,
  salt?: bigint,
): Promise<Address> {
  return loadKeelSdk().predictAccountAddress({
    client: sdkPublicClient(chain),
    chainConfig: keelChainConfigFor(chain),
    owner,
    salt: salt ?? 0n,
  })
}
