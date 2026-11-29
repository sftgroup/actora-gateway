// ---------------------------------------------------------------------------
// Actora Gateway — 用户级告警投递单测（2026-11-16）
// 覆盖：按 tenant 解析 owner / 仅投递给本人订阅 / 5 分钟去重 / 静默降级。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const dispatchMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/webhooks', () => ({ dispatchEvent: dispatchMock }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { notifyTenant, resetUserAlertDedupe } from '../src/services/user-alerts'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OWNER = '0x1111111111111111111111111111111111111111'

beforeEach(() => {
  queryMock.mockReset()
  dispatchMock.mockReset().mockResolvedValue(1)
  resetUserAlertDedupe()
})

describe('notifyTenant', () => {
  it('解析租户 owner 后只投递给本人订阅，并附带 tenantId', async () => {
    queryMock.mockResolvedValue({ rows: [{ wallet_address: OWNER }] })

    await notifyTenant(TENANT, 'order.grant_failed', { intentId: 'pack-1' }, 'grant_failed:pack-1')

    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('FROM tenants'), [TENANT])
    expect(dispatchMock).toHaveBeenCalledWith(
      'order.grant_failed',
      { intentId: 'pack-1', tenantId: TENANT },
      { owner: OWNER },
    )
  })

  it('同一 owner + dedupeKey 在窗口内只投递一次', async () => {
    queryMock.mockResolvedValue({ rows: [{ wallet_address: OWNER }] })

    await notifyTenant(TENANT, 'x402.loop_detected', { n: 1 }, 'loop:t:a')
    await notifyTenant(TENANT, 'x402.loop_detected', { n: 2 }, 'loop:t:a')
    await notifyTenant(TENANT, 'x402.loop_detected', { n: 3 }, 'loop:t:b')

    expect(dispatchMock).toHaveBeenCalledTimes(2)
  })

  it('tenantId 为空 / 租户不存在 → 静默跳过', async () => {
    await notifyTenant(null, 'x402.commit_failed', { txHash: '0x1' })
    expect(queryMock).not.toHaveBeenCalled()

    queryMock.mockResolvedValue({ rows: [] })
    await notifyTenant(TENANT, 'x402.commit_failed', { txHash: '0x1' })
    expect(dispatchMock).not.toHaveBeenCalled()
  })

  it('查租户失败 → 不抛错（告警永不阻断主流程）', async () => {
    queryMock.mockRejectedValue(new Error('db down'))

    await expect(
      notifyTenant(TENANT, 'order.grant_failed', { intentId: 'p1' }),
    ).resolves.toBeUndefined()
    expect(dispatchMock).not.toHaveBeenCalled()
  })
})
