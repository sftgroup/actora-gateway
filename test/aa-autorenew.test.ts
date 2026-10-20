// Actora Gateway — ERC-4337 auto-renew 核心逻辑单测（t9）
// 覆盖续订 cron 的双归属解析 / 指针前移 / 失败护栏暂停 / resume 恢复。
// 纯 DB 查询逻辑，mock getPool；不触碰链上 / aa-relay（链上路径见
// docs/test-cases-aa-auto-renew.md 的生产实证）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
/** 智能账户三类资金 mock（getAccountFunding 链上读取，测试可控；默认全 0 = 资金不足） */
const fundingMock = vi.hoisted(() => ({ native: 0n, epDeposit: 0n, escrow: 0n }))
/** 轨 A（ERC-20 计价）用例的 SDK 抓取点 + 预测账户地址（hoisted 供 mock 工厂安全引用） */
const aaState = vi.hoisted(() => ({
  benignCall: null as any,
  sessionCall: null as any,
  account: '0x2222222222222222222222222222222222222222',
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

// session key 的加密/解密在单测里按恒等处理（真实实现见 lib/crypto；此处只验证接线）
vi.mock('../src/lib/crypto', () => ({
  encryptApiKey: (v: string) => v,
  decryptApiKey: (v: string) => v,
}))

vi.mock('../src/config', () => ({
  config: {
    nodeEnv: 'test',
    aaAutoRenewEnabled: true,
    aaRelayUrl: 'http://relay.test:9131',
    aaRelayApiKey: 'test-key',
    aaRelayChain: 'bsc',
    x402Chain: 'bsc',
    aaRelayEscrowBsc: '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e',
    aaAutoRenewIntervalSec: 3600,
    aaAutoRenewWindowSec: 86400,
    aaAutoRenewSessionDays: 730,
    aaAutoRenewMaxCount: 366,
    aaRenewMaxFailCount: 3,
    aaAlertWebhookUrl: '',
    aaAlertAheadSec: 259200,
    aaAlertMinIntervalSec: 86400,
    aaEscrowReconcileIntervalSec: 3600,
    aaEscrowSyncBlockSpan: 5000,
    aaEscrowReconcileMinRatio: 0.5,
    aaEscrowReconcileMaxRatio: 3,
    aaEscrowAddress: '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e',
    aaRelayServiceFeeWei: '2460000000000000',
    aaMaxFeePerGasGweiBsc: '',
    aaMaxFeePerGasGweiEthereum: '',
    aaMaxFeePerGasGweiBase: '',
    aaRelay402Retries: 2,
    aaRelay402BackoffSec: 30,
    // 广播通道：默认 legacy（既有用例按私有 /v1/wallet/session/userops 断言），
    // standard 用例在用例内切换。
    aaBundlerMode: 'legacy' as 'standard' | 'legacy',
    aaBundlerUrl: 'https://keel.test',
    aaBundlerApiKey: 'sk_wallet_test',
    aaDeployerPrivateKey: '',
    // BSC / ETHEREUM 已配 AA 栈（BASE 刻意留空 —— 供「未部署链 → 422」用例）
    aaStackBsc: {
      entryPoint: '0x0000000071727de22e5e9d8baf0edac6f37da032',
      kernelFactory: '0xaac5d4240af87249b3f71bc8e4a2cae074a3e419',
      kernelImplementation: '0xbac849bb641841b44e965fb01a4bf5f074f84b4d',
      ecdsaValidator: '0x845adb2c711129d4f3966735ed98a9f09fc4ce57',
      sessionModule: '0x848e31ad136e0dc6d3eecca8ff6367610c52f725',
    },
    aaStackEthereum: {
      entryPoint: '0x0000000071727de22e5e9d8baf0edac6f37da032',
      kernelFactory: '0xaac5d4240af87249b3f71bc8e4a2cae074a3e419',
      kernelImplementation: '0xbac849bb641841b44e965fb01a4bf5f074f84b4d',
      ecdsaValidator: '0x845adb2c711129d4f3966735ed98a9f09fc4ce57',
      sessionModule: '0x27917c9e6c24477a98706cb70fa608e8e7ad10ae',
    },
    aaStackBase: { entryPoint: '', kernelFactory: '', kernelImplementation: '', ecdsaValidator: '', sessionModule: '' },
    chainIdBsc: 56,
    rpcUrlBsc: 'https://rpc-bsc.test',
    chainIdEthereum: 1,
    rpcUrlEthereum: 'https://rpc-eth.test',
    chainIdBase: 8453,
    rpcUrlBase: 'https://rpc-base.test',
    subscriptionManagerBsc: '0x1234567890123456789012345678901234567890',
    masterEncryptionKey: 'test-encryption-key-0000000000000000',
  },
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

// L12 撤销 draft 构建会走真实 RPC（getNonce / fee 估算），测试环境 stub 掉
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: vi.fn(async (params: any) => {
        // escrow.balanceOf(account) vs entryPoint.balanceOf(account)
        if (params?.address === '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e') return fundingMock.escrow
        return fundingMock.epDeposit
      }),
      getStorageAt: vi.fn(async () => '0x' + '00'.repeat(32)),
      getBalance: vi.fn(async () => fundingMock.native),
      getGasPrice: vi.fn(async () => 1n),
      waitForTransactionReceipt: vi.fn(async () => ({ status: 'success' })),
    }),
  }
})

// @0xinfrax/aa-sdk@0.1.2 buildDisableSessionUserOp：三段批量撤销 draft
// （execute(BATCH, [disableSession@module, uninstallModule, invalidateNonce(cur+1)])）
vi.mock('@0xinfrax/aa-sdk', () => ({
  KernelV3SessionDataBuilder: { disableData: vi.fn(() => '0xbbbb') },
  MODULE_TYPE_VALIDATOR: 1n,
  getUserOpHash: vi.fn(() => '0x' + 'ab'.repeat(32)),
  estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })),
  // ── 轨 A / enable / 续订路径（抓取入参供断言；不实现真实编码） ──
  PrivateKeySigner: class {
    constructor(public readonly key: string) {}
  },
  encodeKernelFactoryData: vi.fn(() => ({
    factory: '0x' + 'fa'.repeat(20),
    factoryData: '0x' + 'fd'.repeat(32),
  })),
  predictWithFactoryGetAddress: vi.fn(async () => aaState.account),
  isAccountDeployed: vi.fn(async () => true),
  validateSessionCall: vi.fn(() => ({ ok: true })),
  buildEnableSessionUserOp: vi.fn(async ({ benignCall }) => {
    aaState.benignCall = benignCall
    return { digest: '0x' + 'ee'.repeat(32) }
  }),
  buildSessionUserOp: vi.fn(async ({ call }) => {
    aaState.sessionCall = call
    return { sender: '0x' + '00'.repeat(20), nonce: 0n, callData: '0x', signature: '0x' }
  }),
  // 标准 Bundler RPC：UserOp → JSON-RPC 字段（bigint 转 hex 由真实 SDK 负责，这里给可序列化形状）
  userOpToRpc: vi.fn((op: any) => ({
    sender: op?.sender,
    nonce: '0x0',
    callData: op?.callData ?? '0x',
    callGasLimit: '0x0',
    verificationGasLimit: '0x0',
    preVerificationGas: '0x0',
    maxFeePerGas: '0x0',
    maxPriorityFeePerGas: '0x0',
    signature: op?.signature ?? '0x',
  })),
  buildDisableSessionUserOp: vi.fn(async ({ account, sessionId, gas }) => ({
    op: {
      sender: account,
      nonce: 0n,
      callData:
        '0xe9ae5c53' + // execute(bytes32,bytes)
        '01' + '00'.repeat(62) + // BATCH execMode（MSB 布局）
        'f42c859d' + '00'.repeat(62) + // ① disableSession(sessionId)@module
        'a71763a8' + '00'.repeat(62) + // ② uninstallModule(VALIDATOR, module, …)
        '1f1b92e3' + '00'.repeat(63) + '01', // ③ invalidateNonce(currentNonce(0)+1=1)
      callGasLimit: gas?.callGasLimit ?? 0n,
      verificationGasLimit: gas?.verificationGasLimit ?? 0n,
      preVerificationGas: gas?.preVerificationGas ?? 0n,
      maxFeePerGas: gas?.maxFeePerGas ?? 0n,
      maxPriorityFeePerGas: gas?.maxPriorityFeePerGas ?? 0n,
      signature: '0x',
    },
    userOpHash: '0x' + 'ab'.repeat(32),
    currentNonce: 0,
    sessionIdBytes: '0x' + 'dd'.repeat(32),
  })),
}))

import { decodeFunctionData, parseAbi } from 'viem'
import { resolveCurrentSubscription, resumeAutoRenew, runAutoRenewScan, watchFunding } from '../src/services/aa-renewal'
import { resolveExistingSessionId } from '../src/services/aa-account'
import {
  createAutoRenew,
  disableAutoRenew,
  enableCallFor,
  erc20ApproveCap,
  isTokenPlan,
  revokeAutoRenew,
  resolveAutoRenewChain,
} from '../src/services/aa-session'
import {
  AA_KERNEL_VERSION,
  AA_SESSION_SIG_MODE,
  BundlerRpcError,
  ERC20_APPROVE_SELECTOR,
  SUBSCRIBE_SELECTOR,
  applyFeeCap,
  getAaChainConfig,
  maxFeePerGasCapWei,
  relayServiceFeeWeiFor,
  submitUserOp,
} from '../src/lib/aa-relay'
import { config } from '../src/config'

const EOA = '0x1111111111111111111111111111111111111111'
const ACCOUNT = '0x2222222222222222222222222222222222222222'

const subRow = (id: number, status: number, over: Record<string, unknown> = {}) => ({
  subscription_id: id,
  status,
  started_at: 1700000000,
  expires_at: 1730000000,
  amount_wei: '1000000000000000',
  ...over,
})

/** 按 SQL 分支路由的 pool.query 模拟（未命中分支 → 空 rows）。
 *  注意：vitest 在测试后 cleanup 阶段会 flush 未消费的 mock 调用（参数 undefined），
 *  必须容忍非字符串入参并返回空 rows，避免未捕获异常导致测试误判失败。 */
function mockQueries(
  branches: {
    pointer?: any[]
    newer?: any[]
    fallback?: any[]
    enabled?: any[]
    /** subscription_plans 行（轨 A 用例：带 pay_token 定价资产） */
    plan?: any[]
    /** fiat_subscriptions 指针查询（x402 轨道的订阅锚点） */
    fiatPointer?: any[]
    /** 方案 A：同 (subscriber, chain) 已启用计划（session 策略聚合输入） */
    renewPlans?: any[]
    /** 方案 A：disable 时同 session 其他活跃计划探测 */
    sharedActive?: any[]
  } = {},
) {
  queryMock.mockImplementation((sql: unknown) => {
    if (typeof sql !== 'string') return Promise.resolve({ rows: [] })
    if (sql.includes('FROM chain_subscriptions WHERE subscription_id = $1')) return Promise.resolve({ rows: branches.pointer ?? [] })
    if (sql.includes('subscription_id > $5')) return Promise.resolve({ rows: branches.newer ?? [] })
    if (sql.includes('status IN (1,2)')) return Promise.resolve({ rows: branches.fallback ?? [] })
    if (sql.includes('FROM aa_auto_renew WHERE renew_status')) return Promise.resolve({ rows: branches.enabled ?? [] })
    if (sql.includes('FROM aa_auto_renew ar')) return Promise.resolve({ rows: branches.renewPlans ?? [] })
    if (sql.includes('SELECT 1 FROM aa_auto_renew')) return Promise.resolve({ rows: branches.sharedActive ?? [] })
    if (sql.includes('FROM fiat_subscriptions')) {
      // 更新订阅探测（fs.id > $4）→ 空；指针/按 id 查询 → fiatPointer；回退分支 → 空
      if (sql.includes('fs.id > $4')) return Promise.resolve({ rows: [] })
      if (sql.includes('id = $1')) return Promise.resolve({ rows: branches.fiatPointer ?? [] })
      return Promise.resolve({ rows: [] })
    }
    if (sql.includes('FROM subscription_plans')) return Promise.resolve({ rows: branches.plan ?? [] })
    return Promise.resolve({ rows: [] })
  })
}

/** 捕获所有 chain_subscriptions 查询（SQL + 参数），供跨链限定断言按序取用 */
function chainSubsQueries(): Array<{ sql: string; params: unknown[] }> {
  return queryMock.mock.calls
    .filter((c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('FROM chain_subscriptions'))
    .map((c: unknown[]) => ({ sql: c[0] as string, params: (c[1] ?? []) as unknown[] }))
}

describe('resolveCurrentSubscription — 双归属解析 + 指针前移', () => {
  beforeEach(() => queryMock.mockReset())

  it('指针优先：指针指向的订阅仍 active 且无更新订阅 → 直接返回指针订阅', async () => {
    mockQueries({ pointer: [subRow(10, 1)] })
    const r = await resolveCurrentSubscription(EOA, 1, ACCOUNT, 10)
    expect(r?.subscription.subscription_id).toBe(10)
    expect(r?.pointerMoved).toBeUndefined()
  })

  it('指针优先 + 续订后已有更新订阅（归属智能账户）→ 前移指针返回新订阅', async () => {
    mockQueries({ pointer: [subRow(10, 1)], newer: [subRow(11, 1)] })
    const r = await resolveCurrentSubscription(EOA, 1, ACCOUNT, 10)
    expect(r?.subscription.subscription_id).toBe(11)
    expect(r?.pointerMoved).toBe(11)
  })

  it('指针失效（已过期）→ 回退命中智能账户名下的新订阅并前移', async () => {
    // 续订后旧指针订阅已过期（status=2），新订阅归属智能账户（LOWER(subscriber)=account_address）
    mockQueries({ pointer: [subRow(10, 2)], fallback: [subRow(11, 1)] })
    const r = await resolveCurrentSubscription(EOA, 1, ACCOUNT, 10)
    expect(r?.subscription.subscription_id).toBe(11)
    expect(r?.pointerMoved).toBe(11)
  })

  it('指针失效 → 回退命中 EOA 名下最新订阅（未启用过续订的路径）', async () => {
    mockQueries({ pointer: [subRow(10, 2)], fallback: [subRow(9, 1)] })
    const r = await resolveCurrentSubscription(EOA, 1, ACCOUNT, 10)
    expect(r?.subscription.subscription_id).toBe(9)
    expect(r?.pointerMoved).toBe(9)
  })

  it('无任何订阅 → null（触发 fatal 暂停）', async () => {
    mockQueries()
    const r = await resolveCurrentSubscription(EOA, 1, ACCOUNT, null)
    expect(r).toBeNull()
  })

  it('跨链同 id 不误判：查询按 chain 限定（指针分支 chain = $2）', async () => {
    mockQueries({ pointer: [subRow(10, 1)] })
    await resolveCurrentSubscription(EOA, 1, ACCOUNT, 10, 'chain', 'bsc')
    const pointerQuery = chainSubsQueries()[0]
    expect(pointerQuery?.sql).toContain('chain = $2')
    expect(pointerQuery?.params).toEqual([10, 'bsc'])
  })

  it('跨链同 id 不误判：回退分支同样按 chain 限定（chain = $4）', async () => {
    mockQueries({ pointer: [], fallback: [subRow(9, 1)] })
    const r = await resolveCurrentSubscription(EOA, 1, ACCOUNT, 10, 'chain', 'base')
    expect(r?.subscription.subscription_id).toBe(9)
    const fallbackQuery = chainSubsQueries()[chainSubsQueries().length - 1]
    expect(fallbackQuery?.sql).toContain('chain = $4')
    expect(fallbackQuery?.params).toEqual([EOA, ACCOUNT, 1, 'base'])
  })

  it('默认链为 bsc（既有调用方未传 chain 时的生产默认）', async () => {
    mockQueries({ pointer: [subRow(10, 1)] })
    await resolveCurrentSubscription(EOA, 1, ACCOUNT, 10)
    expect(chainSubsQueries()[0]?.params).toEqual([10, 'bsc'])
  })
})

describe('resolveAutoRenewChain — 链能力门禁', () => {
  it('未传 chain → bsc（生产默认链）', () => {
    expect(resolveAutoRenewChain()).toBe('bsc')
    expect(resolveAutoRenewChain(undefined)).toBe('bsc')
  })

  it('未知链 → 400（不做静默回退）', () => {
    const err = (() => {
      try {
        resolveAutoRenewChain('solana')
      } catch (e) {
        return e as Error & { status?: number }
      }
      throw new Error('should have thrown')
    })()
    expect(err.status).toBe(400)
  })

  it('未部署 AA 栈的链（base）→ 422，绝不回退默认链', () => {
    const err = (() => {
      try {
        resolveAutoRenewChain('base')
      } catch (e) {
        return e as Error & { status?: number }
      }
      throw new Error('should have thrown')
    })()
    expect(err.status).toBe(422)
    expect(err.message).toContain('base')
  })

  it('已部署 AA 栈的链（bsc）→ 通过', () => {
    expect(resolveAutoRenewChain('bsc')).toBe('bsc')
  })
})

describe('relayServiceFeeWeiFor — 逐链服务费预检阈值', () => {
  /** 全局缺省 = 服务费预检兜底值 */
  const GLOBAL = 2460000000000000n

  it('未配置按链阈值 → 三链均回退全局值', () => {
    expect(relayServiceFeeWeiFor('bsc')).toBe(GLOBAL)
    expect(relayServiceFeeWeiFor('ethereum')).toBe(GLOBAL)
    expect(relayServiceFeeWeiFor('base')).toBe(GLOBAL)
  })

  it('配置按链阈值 → 只影响该链（ETH 主网 gas 高，不能沿用低 gas 链数值）', () => {
    config.aaRelayServiceFeeEthereumWei = '20000000000000000'
    try {
      expect(relayServiceFeeWeiFor('ethereum')).toBe(20000000000000000n)
      expect(relayServiceFeeWeiFor('bsc')).toBe(GLOBAL)
      expect(relayServiceFeeWeiFor('base')).toBe(GLOBAL)
    } finally {
      config.aaRelayServiceFeeEthereumWei = ''
    }
  })
})

describe('AA_KERNEL_VERSION — 按链 Kernel v3 实现版本', () => {
  it('BSC / ETH / BASE 走缺省 0.3.1（initialize 5 参数）', () => {
    expect(AA_KERNEL_VERSION.bsc).toBe('0.3.1')
    expect(AA_KERNEL_VERSION.ethereum).toBe('0.3.1')
    expect(AA_KERNEL_VERSION.base).toBe('0.3.1')
  })
})

describe('AA_SESSION_SIG_MODE — 按链 session 签名契约（配错 → 恒 AA24）', () => {
  it('BSC / ETH / BASE 自研模块只存 permissionsHash → payload', () => {
    expect(AA_SESSION_SIG_MODE.bsc).toBe('payload')
    expect(AA_SESSION_SIG_MODE.ethereum).toBe('payload')
    expect(AA_SESSION_SIG_MODE.base).toBe('payload')
  })
})

describe('getAaChainConfig — 按链 chainConfig 装配', () => {
  it('BSC / ETH：0.3.1 + payload（网关自建 chainConfig，必须显式带 sessionSigMode）', () => {
    for (const chain of ['bsc', 'ethereum'] as const) {
      const cfg = getAaChainConfig(chain)
      expect(cfg.kernelVersion).toBe('0.3.1')
      expect(cfg.sessionSigMode).toBe('payload')
      expect(cfg.chainId).toBe(chain === 'bsc' ? 56 : 1)
    }
  })

  it('未配 AA 栈的链（base）→ 抛错（不静默回退默认链）', () => {
    expect(() => getAaChainConfig('base')).toThrow(/base/)
  })
})

describe('maxFeePerGasCapWei — 逐链 gas 上限读取', () => {
  afterEach(() => {
    config.aaMaxFeePerGasGweiBsc = ''
    config.aaMaxFeePerGasGweiEthereum = ''
    config.aaMaxFeePerGasGweiBase = ''
  })

  it('未配置 → null（不设上限）', () => {
    expect(maxFeePerGasCapWei('bsc')).toBeNull()
    expect(maxFeePerGasCapWei('ethereum')).toBeNull()
    expect(maxFeePerGasCapWei('base')).toBeNull()
  })

  it('配置合法 gwei → 转 wei；只影响该链', () => {
    config.aaMaxFeePerGasGweiEthereum = '12'
    expect(maxFeePerGasCapWei('ethereum')).toBe(12_000_000_000n)
    expect(maxFeePerGasCapWei('bsc')).toBeNull()
  })

  it('非法值（0 / 负数 / 非数字）→ null，绝不把 0 当上限', () => {
    config.aaMaxFeePerGasGweiBsc = '0'
    config.aaMaxFeePerGasGweiEthereum = '-1'
    config.aaMaxFeePerGasGweiBase = 'abc'
    expect(maxFeePerGasCapWei('bsc')).toBeNull()
    expect(maxFeePerGasCapWei('ethereum')).toBeNull()
    expect(maxFeePerGasCapWei('base')).toBeNull()
  })
})

describe('applyFeeCap — 只降不升', () => {
  afterEach(() => {
    config.aaMaxFeePerGasGweiEthereum = ''
  })

  it('未配置上限 → 原样返回（含 tip）', () => {
    const fees = { maxFeePerGas: 100n, maxPriorityFeePerGas: 50n }
    expect(applyFeeCap('ethereum', fees)).toEqual(fees)
  })

  it('估算高于上限 → maxFee 与 tip 同时压到上限（tip 高于 cap 会被 bundler 拒收）', () => {
    config.aaMaxFeePerGasGweiEthereum = '10'
    const capped = applyFeeCap('ethereum', { maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 12_000_000_000n })
    expect(capped).toEqual({ maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 10_000_000_000n })
  })

  it('估算低于上限 → 保持不变（不抬高）', () => {
    config.aaMaxFeePerGasGweiEthereum = '10'
    const fees = { maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }
    expect(applyFeeCap('ethereum', fees)).toEqual(fees)
  })
})

describe('submitUserOp — 402 预扣失败退避重试', () => {
  afterEach(() => vi.unstubAllGlobals())

  const okBody = { code: 0, data: { userOpHash: '0x' + 'ab'.repeat(32), status: 'confirmed', receipt: { success: true } } }
  const resp402 = { ok: false, status: 402, json: async () => ({ code: 402, message: 'escrow perTx limit exceeded' }) }
  const resp500 = { ok: false, status: 500, json: async () => ({ code: 500, message: 'bundler error' }) }

  it('首次 402 → 退避后成功（402 = 预扣失败且未广播，重试安全）', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(resp402)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => okBody })
    vi.stubGlobal('fetch', fetchMock)
    const r = await submitUserOp({ sender: ACCOUNT }, { chain: 'ethereum', backoffSec: 0 })
    expect(r.status).toBe('confirmed')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('重试耗尽仍 402 → 抛出（不静默成功，交下一轮扫描再试）', async () => {
    const fetchMock = vi.fn(async () => resp402)
    vi.stubGlobal('fetch', fetchMock)
    const err = await submitUserOp({ sender: ACCOUNT }, { chain: 'ethereum', retries: 2, backoffSec: 0 })
      .catch((e: Error & { status?: number }) => e)
    expect((err as any).status).toBe(402)
    expect(fetchMock).toHaveBeenCalledTimes(3) // 1 次 + 2 次重试
  })

  it('非 402（500）→ 不重试直接抛（重试无意义）', async () => {
    const fetchMock = vi.fn(async () => resp500)
    vi.stubGlobal('fetch', fetchMock)
    const err = await submitUserOp({ sender: ACCOUNT }, { chain: 'ethereum', backoffSec: 0 })
      .catch((e: Error & { status?: number }) => e)
    expect((err as any).status).toBe(500)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('submitUserOp — 标准 Bundler RPC（AA_BUNDLER_MODE=standard）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    config.aaBundlerMode = 'legacy'
  })

  const HASH = '0x' + 'ab'.repeat(32)
  const rpcOk = (result: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({ jsonrpc: '2.0', id: 1, result }),
  })

  it('eth_sendUserOperation 立即返回 hash → 轮询收据 confirmed（Bearer sk_wallet_*）', async () => {
    config.aaBundlerMode = 'standard'
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(rpcOk(HASH))
      .mockResolvedValueOnce(rpcOk({ userOpHash: HASH, success: true, receipt: { status: '0x1' } }))
    vi.stubGlobal('fetch', fetchMock)
    const r = await submitUserOp(
      { sender: ACCOUNT, callData: '0xdead', signature: '0xbeef' },
      { chain: 'bsc', pollIntervalMs: 0 },
    )
    expect(r).toMatchObject({ userOpHash: HASH, status: 'confirmed' })
    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }]
    expect(String(url)).toBe('https://keel.test/v1/bundler/bsc')
    expect(init.headers.authorization).toBe('Bearer sk_wallet_test')
    const body = JSON.parse(init.body)
    expect(body).toMatchObject({ jsonrpc: '2.0', method: 'eth_sendUserOperation' })
    // EntryPoint v0.7（按链配置，不信任客户端任意值）
    expect(body.params[1]).toBe('0x0000000071727de22e5e9d8baf0edac6f37da032')
    expect(String(fetchMock.mock.calls[1][0])).toBe('https://keel.test/v1/bundler/bsc')
  })

  it('余额不足（HTTP 200 + error.data.httpStatus=402）→ BundlerRpcError 且**不重试**', async () => {
    config.aaBundlerMode = 'standard'
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: -32500,
          message: 'insufficient balance',
          data: { code: 'INSUFFICIENT_BALANCE', httpStatus: 402 },
        },
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const err = await submitUserOp(
      { sender: ACCOUNT, callData: '0x', signature: '0x' },
      { chain: 'bsc', pollIntervalMs: 0 },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BundlerRpcError)
    expect((err as BundlerRpcError).isInsufficientFunds).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1) // 与 legacy 的 402 退避重试语义相反
  })
})

describe('resumeAutoRenew — 暂停恢复', () => {
  beforeEach(() => queryMock.mockReset())

  it('paused / awaiting_gas 行 → 恢复为 enabled 并重置失败计数', async () => {
    queryMock.mockImplementation(async (sql: unknown) => ({
      rows: typeof sql === 'string' && sql.includes('RETURNING plan_id') ? [{ plan_id: 1 }] : [],
    }))
    await expect(resumeAutoRenew({ subscriber: EOA, agentId: 1, planId: 1 })).resolves.toBeUndefined()
    const updateSql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string).find(s => typeof s === 'string' && s.includes('RETURNING plan_id'))
    expect(updateSql).toContain(`renew_status = 'enabled'`)
    expect(updateSql).toContain('renew_fail_count = 0')
    expect(updateSql).toContain(`AND renew_status IN ('paused', 'awaiting_gas')`)
  })

  it('非 paused / awaiting_gas 行 → 404 错误（无静默成功）', async () => {
    queryMock.mockImplementation(async () => ({ rows: [] }))
    const err = await resumeAutoRenew({ subscriber: EOA, agentId: 1, planId: 1 }).catch((e: Error & { status?: number }) => e)
    expect(err.status).toBe(404)
  })
})

describe('runAutoRenewScan — 失败护栏', () => {
  beforeEach(() => queryMock.mockReset())

  it('enabled 行无订阅 → fatal 直接暂停（paused_reason 落库）+ 告警，scan 计数不记 failed', async () => {
    mockQueries({
      enabled: [
        {
          subscriber: EOA,
          agent_id: 1,
          plan_id: 1,
          account_address: ACCOUNT,
          session_id: '0xdeadbeef',
          session_key_enc: 'enc',
          policy_json: '{}',
          current_subscription_id: 10,
          last_renew_at: null,
        },
      ],
    })
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 0, alerts: 0 })
    // 应发出 paused 流转（fatal → pauseAutoRenew），reason 作为参数落库
    const pausedCall = queryMock.mock.calls.find((c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes(`renew_status = 'paused'`))
    expect(pausedCall).toBeDefined()
    expect((pausedCall as unknown[])[1]).toContain('no active subscription to renew')
  })

  it('无 enabled 行 → 空扫描不执行任何 DB 更新', async () => {
    mockQueries()
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 0, renewed: 0, failed: 0, alerts: 0 })
    expect(queryMock.mock.calls.filter(c => typeof c[0] === 'string').length).toBe(1) // 仅 SELECT
  })

  it('登记行所在链未部署 AA 栈（base）→ fatal 暂停 + failed 计数，不发起任何链上调用', async () => {
    mockQueries({
      enabled: [
        {
          subscriber: EOA,
          agent_id: 1,
          plan_id: 1,
          chain: 'base',
          account_address: ACCOUNT,
          session_id: '0xdeadbeef',
          session_key_enc: 'enc',
          policy_json: '{}',
          current_subscription_id: 10,
          last_renew_at: null,
        },
      ],
    })
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 1, alerts: 0 })
    // 暂停语句按 (subscriber, agent_id, plan_id, chain) 精确定位该行，不误停别的链
    const pausedCall = queryMock.mock.calls.find(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes(`renew_status = 'paused'`),
    )
    expect(pausedCall).toBeDefined()
    const params = (pausedCall as unknown[])[1] as unknown[]
    expect(params).toContain('base')
    expect(params[4]).toBe('base')
  })
})

describe('watchFunding — e4 余额不足提前告警', () => {
  beforeEach(() => {
    queryMock.mockReset()
    fundingMock.native = 0n
    fundingMock.epDeposit = 0n
    fundingMock.escrow = 0n
  })

  const regRow = (over: Record<string, unknown> = {}) => ({
    subscriber: EOA,
    agent_id: 1,
    plan_id: 1,
    account_address: ACCOUNT,
    current_subscription_id: 10,
    ...over,
  })

  it('未进入提前告警窗口（距到期 > aheadSec）→ 不巡检返回 null', async () => {
    // expires_at = now + 10 天 > aheadSec（3 天）→ 未进入窗口
    mockQueries({ pointer: [subRow(10, 1, { expires_at: Math.floor(Date.now() / 1000) + 10 * 86400 })] })
    const r = await watchFunding(regRow(), Math.floor(Date.now() / 1000), 'bsc')
    expect(r).toBeNull()
    expect(queryMock.mock.calls.filter(c => typeof c[0] === 'string' && (c[0] as string).includes('last_funding_alert_at')).length).toBe(0)
  })

  it('已进入续订窗口（到期前 windowSec 内）→ 跳过巡检交给 renewOne', async () => {
    // expires_at = now + 6 小时 < windowSec（1 天）→ 已进入续订窗口
    mockQueries({ pointer: [subRow(10, 1, { expires_at: Math.floor(Date.now() / 1000) + 6 * 3600 })] })
    const r = await watchFunding(regRow(), Math.floor(Date.now() / 1000), 'bsc')
    expect(r).toBeNull()
  })

  it('进入提前窗口且资金充足 → 不告警（shortages 空）', async () => {
    mockQueries({ pointer: [subRow(10, 1, { expires_at: Math.floor(Date.now() / 1000) + 2 * 86400 })] })
    fundingMock.native = BigInt('20000000000000000') // 0.02 BNB > 订阅费 0.001
    fundingMock.epDeposit = BigInt('20000000000000000')
    fundingMock.escrow = BigInt('10000000000000000') // 0.01 BNB > 2×服务费(0.00492)
    const r = await watchFunding(regRow(), Math.floor(Date.now() / 1000), 'bsc')
    expect(r).toEqual({ alerted: false, shortages: [] })
  })

  it('进入提前窗口资金不足 → 告警（未配置 webhook 走 log.error）并记录 last_funding_alert_at', async () => {
    mockQueries({ pointer: [subRow(10, 1, { expires_at: Math.floor(Date.now() / 1000) + 2 * 86400 })] })
    // funding 全 0：escrow / native 均不足
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 })) as any
    vi.stubGlobal('fetch', fetchSpy)
    const r = await watchFunding(regRow(), Math.floor(Date.now() / 1000), 'bsc')
    expect(r?.alerted).toBe(true)
    expect(r?.shortages.length).toBeGreaterThan(0)
    // 未配置 AA_ALERT_WEBHOOK_URL → sendAlert 仅 log.error，不走 fetch
    expect(fetchSpy).not.toHaveBeenCalled()
    // last_funding_alert_at 落库
    const updateCall = queryMock.mock.calls.find((c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('last_funding_alert_at = NOW()'))
    expect(updateCall).toBeDefined()
    vi.unstubAllGlobals()
  })

  it('告警节流：距上次告警 < minInterval → 跳过不重复告警', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (typeof sql !== 'string') return { rows: [] }
      if (sql.includes('FROM chain_subscriptions WHERE subscription_id = $1')) {
        return { rows: [subRow(10, 1, { expires_at: Math.floor(Date.now() / 1000) + 2 * 86400 })] }
      }
      if (sql.includes('last_funding_alert_at FROM')) return { rows: [{ last_funding_alert_at: new Date() }] } // 刚刚告警过
      return { rows: [] }
    })
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 })) as any
    vi.stubGlobal('fetch', fetchSpy)
    const r = await watchFunding(regRow(), Math.floor(Date.now() / 1000), 'bsc')
    expect(r?.alerted).toBe(false) // 已节流，不发送
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})

describe('resolveExistingSessionId — L12 残留 session 解析', () => {
  beforeEach(() => queryMock.mockReset())

  it('历史登记行命中 → 直接返回该 session_id（不触发 relay）', async () => {
    queryMock.mockImplementation(async (sql: unknown) => ({
      rows: typeof sql === 'string' && sql.includes('session_id IS NOT NULL') ? [{ session_id: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }] : [],
    }))
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const sid = await resolveExistingSessionId(EOA, 1, 1, ACCOUNT)
    expect(sid).toBe('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('登记行缺失 → relay session store 兜底，取最后一条（最近一次 enable）', async () => {
    queryMock.mockImplementation(async () => ({ rows: [] }))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: [{ sessionId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, { sessionId: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }] }),
    })) as any)
    const sid = await resolveExistingSessionId(EOA, 1, 1, ACCOUNT)
    expect(sid).toBe('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    expect(fetch).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('登记行与 relay 均无 → null（enable 时抛 409 阻止继续）', async () => {
    queryMock.mockImplementation(async () => ({ rows: [] }))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: [] }) })) as any)
    const sid = await resolveExistingSessionId(EOA, 1, 1, ACCOUNT)
    expect(sid).toBeNull()
    vi.unstubAllGlobals()
  })
})

describe('revokeAutoRenew — 链上撤销守卫', () => {
  beforeEach(() => queryMock.mockReset())

  it('无登记行 → 404（无 session 可撤销）', async () => {
    queryMock.mockImplementation(async () => ({ rows: [] }))
    const err = await revokeAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      disableUserOpHash: '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      ownerSignature: '0x' + '11'.repeat(65),
    }).catch((e: Error & { status?: number }) => e)
    expect(err.status).toBe(404)
  })

  it('登记行缺失但调用方回传 accountAddress/sessionId（L12 残留兜底）→ 完整走通撤销上链', async () => {
    queryMock.mockImplementation(async () => ({ rows: [] }))
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { userOpHash: '0x' + 'ab'.repeat(32), receipt: { success: true, txHash: '0x' + 'cd'.repeat(32) } } }),
    })) as any
    vi.stubGlobal('fetch', fetchSpy)
    const r = await revokeAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      // 与 mock getUserOpHash 返回一致 → 通过哈希一致性校验，进入 relay 广播
      disableUserOpHash: '0x' + 'ab'.repeat(32),
      ownerSignature: '0x' + '11'.repeat(65),
      accountAddress: ACCOUNT,
      sessionId: '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
    })
    expect(r.revoked).toBe(true)
    expect(fetchSpy).toHaveBeenCalled()
    // SDK buildDisableSessionUserOp 以 account/sessionId/gas 构建三段批量撤销 draft
    const aaSdk = await import('@0xinfrax/aa-sdk')
    expect(aaSdk.buildDisableSessionUserOp).toHaveBeenCalledWith(
      expect.objectContaining({ account: ACCOUNT, sessionId: expect.any(String), gas: expect.any(Object) }),
    )
    // 对齐 infraX 会话接口：撤销走 POST /v1/wallet/session/revoke（submitSignedOp 统一流程）
    const [url, init] = fetchSpy.mock.calls[0] as [string, { body: string }]
    expect(String(url)).toContain('/v1/wallet/session/revoke')
    const body = JSON.parse(init.body)
    expect(body.account).toBe(ACCOUNT)
    expect(body.owner).toBe(EOA) // 撤销以用户 EOA（session owner）签名提交
    expect(body.sessionId).toBe('0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')
    expect(body.userOpHash).toBe('0x' + 'ab'.repeat(32))
    expect(body.signature).toBe('0x' + '11'.repeat(65))
    expect(body.wait).toBe(true)
    // 广播的 op.callData = execute(BATCH, abi.encode([disableSession, uninstallModule, invalidateNonce(cur+1)]))
    expect(body.op.callData.startsWith('0xe9ae5c53')).toBe(true) // execute(bytes32,bytes)
    expect(body.op.callData).toContain('0100000000000000000000000000000000000000000000000000000000000000') // BATCH execMode
    expect(body.op.callData).toContain('f42c859d') // disableSession(sessionId)@module —— 三段批量新增（旧 session key 删除）
    expect(body.op.callData).toContain('a71763a8') // uninstallModule selector
    expect(body.op.callData).toContain('1f1b92e3') // invalidateNonce selector
    expect(body.op.callData).toContain('0000000000000000000000000000000000000000000000000000000000000001') // currentNonce(0)+1
    vi.unstubAllGlobals()
  })
})

// ===========================================================================
// 轨 A — ERC-20 计价订阅（USDC/USDT）：一次性授信 approve + 合约 pull 续订
// ===========================================================================
// 三条链路事实（见 aa-session 头注）：合约是 pull（先授信才能 subscribe）、session key
// 不能调 transferFrom（只能 approve）、SDK 只支持单笔 call（无法同笔 approve+subscribe）
// ⇒ 形态只能是「enable 时一次性 approve(price × N)，续订期单笔 subscribe 且 value = 0」。
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const ZERO_ADDR = '0x0000000000000000000000000000000000000000'
/** config.subscriptionManagerBsc */
const SM = '0x1234567890123456789012345678901234567890'
const APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)'])
const SUBSCRIBE_ABI_T = parseAbi(['function subscribe(uint256 planId) payable'])

describe('轨 A — isTokenPlan / erc20ApproveCap', () => {
  afterEach(() => {
    config.aaAutoRenewMaxCount = 366
  })

  it('零地址 / 空值 = 原生币计划（pay_token = 0x0）', () => {
    expect(isTokenPlan(ZERO_ADDR)).toBe(false)
    expect(isTokenPlan(null)).toBe(false)
    expect(isTokenPlan(undefined)).toBe(false)
    expect(isTokenPlan('')).toBe(false)
  })

  it('非零地址 = ERC-20 计划（大小写无关）', () => {
    expect(isTokenPlan(USDC)).toBe(true)
    expect(isTokenPlan(USDC.toLowerCase())).toBe(true)
  })

  it('授信额度 = 单价 × 会话最大续订次数（对齐 countLimit，避免额度先耗尽）', () => {
    expect(erc20ApproveCap(1_000_000n)).toBe(366_000_000n)
  })

  it('maxCount 非正时按 1 兜底（绝不授信 0 额度）', () => {
    config.aaAutoRenewMaxCount = 0
    expect(erc20ApproveCap(7n)).toBe(7n)
  })
})

describe('轨 A — enableCallFor：ENABLE-mode 那笔唯一调用', () => {
  it('原生币计划 → SubscriptionManager.owner()（历史口径不变）', () => {
    const c = enableCallFor('bsc', ZERO_ADDR, 1_000_000n)
    expect(c.target.toLowerCase()).toBe(SM)
    expect(c.value).toBe(0n)
    expect(c.data).toBe('0x8da5cb5b') // owner() selector
  })

  it('ERC-20 计划 → token.approve(SM, price × N)（一次性授信）', () => {
    const c = enableCallFor('bsc', USDC, 1_000_000n)
    expect(c.target).toBe(USDC.toLowerCase()) // 调用目标必须是 token 合约本身，否则 tokenLimits 不生效
    expect(c.value).toBe(0n)
    const { functionName, args } = decodeFunctionData({ abi: APPROVE_ABI, data: c.data })
    expect(functionName).toBe('approve')
    expect(String(args[0]).toLowerCase()).toBe(SM)
    expect(args[1]).toBe(366_000_000n)
  })

  it('同一入参 → 同一 callData（enable 与 confirm 必须逐字节一致，否则 digest 409）', () => {
    expect(enableCallFor('bsc', USDC, 5n).data).toBe(enableCallFor('bsc', USDC, 5n).data)
  })
})

describe('轨 A — createAutoRenew：session 策略与授信调用', () => {
  beforeEach(() => {
    queryMock.mockReset()
    aaState.benignCall = null
    // hasOnChainSession 走 readContract（viem mock 返回 epDeposit）→ 0n 表示链上无残留
    fundingMock.native = 0n
    fundingMock.epDeposit = 0n
    fundingMock.escrow = 0n
  })
  afterEach(() => vi.unstubAllGlobals())

  const sessionFetch = () => {
    // 自持模式：relay 必须回显客户端传入的 signer 地址（否则网关显式抛错）
    const spy = vi.fn(async (_url: string, init?: { body?: string }) => {
      const req = init?.body ? JSON.parse(init.body) : {}
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            accountAddress: ACCOUNT,
            sessionId: '0x' + 'dd'.repeat(32),
            signer: req.signer,
            sessionKey: null,
            keyCustody: 'client',
          },
        }),
      }
    })
    vi.stubGlobal('fetch', spy)
    return spy
  }

  it('chain 轨道 ERC-20 计划 → approve 权限（含 tokenLimits）+ subscribe 权限；benignCall = approve', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000', subscriber: EOA })],
      plan: [{ plan_id: 1, agent_id: 1, price: '1000000', active: true, pay_token: USDC }],
    })
    const fetchSpy = sessionFetch()
    const r = await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      subscriptionId: 10,
      planPriceWei: '1000000',
      chain: 'bsc',
    })
    expect(r.digest).toBe('0x' + 'ee'.repeat(32))
    const permissions = JSON.parse((fetchSpy.mock.calls[0] as any)[1].body).permissions
    // ① 一次性授信：approve 一笔，金额受 tokenLimits 卡住
    expect(permissions[0].targets).toEqual([USDC.toLowerCase()])
    expect(permissions[0].selectors).toEqual([ERC20_APPROVE_SELECTOR])
    expect(permissions[0].countLimit).toBe(1)
    expect(permissions[0].tokenLimits).toEqual([
      { token: USDC.toLowerCase(), maxPerTx: '366000000', maxDaily: '366000000' },
    ])
    // ② 续订：subscribe(planId)，不得带原生币（合约 require(msg.value == 0)）
    expect(permissions[1].targets).toEqual([SM])
    expect(permissions[1].selectors).toEqual([SUBSCRIBE_SELECTOR])
    expect(permissions[1].valueLimit).toBe('1')
    expect(permissions[1].countLimit).toBe(366)
    // ENABLE-mode 执行的那一笔 = approve(SM, price × N)
    expect(aaState.benignCall.target).toBe(USDC.toLowerCase())
    expect(decodeFunctionData({ abi: APPROVE_ABI, data: aaState.benignCall.data }).args[1]).toBe(366_000_000n)
    // ④ session key 自持：走 canonical 路径，且只传 signer 地址（私钥不出网关）
    const [reqUrl, reqInit] = fetchSpy.mock.calls[0] as [string, { body: string }]
    expect(String(reqUrl)).toContain('/v1/wallet/session')
    expect(JSON.parse(reqInit.body).signer).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })

  it('chain 轨道原生币计划 → 策略保持历史两条权限（owner() 良性调用）', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { subscriber: EOA })],
      plan: [{ plan_id: 1, agent_id: 1, price: '1000000000000000', active: true, pay_token: ZERO_ADDR }],
    })
    const fetchSpy = sessionFetch()
    await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      subscriptionId: 10,
      planPriceWei: '1000000000000000',
      chain: 'bsc',
    })
    const permissions = JSON.parse((fetchSpy.mock.calls[0] as any)[1].body).permissions
    expect(permissions[0].selectors).toEqual([SUBSCRIBE_SELECTOR])
    expect(permissions[0].valueLimit).toBe('1000000000000000')
    expect(permissions[0].tokenLimits).toBeUndefined()
    expect(permissions[1].selectors).toEqual(['0x8da5cb5b'])
    expect(aaState.benignCall.data).toBe('0x8da5cb5b')
  })

  it('x402 轨道 + ERC-20 计划 → 422（escrow 只收原生币，绝不按错误资产扣款）', async () => {
    mockQueries({
      fiatPointer: [{ id: 10, subscriber: EOA, agent_id: 1, plan_id: 1, status: 'active' }],
      plan: [{ plan_id: 1, agent_id: 1, price: '1000000', active: true, pay_token: USDC }],
    })
    const fetchSpy = sessionFetch()
    const err = await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      subscriptionId: 10,
      rail: 'x402',
      chain: 'bsc',
    }).catch((e: Error & { status?: number }) => e)
    expect(err.status).toBe(422)
    expect(err.message).toContain('only supported on the chain rail')
    expect(fetchSpy).not.toHaveBeenCalled() // 未创建 session、未产生任何链上副作用
  })

  it('方案 A — 同链已有原生币计划：单条 subscribe 权限按最高单价 / 合计日限聚合', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000000000000', subscriber: EOA })],
      plan: [{ plan_id: 2, agent_id: 1, price: '1000000000000000', active: true, pay_token: ZERO_ADDR }],
      // 已启用的另一个计划（价格更高）：必须并入同一个 session 的策略
      renewPlans: [{ plan_id: 1, rail: 'chain', price: '2000000000000000', pay_token: ZERO_ADDR }],
    })
    const fetchSpy = sessionFetch()
    await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 2,
      subscriptionId: 10,
      planPriceWei: '1000000000000000',
      chain: 'bsc',
    })
    const permissions = JSON.parse((fetchSpy.mock.calls[0] as any)[1].body).permissions
    expect(permissions).toHaveLength(2)
    expect(permissions[0]).toMatchObject({
      targets: [SM],
      selectors: [SUBSCRIBE_SELECTOR],
      valueLimit: '2000000000000000', // 单笔 = 最高单价
      dailyLimit: '3000000000000000', // 每天可续订全部计划
      countLimit: 732, // 366 × 2 个计划
    })
    expect(permissions[1].selectors).toEqual(['0x8da5cb5b'])
    expect(aaState.benignCall.data).toBe('0x8da5cb5b')
  })

  it('方案 A — 同 token 多计划：一次性授信额度 = Σ(price × 最大续订次数)', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000', subscriber: EOA })],
      plan: [{ plan_id: 2, agent_id: 1, price: '1000000', active: true, pay_token: USDC }],
      renewPlans: [{ plan_id: 1, rail: 'chain', price: '2000000', pay_token: USDC }],
    })
    const fetchSpy = sessionFetch()
    await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 2,
      subscriptionId: 10,
      planPriceWei: '1000000',
      chain: 'bsc',
    })
    const permissions = JSON.parse((fetchSpy.mock.calls[0] as any)[1].body).permissions
    expect(permissions[0].tokenLimits).toEqual([
      { token: USDC.toLowerCase(), maxPerTx: '1098000000', maxDaily: '1098000000' },
    ])
    expect(permissions[0].countLimit).toBe(1)
    expect(permissions[1].countLimit).toBe(732)
    expect(decodeFunctionData({ abi: APPROVE_ABI, data: aaState.benignCall.data }).args[1]).toBe(1_098_000_000n)
  })

  it('方案 A — 同链出现第二个 ERC-20 token（一笔良性调用无法预授信两个）→ 422', async () => {
    const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7'
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000', subscriber: EOA })],
      plan: [{ plan_id: 2, agent_id: 1, price: '1000000', active: true, pay_token: USDC }],
      renewPlans: [{ plan_id: 1, rail: 'chain', price: '1000000', pay_token: USDT }],
    })
    const fetchSpy = sessionFetch()
    const err = await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 2,
      subscriptionId: 10,
      planPriceWei: '1000000',
      chain: 'bsc',
    }).catch((e: Error & { status?: number }) => e)
    expect(err.status).toBe(422)
    expect(err.message).toContain('only one ERC-20 token')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('方案 A — disable：共享 session 仍被其他计划使用时不得撤销链上 session', () => {
  beforeEach(() => queryMock.mockReset())

  it('同 session 仍有 enabled 计划 → 只本地停用，不构造撤销 draft', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (typeof sql !== 'string') return { rows: [] }
      if (sql.includes('SELECT account_address, session_id FROM aa_auto_renew')) {
        return { rows: [{ account_address: ACCOUNT, session_id: '0x' + 'dd'.repeat(32) }] }
      }
      if (sql.includes('SELECT 1 FROM aa_auto_renew')) return { rows: [{ ok: 1 }] }
      return { rows: [] }
    })
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const r = await disableAutoRenew({ subscriber: EOA, agentId: 1, planId: 2, chain: 'bsc' })
    expect(r.sessionId).toBe('0x' + 'dd'.repeat(32))
    expect(r.disableUserOpHash).toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})

describe('轨 A — 续订：ERC-20 计划 execute value 必须为 0（合约 pull）', () => {
  const POLICY_JSON = JSON.stringify({
    network: 'evm',
    sessionId: '0x' + 'dd'.repeat(32),
    signer: '0x' + 'cc'.repeat(20),
    validAfter: '0',
    validUntil: '9999999999',
    permissions: [],
  })
  const expiresSoon = () => Math.floor(Date.now() / 1000) + 6 * 3600 // 已进入续订窗口
  const enabledRow = (rail: string) => ({
    subscriber: EOA,
    agent_id: 1,
    plan_id: 1,
    chain: 'bsc',
    rail,
    account_address: ACCOUNT,
    session_id: '0x' + 'dd'.repeat(32),
    session_key_enc: 'enc',
    policy_json: POLICY_JSON,
    current_subscription_id: 10,
    current_fiat_subscription_id: 10,
    last_renew_at: null,
  })
  const confirmedFetch = () => {
    const spy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        code: 0,
        data: {
          userOpHash: '0x' + 'ab'.repeat(32),
          status: 'confirmed',
          receipt: { success: true, txHash: '0x' + 'cd'.repeat(32) },
        },
      }),
    }))
    vi.stubGlobal('fetch', spy)
    return spy
  }

  beforeEach(() => {
    queryMock.mockReset()
    aaState.sessionCall = null
    fundingMock.native = 10n ** 16n
    fundingMock.epDeposit = 10n ** 16n
    fundingMock.escrow = 10n ** 16n
  })
  afterEach(() => vi.unstubAllGlobals())

  it('ERC-20 计划 → call.value = 0n（带原生币会被合约 revert），data = subscribe(planId)', async () => {
    mockQueries({
      enabled: [enabledRow('chain')],
      pointer: [subRow(10, 1, { expires_at: expiresSoon(), amount_wei: '1000000' })],
      plan: [{ price: '1000000', period: 'month', active: true, pay_token: USDC }],
    })
    confirmedFetch()
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 1, failed: 0, alerts: 0 })
    expect(aaState.sessionCall.target.toLowerCase()).toBe(SM)
    expect(aaState.sessionCall.value).toBe(0n) // 关键：不是一期价格
    expect(decodeFunctionData({ abi: SUBSCRIBE_ABI_T, data: aaState.sessionCall.data }).args[0]).toBe(1n)
  })

  it('原生币计划 → call.value = 一期价格（回归：行为不变）', async () => {
    mockQueries({
      enabled: [enabledRow('chain')],
      pointer: [subRow(10, 1, { expires_at: expiresSoon() })],
      plan: [{ price: '1000000000000000', period: 'month', active: true, pay_token: ZERO_ADDR }],
    })
    confirmedFetch()
    const r = await runAutoRenewScan()
    expect(r.renewed).toBe(1)
    expect(aaState.sessionCall.value).toBe(1_000_000_000_000_000n)
  })

  it('x402 轨道 + ERC-20 计划 → 防御性 fatal 暂停，不发起任何 UserOp', async () => {
    mockQueries({
      enabled: [enabledRow('x402')],
      fiatPointer: [
        { subscription_id: 10, status: 'active', expires_at: expiresSoon(), amount_wei: '1000000' },
      ],
      plan: [{ price: '1000000', period: 'month', active: true, pay_token: USDC }],
    })
    confirmedFetch()
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 0, alerts: 0 })
    expect(aaState.sessionCall).toBeNull() // 未构造/提交 UserOp
    const paused = queryMock.mock.calls.find(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes(`renew_status = 'paused'`),
    )
    expect(paused).toBeDefined()
    const params = (paused as unknown[])[1] as string[]
    expect(params.some((v) => String(v).includes('ERC-20 priced plans are only supported on the chain rail'))).toBe(true)
  })

  it('资金不足 → 挂起 awaiting_gas（不计失败、不暂停），不发起 UserOp', async () => {
    mockQueries({
      enabled: [enabledRow('chain')],
      pointer: [subRow(10, 1, { expires_at: expiresSoon(), amount_wei: '1000000' })],
      plan: [{ price: '1000000', period: 'month', active: true, pay_token: USDC }],
    })
    fundingMock.native = 0n
    fundingMock.epDeposit = 0n
    fundingMock.escrow = 0n
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 0, alerts: 0 })
    expect(aaState.sessionCall).toBeNull()
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    // 扫描必须覆盖 awaiting_gas，充值到位后自动恢复
    expect(sqls.some((s) => s.includes(`renew_status IN ('enabled', 'awaiting_gas')`))).toBe(true)
    expect(sqls.some((s) => s.includes(`renew_status = 'awaiting_gas'`))).toBe(true)
    // 资金不足属可自愈：不递增失败计数、不暂停
    expect(sqls.some((s) => s.includes('renew_fail_count = renew_fail_count + 1'))).toBe(false)
    expect(sqls.some((s) => s.includes(`renew_status = 'paused'`))).toBe(false)
  })
})
