// Actora Gateway — ERC-4337 auto-renew 核心逻辑单测（t9，Keel v1 口径）
// 覆盖续订 cron 的双归属解析 / 指针前移 / 失败护栏暂停 / 资金巡检 / 会话生命周期。
//
// 2026-10-22 起会话模型切到 @keelcodes/sdk v1：
//   · owner enable 走 root 通道（单签名），策略 = validAfter/validUntil + Rule[]；
//   · ERC-20 一次性授信不再借用 ENABLE-mode 良性调用，改为 enable batch 第二段；
//   · 撤销 = 两段 batch（uninstallModule validator + hook），无需 invalidateNonce；
//   · v0 登记行（module_version≠'v1'）无迁移路径 → 扫描层 fatal 暂停。
//
// 边界 mock：`lib/aa-keel`（真实实现会读链 + 加载 SDK）与 viem 的 publicClient；
// 链路编排（aa-session / aa-renewal）与 aa-relay 的提交/重试逻辑均按真实代码执行。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
/** 智能账户资金 mock（getAccountFunding 链上读取，测试可控）。 */
const fundingMock = vi.hoisted(() => ({ native: 0n, epDeposit: 0n, escrow: 0n }))
/** 账户链上状态 mock。 */
const accountMock = vi.hoisted(() => ({
  code: '0x60006000' as string, // 已部署
  hasSession: false, // v1 session validator 残留
}))
/** aa-keel 抓取点（断言传参，不做真实编码）。 */
const keelState = vi.hoisted(() => ({
  enableCallDataArgs: null as any,
  enableArgs: null as any,
  revokeArgs: null as any,
  sessionOpArgs: null as any,
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

// session key 的加密/解密在单测里按恒等处理（真实实现见 lib/crypto）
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
    // 广播通道：默认 legacy（用例按私有 /v1/wallet/session/userops 断言），
    // standard 用例在用例内切换。
    aaBundlerMode: 'legacy' as 'standard' | 'legacy',
    aaBundlerUrl: 'https://keel.test',
    aaBundlerApiKey: 'sk_wallet_test',
    aaDeployerPrivateKey: '',
    // token paymaster 关闭：续订由智能账户自付 gas
    aaTokenPaymaster: false,
    aaTokenPaymasterToken: '',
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

// 链读：isModuleInstalled（残留判定）/ balanceOf（EP deposit + escrow）/ getCode（部署态）
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  const ENTRY_POINT = '0x0000000071727de22e5e9d8baf0edac6f37da032'
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: vi.fn(async (params: any) => {
        if (params?.functionName === 'isModuleInstalled') return accountMock.hasSession
        // EntryPoint.balanceOf(account) vs escrow.balanceOf(account)
        if (String(params?.address).toLowerCase() === ENTRY_POINT) return fundingMock.epDeposit
        return fundingMock.escrow
      }),
      getCode: vi.fn(async () => accountMock.code),
      getStorageAt: vi.fn(async () => '0x' + '00'.repeat(32)),
      getBalance: vi.fn(async () => fundingMock.native),
      getGasPrice: vi.fn(async () => 1n),
      waitForTransactionReceipt: vi.fn(async () => ({ status: 'success' })),
    }),
  }
})

// Keel v1 适配层：真实实现会读链（getNonce / factory.getAddress）并加载 SDK，
// 单测只验证「传参形状」与后续编排，这里全部替换为可断言的 stub。
vi.mock('../src/lib/aa-keel', () => ({
  estimateKeelFees: vi.fn(async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })),
  predictAccount: vi.fn(async () => '0x2222222222222222222222222222222222222222'),
  keelEnableCallData: vi.fn((p: any) => {
    keelState.enableCallDataArgs = p
    return '0x' + 'ee'.repeat(32)
  }),
  buildOwnerEnable: vi.fn(async (p: any) => {
    keelState.enableArgs = p
    return {
      account: p.account,
      op: { sender: p.account, nonce: 0n, callData: p.enableCallData, signature: '0x' },
      userOpHash: '0x' + 'ab'.repeat(32),
    }
  }),
  buildOwnerRevoke: vi.fn(async (p: any) => {
    keelState.revokeArgs = p
    return {
      account: p.account,
      op: { sender: p.account, nonce: 0n, callData: '0x' + 'cc'.repeat(32), signature: '0x' },
      userOpHash: '0x' + 'ab'.repeat(32),
    }
  }),
  buildAgentSessionOp: vi.fn(async (p: any) => {
    keelState.sessionOpArgs = p
    return { sender: p.account, nonce: 0n, callData: '0x', signature: '0x' }
  }),
  normalizeSessionPolicy: vi.fn((p: any) => p),
  parseOwnerDraft: vi.fn((v: any) => (typeof v === 'string' ? JSON.parse(v) : v)),
  stringifyOwnerDraft: vi.fn((v: any) =>
    JSON.stringify(v, (_k: string, val: unknown) => (typeof val === 'bigint' ? val.toString() : val)),
  ),
  keelTokenPaymasterFor: vi.fn(() => ({ address: '0x' + '99'.repeat(20), token: '0x' + '88'.repeat(20) })),
  ERC20_TRANSFER_SELECTOR: '0xa9059cbb',
  // aa-account 依赖的三个纯配置读取（真实实现加载 SDK）：资金视图只需要 entryPoint
  keelChainConfigFor: vi.fn(() => ({
    chainId: 56,
    rpcUrl: 'https://rpc-bsc.test',
    entryPoint: '0x0000000071727de22e5e9d8baf0edac6f37da032',
  })),
  keelSessionValidatorFor: vi.fn(() => '0x8bcb3f5d855f5b2a1f1398690daaa7866992bde7'),
  kernelFactoryData: vi.fn(() => ({ factory: '0xaac5d4240af87249b3f71bc8e4a2cae074a3e419', factoryData: '0x' })),
}))

import { decodeFunctionData, parseAbi } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { resolveCurrentSubscription, resumeAutoRenew, runAutoRenewScan, watchFunding } from '../src/services/aa-renewal'
import { resolveExistingSessionId } from '../src/services/aa-account'
import {
  buildSessionPermissions,
  createAutoRenew,
  disableAutoRenew,
  enableExtras,
  erc20ApproveCap,
  isTokenPlan,
  revokeAutoRenew,
  resolveAutoRenewChain,
} from '../src/services/aa-session'
import {
  AA_KERNEL_VERSION,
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
const SESSION_ID = '0x' + 'dd'.repeat(32)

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
    /** subscription_plans 行（带 pay_token 定价资产） */
    plan?: any[]
    /** 同 (subscriber, chain) 已启用计划（session 策略聚合输入） */
    renewPlans?: any[]
    /** disable 时同 session 其他活跃计划探测 */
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

describe('getAaChainConfig — 按链 chainConfig 装配', () => {
  it('BSC / ETH：0.3.1 + 该链 chainId', () => {
    for (const chain of ['bsc', 'ethereum'] as const) {
      const cfg = getAaChainConfig(chain)
      expect(cfg.kernelVersion).toBe('0.3.1')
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

describe('submitUserOp — 402 预扣失败退避重试（legacy 通道）', () => {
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
  /** 完整 UserOp v0.7（userOpToRpc 要求全部 gas 字段非空） */
  const rpcOp = (over: Record<string, unknown> = {}) => ({
    sender: ACCOUNT,
    nonce: 0n,
    callData: '0xdead',
    callGasLimit: 800_000n,
    verificationGasLimit: 600_000n,
    preVerificationGas: 100_000n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    signature: '0xbeef',
    ...over,
  })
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
    const r = await submitUserOp(rpcOp(), { chain: 'bsc', pollIntervalMs: 0 })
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
    const err = await submitUserOp(rpcOp({ callData: '0x', signature: '0x' }), {
      chain: 'bsc',
      pollIntervalMs: 0,
    }).catch((e: unknown) => e)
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

/** v1 登记行（扫描输入）：策略含 subscribe 规则，模块代际 v1。 */
const enabledRenewRow = (over: Record<string, unknown> = {}) => ({
  subscriber: EOA,
  agent_id: 1,
  plan_id: 1,
  chain: 'bsc',
  rail: 'chain',
  account_address: ACCOUNT,
  session_id: SESSION_ID,
  session_key_enc: 'enc',
  slot: 0,
  module_version: 'v1',
  policy_json: {
    network: 'evm',
    sessionId: SESSION_ID,
    signer: '0x' + 'cc'.repeat(20),
    validAfter: 0n,
    validUntil: 9999999999n,
    permissions: [
      {
        targets: ['0x1234567890123456789012345678901234567890'],
        selectors: [SUBSCRIBE_SELECTOR],
        valueLimit: 0n,
      },
    ],
  },
  current_subscription_id: 10,
  last_renew_at: null,
  ...over,
})

describe('runAutoRenewScan — 失败护栏', () => {
  beforeEach(() => queryMock.mockReset())

  it('enabled 行无订阅 → fatal 直接暂停（paused_reason 落库）+ 告警，scan 计数不记 failed', async () => {
    mockQueries({ enabled: [enabledRenewRow()] })
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 0, alerts: 0 })
    // 应发出 paused 流转（fatal → pauseAutoRenew），reason 作为参数落库
    const pausedCall = queryMock.mock.calls.find((c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes(`renew_status = 'paused'`))
    expect(pausedCall).toBeDefined()
    expect((pausedCall as unknown[])[1]).toContain('no active subscription to renew')
  })

  it('v0 历史会话（module_version=v0）→ fatal 暂停并提示重新授权，不发起任何 UserOp', async () => {
    mockQueries({ enabled: [enabledRenewRow({ module_version: 'v0' })] })
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 0, alerts: 0 })
    const pausedCall = queryMock.mock.calls.find((c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes(`renew_status = 'paused'`))
    expect(pausedCall).toBeDefined()
    expect(((pausedCall as unknown[])[1] as string[]).some((v) => String(v).includes('legacy (v0) module'))).toBe(true)
  })

  it('无 enabled 行 → 空扫描不执行任何 DB 更新', async () => {
    mockQueries()
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 0, renewed: 0, failed: 0, alerts: 0 })
    expect(queryMock.mock.calls.filter(c => typeof c[0] === 'string').length).toBe(1) // 仅 SELECT
  })

  it('登记行所在链未部署 AA 栈（base）→ fatal 暂停 + failed 计数，不发起任何链上调用', async () => {
    mockQueries({ enabled: [enabledRenewRow({ chain: 'base' })] })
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

  it('登记行命中 → 直接返回该 session_id（不触发 relay）', async () => {
    queryMock.mockImplementation(async (sql: unknown) => ({
      rows: typeof sql === 'string' && sql.includes('session_id IS NOT NULL') ? [{ session_id: SESSION_ID }] : [],
    }))
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const sid = await resolveExistingSessionId(EOA, 1, 1, ACCOUNT)
    expect(sid).toBe(SESSION_ID)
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

// ===========================================================================
// 第二部分：撤销 / 轨 A（ERC-20 一次性授信）/ enable 草稿 / 续订（Keel v1）
// ===========================================================================

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7'
const ZERO_ADDR = '0x0000000000000000000000000000000000000000'
/** config.subscriptionManagerBsc */
const SM = '0x1234567890123456789012345678901234567890'
const APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)'])
const SUBSCRIBE_ABI = parseAbi(['function subscribe(uint256 planId) payable'])
/** aa-keel stub 恒返回的 userOpHash */
const HASH = '0x' + 'ab'.repeat(32)
/** 真实 owner key：撤销签名路径需要能 recover 到 subscriber */
const OWNER_PK = `0x${'11'.repeat(32)}` as `0x${string}`
const OWNER = privateKeyToAccount(OWNER_PK)

describe('revokeAutoRenew — 两段撤销上链（Keel v1）', () => {
  beforeEach(() => {
    queryMock.mockReset()
    keelState.revokeArgs = null
  })
  afterEach(() => vi.unstubAllGlobals())

  const revokeRow = (over: Record<string, unknown> = {}) => ({
    account_address: ACCOUNT,
    session_id: SESSION_ID,
    revoke_draft_json: JSON.stringify({
      account: ACCOUNT,
      op: { sender: ACCOUNT, nonce: '0', callData: '0xe9ae5c53' + '00'.repeat(32), signature: '0x' },
      userOpHash: HASH,
    }),
    ...over,
  })

  it('无登记行且无兜底参数 → 404（无 session 可撤销）', async () => {
    queryMock.mockImplementation(async () => ({ rows: [] }))
    const err = await revokeAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      disableUserOpHash: HASH,
      ownerSignature: '0x' + '11'.repeat(65),
    }).catch((e: Error & { status?: number }) => e)
    expect(err.status).toBe(404)
  })

  it('冻结草稿命中 → 原样复用 op，POST /v1/wallet/session/revoke（裸 secp256k1）', async () => {
    queryMock.mockImplementation(async () => ({ rows: [revokeRow()] }))
    const signature = await OWNER.sign({ hash: HASH })
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { userOpHash: HASH, receipt: { success: true, txHash: '0x' + 'cd'.repeat(32) } } }),
    }))
    vi.stubGlobal('fetch', fetchSpy)
    const r = await revokeAutoRenew({
      subscriber: OWNER.address,
      agentId: 1,
      planId: 1,
      disableUserOpHash: HASH,
      ownerSignature: signature,
    })
    expect(r).toEqual({ revoked: true, userOpHash: HASH, txHash: '0x' + 'cd'.repeat(32) })
    const [url, init] = fetchSpy.mock.calls[0] as [string, { body: string }]
    expect(String(url)).toContain('/v1/wallet/session/revoke')
    const body = JSON.parse(init.body)
    expect(body).toMatchObject({
      account: ACCOUNT,
      owner: OWNER.address,
      sessionId: SESSION_ID,
      userOpHash: HASH,
      signature,
      wait: true,
    })
    // 冻结草稿原样回传（重建会因 nonce/gas 变化产生不同摘要）
    expect(body.op.callData).toBe('0xe9ae5c53' + '00'.repeat(32))
    expect(keelState.revokeArgs).toBeNull()
  })

  it('无草稿 + EIP-191 签名（recover 不到 owner）→ 重建两段 draft 后走 bundler', async () => {
    queryMock.mockImplementation(async () => ({ rows: [revokeRow({ revoke_draft_json: null })] }))
    // personal_sign 产物：relay 的裸 secp256k1 预校验必然失配
    const signature = await OWNER.signMessage({ message: 'revoke' })
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { userOpHash: HASH, status: 'confirmed', receipt: { success: true, txHash: '0x' + 'cd'.repeat(32) } } }),
    }))
    vi.stubGlobal('fetch', fetchSpy)
    const r = await revokeAutoRenew({
      subscriber: OWNER.address,
      agentId: 1,
      planId: 1,
      disableUserOpHash: HASH,
      ownerSignature: signature,
    })
    expect(r.revoked).toBe(true)
    // 两段撤销：validator + hook（含 sessionId），root nonce 通道
    expect(keelState.revokeArgs).toMatchObject({ account: ACCOUNT, slot: 0, sessionId: SESSION_ID, chain: 'bsc' })
    const [url, init] = fetchSpy.mock.calls[0] as [string, { body: string }]
    expect(String(url)).toContain('/v1/wallet/session/userops')
    expect(String(url)).not.toContain('/revoke')
    expect(JSON.parse(init.body).op.signature).toBe(signature)
  })

  it('无草稿且重建摘要与用户签名的 hash 不一致 → 409（状态已变，要求重试 enable）', async () => {
    queryMock.mockImplementation(async () => ({ rows: [revokeRow({ revoke_draft_json: null })] }))
    const err = await revokeAutoRenew({
      subscriber: OWNER.address,
      agentId: 1,
      planId: 1,
      disableUserOpHash: '0x' + 'ff'.repeat(32),
      ownerSignature: await OWNER.sign({ hash: HASH }),
    }).catch((e: Error & { status?: number }) => e)
    expect(err.status).toBe(409)
    expect(keelState.revokeArgs).toMatchObject({ sessionId: SESSION_ID })
  })
})

describe('方案 A — disable：共享 session 仍被其他计划使用时不得撤销链上 session', () => {
  beforeEach(() => {
    queryMock.mockReset()
    keelState.revokeArgs = null
  })
  afterEach(() => vi.unstubAllGlobals())

  it('同 session 仍有 enabled 计划 → 只本地停用，不构造撤销 draft', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (typeof sql !== 'string') return { rows: [] }
      if (sql.includes('SELECT account_address, session_id FROM aa_auto_renew')) {
        return { rows: [{ account_address: ACCOUNT, session_id: SESSION_ID }] }
      }
      if (sql.includes('SELECT 1 FROM aa_auto_renew')) return { rows: [{ ok: 1 }] }
      return { rows: [] }
    })
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const r = await disableAutoRenew({ subscriber: EOA, agentId: 1, planId: 2, chain: 'bsc' })
    expect(r).toMatchObject({ sessionId: SESSION_ID, accountAddress: ACCOUNT })
    expect(r.disableUserOpHash).toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled() // 撤销会把其他计划的自动续订一起废掉
    expect(keelState.revokeArgs).toBeNull()
  })

  it('最后一条计划停用 → 冻结 relay /disable 返回的撤销草稿（revoke 必须原样回传）', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (typeof sql !== 'string') return { rows: [] }
      if (sql.includes('SELECT account_address, session_id FROM aa_auto_renew')) {
        return { rows: [{ account_address: ACCOUNT, session_id: SESSION_ID }] }
      }
      return { rows: [] }
    })
    const DRAFT_HASH = '0x' + 'ef'.repeat(32)
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        code: 0,
        data: {
          disableCallData: '0xe9ae5c53',
          draft: { op: { sender: ACCOUNT, nonce: '3', callData: '0xe9ae5c53', signature: '0x' }, userOpHash: DRAFT_HASH },
        },
      }),
    }))
    vi.stubGlobal('fetch', fetchSpy)
    const r = await disableAutoRenew({ subscriber: EOA, agentId: 1, planId: 1, chain: 'bsc' })
    expect(r.disableUserOpHash).toBe(DRAFT_HASH)
    expect(r.disableCallData).toBe('0xe9ae5c53')
    const draftWrite = queryMock.mock.calls.find(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('revoke_draft_json = $5::jsonb'),
    )
    expect(draftWrite).toBeDefined()
    expect(String((draftWrite as unknown[])[1]?.[4])).toContain(DRAFT_HASH)
  })

  it('relay 未回 draft → 本地构造两段撤销 draft 兜底', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (typeof sql !== 'string') return { rows: [] }
      if (sql.includes('SELECT account_address, session_id FROM aa_auto_renew')) {
        return { rows: [{ account_address: ACCOUNT, session_id: SESSION_ID }] }
      }
      return { rows: [] }
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) })) as any)
    const r = await disableAutoRenew({ subscriber: EOA, agentId: 1, planId: 1, chain: 'bsc' })
    expect(r.disableUserOpHash).toBe(HASH)
    expect(keelState.revokeArgs).toMatchObject({ account: ACCOUNT, slot: 0, sessionId: SESSION_ID, chain: 'bsc' })
  })
})

// ===========================================================================
// 轨 A — ERC-20 计价订阅（USDC/USDT）：一次性授信 approve + 合约 pull 续订
// ===========================================================================
// 三条链路事实（见 aa-session 头注）：合约是 pull（先授信才能 subscribe）、session key
// 不能调 transferFrom（只能 approve）、v1 的 enable 没有 ENABLE-mode 良性调用位置
// ⇒ 形态只能是「enable 那笔 batch 的第二段一次性 approve(price × N)，续订期单笔
// subscribe 且 value = 0」。
const renewPlan = (planId: number, priceWei: bigint, payToken: string | null) => ({
  planId,
  priceWei,
  payToken,
  rail: 'chain' as const,
})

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

describe('轨 A — buildSessionPermissions（聚合策略）', () => {
  it('原生币计划 → 单条 subscribe 权限（valueLimit = 单价，dailyLimit = 合计）', () => {
    const perms = buildSessionPermissions('bsc', [renewPlan(1, 1_000_000_000_000_000n, ZERO_ADDR)])
    expect(perms).toHaveLength(1)
    expect(perms[0]).toMatchObject({
      targets: [SM],
      selectors: [SUBSCRIBE_SELECTOR],
      valueLimit: 1_000_000_000_000_000n,
      dailyLimit: 1_000_000_000_000_000n,
      countLimit: 366,
    })
  })

  it('ERC-20 计划 → approve 权限（tokenLimits 卡额度）+ subscribe 权限（valueLimit = 1 wei）', () => {
    const perms = buildSessionPermissions('bsc', [renewPlan(1, 1_000_000n, USDC)])
    expect(perms[0]).toMatchObject({
      targets: [USDC.toLowerCase()],
      selectors: [ERC20_APPROVE_SELECTOR],
      valueLimit: 1n, // SDK 约定 0 = 不限，故用 1 wei 表达「必须为 0」
      countLimit: 1,
      dailyLimit: 0n,
      tokenLimits: [{ token: USDC.toLowerCase(), maxPerTx: 366_000_000n, maxDaily: 366_000_000n }],
    })
    expect(perms[1]).toMatchObject({
      targets: [SM],
      selectors: [SUBSCRIBE_SELECTOR],
      valueLimit: 1n, // 合约对 ERC-20 强制 msg.value == 0
      countLimit: 366,
      dailyLimit: 0n,
    })
    expect(perms[1].tokenLimits).toBeUndefined()
  })

  it('原生币 + ERC-20 混合：subscribe 取最高原生单价 / 原生日限合计，另加一条 approve', () => {
    const perms = buildSessionPermissions('bsc', [
      renewPlan(1, 2_000_000_000_000_000n, ZERO_ADDR),
      renewPlan(2, 1_000_000n, USDC),
    ])
    expect(perms).toHaveLength(2)
    expect(perms[0].tokenLimits).toEqual([
      { token: USDC.toLowerCase(), maxPerTx: 366_000_000n, maxDaily: 366_000_000n },
    ])
    expect(perms[1]).toMatchObject({
      targets: [SM],
      valueLimit: 2_000_000_000_000_000n,
      dailyLimit: 2_000_000_000_000_000n, // 只累计原生币计划
      countLimit: 732,
    })
  })

  it('同一链出现第二个 ERC-20 token（一笔 approve 无法预授信两个）→ 422', () => {
    const err = (() => {
      try {
        buildSessionPermissions('bsc', [
          renewPlan(1, 1_000_000n, USDC),
          renewPlan(2, 1_000_000n, USDT),
        ])
      } catch (e) {
        return e as Error & { status?: number }
      }
      throw new Error('should have thrown')
    })()
    expect(err.status).toBe(422)
    expect(err.message).toContain('only one ERC-20 token')
  })
})

describe('轨 A — enableExtras（enable batch 第二段 approve）', () => {
  it('原生币计划 → 无追加调用（只有 installModule）', () => {
    expect(enableExtras('bsc', [renewPlan(1, 1_000_000_000_000_000n, ZERO_ADDR)])).toEqual([])
  })

  it('ERC-20 计划 → token.approve(SM, 单价 × 最大续订次数)', () => {
    const [call] = enableExtras('bsc', [renewPlan(1, 1_000_000n, USDC)])
    expect(call.target).toBe(USDC.toLowerCase()) // 目标必须是 token 合约，否则 tokenLimits 不生效
    expect(call.value).toBe(0n)
    const { functionName, args } = decodeFunctionData({ abi: APPROVE_ABI, data: call.data })
    expect(functionName).toBe('approve')
    expect(String(args[0]).toLowerCase()).toBe(SM)
    expect(args[1]).toBe(366_000_000n)
  })

  it('同 token 多计划 → 额度 = Σ(price × 最大续订次数)；同入参逐字节一致', () => {
    const plans = [renewPlan(1, 1_000_000n, USDC), renewPlan(2, 2_000_000n, USDC)]
    const [call] = enableExtras('bsc', plans)
    expect(decodeFunctionData({ abi: APPROVE_ABI, data: call.data }).args[1]).toBe(1_098_000_000n)
    expect(enableExtras('bsc', plans)[0].data).toBe(call.data)
  })
})

describe('createAutoRenew — v1 enable 草稿（root 通道 + 可选 factory）', () => {
  beforeEach(() => {
    queryMock.mockReset()
    keelState.enableArgs = null
    keelState.enableCallDataArgs = null
    accountMock.code = '0x60006000' // 已部署
    accountMock.hasSession = false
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
            sessionId: SESSION_ID,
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

  const planRow = (over: Record<string, unknown> = {}) => ({
    plan_id: 1,
    agent_id: 1,
    price: '1000000',
    active: true,
    pay_token: USDC,
    ...over,
  })

  it('ERC-20 计划 → approve 权限 + subscribe 权限；enable 同笔追加 approve（batch 第二段）', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000', subscriber: EOA })],
      plan: [planRow()],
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
    expect(r).toMatchObject({ accountAddress: ACCOUNT, accountDeployed: true, sessionId: SESSION_ID, digest: HASH })
    const body = JSON.parse((fetchSpy.mock.calls[0] as unknown as [string, { body: string }])[1].body)
    expect(body).toMatchObject({ product: 'actora-auto-renew', owner: EOA, chain: 'bsc' })
    // ① 一次性授信：approve 一笔，金额受 tokenLimits 卡住
    expect(body.permissions[0]).toMatchObject({
      targets: [USDC.toLowerCase()],
      selectors: [ERC20_APPROVE_SELECTOR],
      countLimit: 1,
      tokenLimits: [{ token: USDC.toLowerCase(), maxPerTx: '366000000', maxDaily: '366000000' }],
    })
    // ② 续订：subscribe(planId)，不得带原生币
    expect(body.permissions[1]).toMatchObject({
      targets: [SM],
      selectors: [SUBSCRIBE_SELECTOR],
      valueLimit: '1',
      countLimit: 366,
    })
    // ③ enable callData 由本地编码（relay 的 callData 只有 installModule 一段）
    expect(keelState.enableCallDataArgs.extra).toHaveLength(1)
    expect(decodeFunctionData({ abi: APPROVE_ABI, data: keelState.enableCallDataArgs.extra[0].data }).args[1]).toBe(
      366_000_000n,
    )
    expect(keelState.enableArgs).toMatchObject({ chain: 'bsc', owner: EOA, account: ACCOUNT, slot: 0 })
    expect(keelState.enableArgs.deploy).toBeUndefined()
    // ④ session key 自持：只传 signer 地址（私钥不出网关）
    expect(body.signer).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })

  it('原生币计划 → 只有 subscribe 权限，enable 无追加调用', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { subscriber: EOA })],
      plan: [planRow({ price: '1000000000000000', pay_token: ZERO_ADDR })],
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
    const body = JSON.parse((fetchSpy.mock.calls[0] as unknown as [string, { body: string }])[1].body)
    expect(body.permissions).toHaveLength(1)
    expect(body.permissions[0]).toMatchObject({
      targets: [SM],
      selectors: [SUBSCRIBE_SELECTOR],
      valueLimit: '1000000000000000',
      countLimit: 366,
    })
    expect(body.permissions[0].tokenLimits).toBeUndefined()
    expect(keelState.enableCallDataArgs.extra).toBeUndefined()
  })

  it('账户未部署且未配 deployer → enable op 自带 factory（deploy: true）', async () => {
    accountMock.code = '0x'
    mockQueries({
      pointer: [subRow(10, 1, { subscriber: EOA })],
      plan: [planRow({ price: '1000000000000000', pay_token: ZERO_ADDR })],
    })
    sessionFetch()
    const r = await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      subscriptionId: 10,
      planPriceWei: '1000000000000000',
      chain: 'bsc',
    })
    expect(r.accountDeployed).toBe(false)
    expect(keelState.enableArgs.deploy).toBe(true)
  })

  it('方案 A — 同链已有原生币计划：单条 subscribe 权限按最高单价 / 合计日限聚合', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000000000000', subscriber: EOA })],
      plan: [planRow({ plan_id: 2, price: '1000000000000000', pay_token: ZERO_ADDR })],
      // 已启用的另一个计划（价格更高）：必须并入同一个 session 的策略
      renewPlans: [{ plan_id: 1, price: '2000000000000000', pay_token: ZERO_ADDR }],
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
    const body = JSON.parse((fetchSpy.mock.calls[0] as unknown as [string, { body: string }])[1].body)
    expect(body.permissions).toHaveLength(1)
    expect(body.permissions[0]).toMatchObject({
      targets: [SM],
      valueLimit: '2000000000000000', // 单笔 = 最高单价
      dailyLimit: '3000000000000000', // 每天可续订全部计划
      countLimit: 732, // 366 × 2 个计划
    })
  })

  it('方案 A — 同 token 多计划：一次性授信额度 = Σ(price × 最大续订次数)', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000', subscriber: EOA })],
      plan: [planRow({ plan_id: 2, price: '1000000', pay_token: USDC })],
      renewPlans: [{ plan_id: 1, price: '2000000', pay_token: USDC }],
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
    const body = JSON.parse((fetchSpy.mock.calls[0] as unknown as [string, { body: string }])[1].body)
    expect(body.permissions[0].tokenLimits).toEqual([
      { token: USDC.toLowerCase(), maxPerTx: '1098000000', maxDaily: '1098000000' },
    ])
    expect(body.permissions[1].countLimit).toBe(732)
    expect(decodeFunctionData({ abi: APPROVE_ABI, data: keelState.enableCallDataArgs.extra[0].data }).args[1]).toBe(
      1_098_000_000n,
    )
  })

  it('方案 A — 同链第二个 ERC-20 token → 422，且不创建 session', async () => {
    mockQueries({
      pointer: [subRow(10, 1, { amount_wei: '1000000', subscriber: EOA })],
      plan: [planRow({ plan_id: 2, price: '1000000', pay_token: USDC })],
      renewPlans: [{ plan_id: 1, price: '1000000', pay_token: USDT }],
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
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('L12 自愈 — 链上残留 v1 session → 返回撤销 draft（不生成 enable digest）', async () => {
    accountMock.hasSession = true
    queryMock.mockImplementation(async (sql: unknown) => {
      if (typeof sql !== 'string') return { rows: [] }
      if (sql.includes('FROM chain_subscriptions WHERE subscription_id = $1')) {
        return { rows: [subRow(10, 1, { subscriber: EOA })] }
      }
      if (sql.includes('FROM subscription_plans')) {
        return { rows: [planRow({ price: '1000000000000000', pay_token: ZERO_ADDR })] }
      }
      if (sql.includes('SELECT session_id FROM aa_auto_renew')) return { rows: [{ session_id: SESSION_ID }] }
      return { rows: [] }
    })
    sessionFetch()
    const r = await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      subscriptionId: 10,
      planPriceWei: '1000000000000000',
      chain: 'bsc',
    })
    expect(r).toMatchObject({
      needsSessionRevoke: true,
      accountAddress: ACCOUNT,
      disableSessionId: SESSION_ID,
      disableUserOpHash: HASH,
      digest: '',
    })
    expect(keelState.revokeArgs).toMatchObject({ account: ACCOUNT, slot: 0, sessionId: SESSION_ID, chain: 'bsc' })
    // 撤销必须发生在 enable digest 生成之前（root 通道会推进 nonce）
    expect(keelState.enableArgs).toBeNull()
  })

  it('L12 — 链上残留但解析不到 sessionId → 409（交人工处理）', async () => {
    accountMock.hasSession = true
    queryMock.mockImplementation(async (sql: unknown) => {
      if (typeof sql !== 'string') return { rows: [] }
      if (sql.includes('FROM chain_subscriptions WHERE subscription_id = $1')) {
        return { rows: [subRow(10, 1, { subscriber: EOA })] }
      }
      if (sql.includes('FROM subscription_plans')) {
        return { rows: [planRow({ price: '1000000000000000', pay_token: ZERO_ADDR })] }
      }
      return { rows: [] }
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: [] }) })) as any)
    const err = await createAutoRenew({
      subscriber: EOA,
      agentId: 1,
      planId: 1,
      subscriptionId: 10,
      planPriceWei: '1000000000000000',
      chain: 'bsc',
    }).catch((e: Error & { status?: number }) => e)
    expect(err.status).toBe(409)
    expect(keelState.enableArgs).toBeNull()
  })
})

describe('轨 A — 续订（session key 单笔 subscribe）', () => {
  const expiresSoon = () => Math.floor(Date.now() / 1000) + 6 * 3600 // 已进入续订窗口

  const confirmedFetch = () => {
    const spy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        code: 0,
        data: {
          userOpHash: HASH,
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
    keelState.sessionOpArgs = null
    accountMock.code = '0x60006000'
    accountMock.hasSession = false
    fundingMock.native = 10n ** 16n
    fundingMock.epDeposit = 10n ** 16n
    fundingMock.escrow = 10n ** 16n
  })
  afterEach(() => vi.unstubAllGlobals())

  it('ERC-20 计划 → call.value = 0n（带原生币会被合约 revert），data = subscribe(planId)', async () => {
    mockQueries({
      enabled: [enabledRenewRow()],
      pointer: [subRow(10, 1, { expires_at: expiresSoon(), amount_wei: '1000000' })],
      plan: [{ plan_id: 1, agent_id: 1, price: '1000000', active: true, pay_token: USDC }],
    })
    confirmedFetch()
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 1, failed: 0, alerts: 0 })
    expect(keelState.sessionOpArgs.call.target.toLowerCase()).toBe(SM)
    expect(keelState.sessionOpArgs.call.value).toBe(0n) // 关键：不是一期价格
    expect(decodeFunctionData({ abi: SUBSCRIBE_ABI, data: keelState.sessionOpArgs.call.data }).args[0]).toBe(1n)
    // 策略必须与 enable 时逐字节一致（链上 commitment），slot 取登记行
    expect(keelState.sessionOpArgs.slot).toBe(0)
    expect(keelState.sessionOpArgs.policy).toEqual(enabledRenewRow().policy_json)
  })

  it('原生币计划 → call.value = 一期价格（回归：行为不变）', async () => {
    mockQueries({
      enabled: [enabledRenewRow()],
      pointer: [subRow(10, 1, { expires_at: expiresSoon() })],
      plan: [{ plan_id: 1, agent_id: 1, price: '1000000000000000', active: true, pay_token: ZERO_ADDR }],
    })
    confirmedFetch()
    const r = await runAutoRenewScan()
    expect(r.renewed).toBe(1)
    expect(keelState.sessionOpArgs.call.value).toBe(1_000_000_000_000_000n)
  })

  it('x402 历史登记 → fatal 暂停（轨道已下线），不发起任何 UserOp', async () => {
    mockQueries({ enabled: [enabledRenewRow({ rail: 'x402' })] })
    const fetchSpy = confirmedFetch()
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 1, alerts: 0 })
    expect(keelState.sessionOpArgs).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    const paused = queryMock.mock.calls.find(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes(`renew_status = 'paused'`),
    )
    expect(paused).toBeDefined()
    expect(((paused as unknown[])[1] as string[]).some((v) => String(v).includes('x402 auto-renew rail has been discontinued'))).toBe(true)
  })

  it('资金不足 → 挂起 awaiting_gas（不计失败、不暂停），不发起 UserOp', async () => {
    mockQueries({
      enabled: [enabledRenewRow()],
      pointer: [subRow(10, 1, { expires_at: expiresSoon(), amount_wei: '1000000' })],
      plan: [{ plan_id: 1, agent_id: 1, price: '1000000', active: true, pay_token: USDC }],
    })
    fundingMock.native = 0n
    fundingMock.epDeposit = 0n
    fundingMock.escrow = 0n
    const fetchSpy = confirmedFetch()
    const r = await runAutoRenewScan()
    expect(r).toEqual({ checked: 1, renewed: 0, failed: 0, alerts: 0 })
    expect(keelState.sessionOpArgs).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    // 扫描必须覆盖 awaiting_gas，充值到位后自动恢复
    expect(sqls.some((s) => s.includes(`renew_status IN ('enabled', 'awaiting_gas')`))).toBe(true)
    expect(sqls.some((s) => s.includes(`renew_status = 'awaiting_gas'`))).toBe(true)
    // 资金不足属可自愈：不递增失败计数、不暂停
    expect(sqls.some((s) => s.includes('renew_fail_count = renew_fail_count + 1'))).toBe(false)
    expect(sqls.some((s) => s.includes(`renew_status = 'paused'`))).toBe(false)
  })

  it('token paymaster 开启 → 账户无需自备 gas（EP deposit / native 均为 0 仍可续订）', async () => {
    config.aaTokenPaymaster = true
    try {
      mockQueries({
        enabled: [enabledRenewRow()],
        pointer: [subRow(10, 1, { expires_at: expiresSoon(), amount_wei: '1000000' })],
        plan: [{ plan_id: 1, agent_id: 1, price: '1000000', active: true, pay_token: USDC }],
      })
      fundingMock.native = 0n
      fundingMock.epDeposit = 0n
      confirmedFetch()
      const r = await runAutoRenewScan()
      expect(r.renewed).toBe(1)
      expect(keelState.sessionOpArgs.paymaster).toMatchObject({
        address: '0x' + '99'.repeat(20),
        token: '0x' + '88'.repeat(20),
      })
    } finally {
      config.aaTokenPaymaster = false
    }
  })
})
