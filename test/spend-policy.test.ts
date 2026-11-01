// P6.2 花费策略：策略校验 / Gator caveat 映射 / 跨链聚合 / 超限拒绝 / 审批队列。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeAbiParameters } from 'viem'

const cfg = vi.hoisted(() => ({ spendPolicyEnabled: true }))
const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/config', () => ({ config: cfg }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/chain-data-reader', () => ({ log: { info: vi.fn(), warn: vi.fn() } }))

import {
  DEFAULT_SPEND_POLICY,
  GATOR_ENFORCERS,
  SpendPolicyError,
  authorizeSpend,
  evaluateSpend,
  normalizeSpendPolicy,
  recordSpendEvent,
  toGatorCaveats,
  type SpendPolicy,
} from '../src/services/spend-policy'

const PAY_TO = '0x1111111111111111111111111111111111111111'
const TOKEN = '0x2222222222222222222222222222222222222222'
const USER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

function policy(overrides: Record<string, unknown> = {}): SpendPolicy {
  return normalizeSpendPolicy({
    maxPerTxWei: '1000',
    periodSeconds: 3600,
    periodLimitWei: '5000',
    maxCalls: 3,
    allowedTargets: { bsc: [PAY_TO] },
    ...overrides,
  })
}

/** 按 SQL 文本路由的 DB mock；未命中返回空行。 */
function mockDb(opts: {
  policyRow?: Record<string, unknown> | null
  usage?: { total: string; calls: number }
  approval?: { id: number; status: string; consumed_at: string | null } | null
  onMutation?: (sql: string) => void
}): void {
  queryMock.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM spend_policies')) {
      return { rows: opts.policyRow ? [opts.policyRow] : [] }
    }
    if (sql.includes('FROM spend_events')) {
      const u = opts.usage ?? { total: '0', calls: 0 }
      return { rows: [{ total: u.total, calls: u.calls }] }
    }
    if (sql.includes('INSERT INTO spend_approvals')) {
      opts.onMutation?.(sql)
      return { rows: [] }
    }
    if (sql.includes('UPDATE spend_approvals')) {
      opts.onMutation?.(sql)
      return { rows: [] }
    }
    if (sql.includes('FROM spend_approvals')) {
      return { rows: opts.approval ? [opts.approval] : [] }
    }
    return { rows: [] }
  })
}

const policyRow = (p: SpendPolicy, enabled = true) => ({ policy: p, enabled, valid_until: p.validUntil })

beforeEach(() => {
  cfg.spendPolicyEnabled = true
  queryMock.mockReset()
})

describe('normalizeSpendPolicy', () => {
  it('缺省值合法，金额保持 decimal string', () => {
    const p = normalizeSpendPolicy({})
    expect(p).toEqual(DEFAULT_SPEND_POLICY)
    expect(typeof p.maxPerTxWei).toBe('string')
  })

  it('拒绝科学计数 / 负数 / 超 uint256', () => {
    for (const bad of ['1e15', '-1', '0x10', '1.5', '']) {
      expect(() => normalizeSpendPolicy({ maxPerTxWei: bad })).toThrow(SpendPolicyError)
    }
    expect(() => normalizeSpendPolicy({ maxPerTxWei: (1n << 256n).toString() })).toThrow(SpendPolicyError)
  })

  it('单笔上限不得高于周期上限', () => {
    expect(() => normalizeSpendPolicy({ maxPerTxWei: '100', periodLimitWei: '50' })).toThrow(/maxPerTxWei/)
  })

  it('目标白名单只接受合法地址并归一化小写', () => {
    expect(() => normalizeSpendPolicy({ allowedTargets: { bsc: ['0x123'] } })).toThrow(SpendPolicyError)
    expect(() => normalizeSpendPolicy({ allowedTargets: { oxa: [PAY_TO] } })).toThrow(SpendPolicyError)
    const p = normalizeSpendPolicy({ allowedTargets: { bsc: [PAY_TO.toUpperCase().replace('0X', '0x')] } })
    expect(p.allowedTargets.bsc).toEqual([PAY_TO])
  })

  it('tokenCaps 校验链与精度', () => {
    const p = normalizeSpendPolicy({
      tokenCaps: [{ chain: 'base', token: TOKEN, periodAmountWei: '50', periodSeconds: 600 }],
    })
    expect(p.tokenCaps[0]).toMatchObject({ chain: 'base', token: TOKEN, periodAmountWei: '50' })
    expect(() => normalizeSpendPolicy({ tokenCaps: [{ chain: 'bsc', token: 'nope', periodAmountWei: '1', periodSeconds: 60 }] })).toThrow()
  })
})

describe('toGatorCaveats — 标准 enforcer 组合', () => {
  function fullPolicy(): SpendPolicy {
    return normalizeSpendPolicy({
      maxPerTxWei: '100',
      periodLimitWei: '1000',
      periodSeconds: 3600,
      maxCalls: 3,
      validUntil: 2_000_000_000,
      allowedTargets: { bsc: [PAY_TO] },
      tokenCaps: [{ chain: 'base', token: TOKEN, periodAmountWei: '50', periodSeconds: 600 }],
    })
  }

  it('按固定顺序产出 ValueLte / NativeTokenPeriodTransfer / LimitedCalls / Timestamp / AllowedTargets', () => {
    const caveats = toGatorCaveats(fullPolicy(), 'bsc', 1000)
    expect(caveats.map((c) => c.enforcer)).toEqual([
      GATOR_ENFORCERS.ValueLte,
      GATOR_ENFORCERS.NativeTokenPeriodTransfer,
      GATOR_ENFORCERS.LimitedCalls,
      GATOR_ENFORCERS.Timestamp,
      GATOR_ENFORCERS.AllowedTargets,
    ])
  })

  it('terms 为 ABI 编码，可被第三方独立解码复算', () => {
    const caveats = toGatorCaveats(fullPolicy(), 'bsc', 1000)
    const [maxValue] = decodeAbiParameters([{ type: 'uint256' }], caveats[0].terms)
    expect(maxValue).toBe(100n)

    const [periodAmount, periodDuration, startDate] = decodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
      caveats[1].terms,
    )
    expect([periodAmount, periodDuration, startDate]).toEqual([1000n, 3600n, 1000n])

    const [limit] = decodeAbiParameters([{ type: 'uint256' }], caveats[2].terms)
    expect(limit).toBe(3n)

    const [threshold] = decodeAbiParameters([{ type: 'uint128' }], caveats[3].terms)
    expect(threshold).toBe(2_000_000_000n)
    expect(caveats[3].args).toBe('0x00') // TimestampEnforcer: 早于 threshold

    const [targets] = decodeAbiParameters([{ type: 'address[]' }], caveats[4].terms)
    expect(targets).toEqual([PAY_TO])
  })

  it('ERC20PeriodTransfer 只出现在对应链', () => {
    const p = fullPolicy()
    expect(toGatorCaveats(p, 'bsc', 1000).some((c) => c.enforcer === GATOR_ENFORCERS.ERC20PeriodTransfer)).toBe(false)
    const base = toGatorCaveats(p, 'base', 1000)
    expect(base.some((c) => c.enforcer === GATOR_ENFORCERS.ERC20PeriodTransfer)).toBe(true)
    // base 无 allowedTargets 配置 → 不产出 AllowedTargets
    expect(base.some((c) => c.enforcer === GATOR_ENFORCERS.AllowedTargets)).toBe(false)
  })

  it('未配置目标白名单 / 次数 / 到期时不产出对应 caveat', () => {
    const p = normalizeSpendPolicy({ maxPerTxWei: '100', periodLimitWei: '1000', maxCalls: 0 })
    const caveats = toGatorCaveats(p, 'bsc', 1000)
    expect(caveats.map((c) => c.enforcer)).toEqual([GATOR_ENFORCERS.ValueLte, GATOR_ENFORCERS.NativeTokenPeriodTransfer])
  })
})

describe('evaluateSpend — 超限拒绝（跨链聚合）', () => {
  const now = 10_000

  it('额度内放行，并给出跨链剩余额度/次数', () => {
    const d = evaluateSpend(policy(), { chain: 'bsc', target: PAY_TO, amountWei: '800' }, { periodTotalWei: '1000', callCount: 1 }, now)
    expect(d).toMatchObject({ decision: 'allow', code: 'ALLOW', remainingWei: '4000', remainingCalls: 2 })
  })

  it('周期额度按**全部链合计**：别的链已花掉的部分同样占额度', () => {
    const d = evaluateSpend(policy(), { chain: 'base', target: PAY_TO, amountWei: '1000' }, { periodTotalWei: '4500', callCount: 1 }, now)
    expect(d.decision).toBe('deny')
    expect(d.code).toBe('PERIOD_LIMIT')
  })

  it('单笔超限 → PER_TX_LIMIT', () => {
    const d = evaluateSpend(policy(), { chain: 'bsc', target: PAY_TO, amountWei: '1001' }, { periodTotalWei: '0', callCount: 0 }, now)
    expect(d).toMatchObject({ decision: 'deny', code: 'PER_TX_LIMIT' })
  })

  it('目标不在该链白名单 → TARGET_NOT_ALLOWED', () => {
    const d = evaluateSpend(policy(), { chain: 'bsc', target: TOKEN, amountWei: '1' }, { periodTotalWei: '0', callCount: 0 }, now)
    expect(d.code).toBe('TARGET_NOT_ALLOWED')
  })

  it('次数上限 → CALL_LIMIT', () => {
    const d = evaluateSpend(policy(), { chain: 'bsc', target: PAY_TO, amountWei: '1' }, { periodTotalWei: '0', callCount: 3 }, now)
    expect(d.code).toBe('CALL_LIMIT')
  })

  it('超过审批阈值 → needs_approval', () => {
    const p = policy({ approvalAboveWei: '500', maxPerTxWei: '1000', periodLimitWei: '5000' })
    const d = evaluateSpend(p, { chain: 'bsc', target: PAY_TO, amountWei: '600' }, { periodTotalWei: '0', callCount: 0 }, now)
    expect(d).toMatchObject({ decision: 'needs_approval', code: 'APPROVAL_REQUIRED' })
  })

  it('策略过期 / 非法链 / 非法金额 → deny', () => {
    const expired = policy({ validUntil: now })
    expect(evaluateSpend(expired, { chain: 'bsc', target: PAY_TO, amountWei: '1' }, { periodTotalWei: '0', callCount: 0 }, now).code).toBe('POLICY_EXPIRED')
    expect(evaluateSpend(policy(), { chain: 'solana', target: PAY_TO, amountWei: '1' }, { periodTotalWei: '0', callCount: 0 }, now).code).toBe('INVALID_CHAIN')
    expect(evaluateSpend(policy(), { chain: 'bsc', target: PAY_TO, amountWei: '1e3' }, { periodTotalWei: '0', callCount: 0 }, now).code).toBe('INVALID_AMOUNT')
  })
})

describe('authorizeSpend — 平台闸门（DB + 审批）', () => {
  const request = { chain: 'bsc', target: PAY_TO, amountWei: '800', refId: 'task:42', targetAgentId: 7 }

  it('全局开关关闭 → 放行且不查库', async () => {
    cfg.spendPolicyEnabled = false
    const gate = await authorizeSpend(USER, request)
    expect(gate).toMatchObject({ allow: true, code: 'POLICY_DISABLED' })
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('未配置策略 / 策略停用 → 放行（保持既有行为）', async () => {
    mockDb({ policyRow: null })
    expect((await authorizeSpend(USER, request)).code).toBe('POLICY_MISSING')

    queryMock.mockReset()
    mockDb({ policyRow: policyRow(policy(), false) })
    expect((await authorizeSpend(USER, request)).code).toBe('POLICY_DISABLED')
  })

  it('订阅感知：已订阅且 skipWhenSubscribed → 跳过限额', async () => {
    mockDb({ policyRow: policyRow(policy({ maxPerTxWei: '1', periodLimitWei: '1' })) })
    const gate = await authorizeSpend(USER, { ...request, amountWei: '999999' }, { subscribed: true })
    expect(gate).toMatchObject({ allow: true, code: 'SUBSCRIPTION_COVERED' })
  })

  it('超限 → 拒绝，且不会创建审批记录', async () => {
    const onMutation = vi.fn()
    mockDb({ policyRow: policyRow(policy()), onMutation })
    const gate = await authorizeSpend(USER, { ...request, amountWei: '1001' })
    expect(gate).toMatchObject({ allow: false, code: 'PER_TX_LIMIT' })
    expect(onMutation).not.toHaveBeenCalled()
  })

  it('超过审批阈值 → 写入审批队列并返回 approvalId', async () => {
    const onMutation = vi.fn()
    mockDb({
      policyRow: policyRow(policy({ approvalAboveWei: '500' })),
      approval: { id: 91, status: 'pending', consumed_at: null },
      onMutation,
    })
    const gate = await authorizeSpend(USER, { ...request, amountWei: '800' })
    expect(gate).toMatchObject({ allow: false, code: 'APPROVAL_REQUIRED', approvalId: 91 })
    expect(onMutation).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO spend_approvals'))
  })

  it('已审批（approved 未消费）→ 放行并消费一次', async () => {
    const onMutation = vi.fn()
    mockDb({
      policyRow: policyRow(policy({ approvalAboveWei: '500' })),
      approval: { id: 91, status: 'approved', consumed_at: null },
      onMutation,
    })
    const gate = await authorizeSpend(USER, { ...request, amountWei: '800' })
    expect(gate).toMatchObject({ allow: true, code: 'APPROVED_BY_USER' })
    expect(onMutation).toHaveBeenCalledWith(expect.stringContaining('UPDATE spend_approvals'))
  })

  it('已拒绝 → 永久拒绝同一 refId', async () => {
    mockDb({
      policyRow: policyRow(policy()),
      approval: { id: 91, status: 'rejected', consumed_at: null },
    })
    const gate = await authorizeSpend(USER, { ...request, amountWei: '10' })
    expect(gate).toMatchObject({ allow: false, code: 'APPROVAL_REJECTED' })
  })

  it('DB 不可用 → fail-closed（不自动代付）', async () => {
    queryMock.mockRejectedValueOnce(new Error('db down'))
    const gate = await authorizeSpend(USER, request)
    expect(gate).toMatchObject({ allow: false, code: 'POLICY_UNAVAILABLE' })
  })
})

describe('evaluateSpend — ERC-20（USDC）口径', () => {
  const now = 10_000
  const usdcPolicy = () =>
    policy({
      maxPerTxWei: '0',
      periodLimitWei: '0',
      allowedTargets: {},
      tokenCaps: [{ chain: 'base', token: TOKEN, periodAmountWei: '1000000', periodSeconds: 600 }],
    })

  it('额度内放行，剩余额度按代币最小单位计算', () => {
    const d = evaluateSpend(
      usdcPolicy(),
      { chain: 'base', target: PAY_TO, amountWei: '250000', token: TOKEN },
      { periodTotalWei: '250000', callCount: 1 },
      now,
    )
    expect(d).toMatchObject({ decision: 'allow', code: 'ALLOW', remainingWei: '500000' })
  })

  it('该链未授权代币 → TOKEN_NOT_ALLOWED（不是 TARGET_NOT_ALLOWED）', () => {
    const d = evaluateSpend(
      usdcPolicy(),
      { chain: 'bsc', target: PAY_TO, amountWei: '250000', token: TOKEN },
      { periodTotalWei: '0', callCount: 0 },
      now,
    )
    expect(d.code).toBe('TOKEN_NOT_ALLOWED')
  })

  it('单笔超代币上限 → PER_TX_LIMIT；周期累计超限 → TOKEN_PERIOD_LIMIT', () => {
    const single = evaluateSpend(
      usdcPolicy(),
      { chain: 'base', target: PAY_TO, amountWei: '1000001', token: TOKEN },
      { periodTotalWei: '0', callCount: 0 },
      now,
    )
    expect(single.code).toBe('PER_TX_LIMIT')

    const period = evaluateSpend(
      usdcPolicy(),
      { chain: 'base', target: PAY_TO, amountWei: '500000', token: TOKEN },
      { periodTotalWei: '600000', callCount: 1 },
      now,
    )
    expect(period.code).toBe('TOKEN_PERIOD_LIMIT')
  })

  it('代币金额不占用原生币额度（两种精度不可混加）', () => {
    const d = evaluateSpend(
      normalizeSpendPolicy({
        maxPerTxWei: '1',
        periodLimitWei: '1',
        tokenCaps: [{ chain: 'base', token: TOKEN, periodAmountWei: '1000000', periodSeconds: 600 }],
      }),
      { chain: 'base', target: PAY_TO, amountWei: '250000', token: TOKEN },
      { periodTotalWei: '0', callCount: 0 },
      now,
    )
    expect(d.decision).toBe('allow')
  })
})

describe('recordSpendEvent', () => {
  it('按链写入流水（跨链聚合的输入）', async () => {
    mockDb({})
    await recordSpendEvent({ subscriber: USER, chain: 'base', target: PAY_TO, amountWei: '10', refId: 'task:1' })
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO spend_events'), [
      USER,
      'base',
      PAY_TO,
      '10',
      null, // token：原生币流水
      'sessionKey',
      'task:1',
      null, // tx_hash：本次未传（链上凭证确认后再补）
      'allow',
    ])
  })

  it('ERC-20（USDC）流水带 token 列（按币种对账）', async () => {
    mockDb({})
    await recordSpendEvent({
      subscriber: USER,
      chain: 'base',
      target: PAY_TO,
      amountWei: '250000',
      // 大小写混合（EIP-55）→ 落库前归一化为小写。
      token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      refId: 'task:2',
    })
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO spend_events'), [
      USER,
      'base',
      PAY_TO,
      '250000',
      '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      'sessionKey',
      'task:2',
      null,
      'allow',
    ])
  })
})
