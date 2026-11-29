// ---------------------------------------------------------------------------
// Actora Gateway — actora_subscription_subscribe（M8）
// ---------------------------------------------------------------------------
// 订阅必须由订阅者钱包在浏览器里签名（合约 pull + approve），网关无权代签。
// 因此该工具只返回可打开的 authorizeUrl，绝不再返回 `WRITE.` 空壳提示——
// 否则模型会把「拿到指引」当作「订阅已完成」。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getPlanMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: { getPlan: getPlanMock },
}))

import { executeToolCall } from '../src/domains/dev-ecosystem/services/mcp-executor'
import { config } from '../src/config'

const PLAN = {
  planId: 3,
  agentId: 7,
  price: 1_000_000_000_000_000n,
  period: 'month',
  active: true,
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('actora_subscription_subscribe', () => {
  it('返回浏览器订阅链接与计划信息，不宣称已完成订阅', async () => {
    getPlanMock.mockResolvedValueOnce(PLAN)

    const result = (await executeToolCall('actora_subscription_subscribe', { planId: 3, chain: 'bsc' })) as any

    expect(getPlanMock).toHaveBeenCalledWith('bsc', 3)
    expect(result.authorizeUrl).toBe(`${config.oauthIssuer}/marketplace/agent/7?chain=bsc`)
    expect(result.planId).toBe(3)
    expect(result.agentId).toBe(7)
    expect(result.price).toBe('1000000000000000')
    expect(result.period).toBe('month')
    expect(result.retryHint).toContain('actora_subscription_my_list')
    // 不再返回写操作标记 —— 避免客户端把指引当作已执行。
    expect(result._writeOp).toBeUndefined()
  })

  it('按 chain 参数读取对应链上的计划', async () => {
    getPlanMock.mockResolvedValueOnce({ ...PLAN, agentId: 12 })

    const result = (await executeToolCall('actora_subscription_subscribe', { planId: 9, chain: 'base' })) as any

    expect(getPlanMock).toHaveBeenCalledWith('base', 9)
    expect(result.authorizeUrl).toContain('/marketplace/agent/12?chain=base')
  })

  it('计划不存在 → 错误且不给链接', async () => {
    getPlanMock.mockRejectedValueOnce(new Error('revert'))

    const result = (await executeToolCall('actora_subscription_subscribe', { planId: 99, chain: 'bsc' })) as any

    expect(result.error).toContain('Plan 99 not found on BSC')
    expect(result.authorizeUrl).toBeUndefined()
  })

  it('计划已停用 → 错误且不给链接', async () => {
    getPlanMock.mockResolvedValueOnce({ ...PLAN, active: false })

    const result = (await executeToolCall('actora_subscription_subscribe', { planId: 3, chain: 'bsc' })) as any

    expect(result.error).toContain('not active')
    expect(result.authorizeUrl).toBeUndefined()
    expect(getPlanMock).toHaveBeenCalledTimes(1)
  })

  it('planId 非法 → 400 语义错误，不读链', async () => {
    const result = (await executeToolCall('actora_subscription_subscribe', { planId: 'abc', chain: 'bsc' })) as any

    expect(result.error).toContain('planId must be a positive integer')
    expect(getPlanMock).not.toHaveBeenCalled()
  })
})
