// Actora Gateway — 额度账本单测（P2）
// 覆盖：幂等授予、余额、全有或全无扣减、跨行按到期顺序扣减、事务回滚与释放连接。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const clientQueryMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())
const releaseMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: connectMock }),
}))

import { consumeCredits, getCreditBalance, grantCredits } from '../src/services/tenant-credits'

beforeEach(() => {
  queryMock.mockReset()
  clientQueryMock.mockReset()
  connectMock.mockReset()
  releaseMock.mockReset()
  connectMock.mockResolvedValue({ query: clientQueryMock, release: releaseMock })
})

describe('grantCredits', () => {
  it('写入账本并返回 true；units 以字符串传参避免精度问题', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: 1 }] })

    const granted = await grantCredits({
      tenantId: 'tenant-1',
      kind: 'tokens',
      units: 1_000_000,
      intentId: 'intent-1',
    })

    expect(granted).toBe(true)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('ON CONFLICT (intent_id) DO NOTHING')
    expect(params).toEqual(['tenant-1', 'tokens', '1000000', 'pack', 'intent-1', null])
  })

  it('同一 intentId 重复授予返回 false', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    expect(await grantCredits({ tenantId: 'tenant-1', kind: 'x402_settle', units: 500, intentId: 'intent-1' })).toBe(false)
  })

  it('非法 units 直接抛错，不查库', async () => {
    await expect(grantCredits({ tenantId: 'tenant-1', kind: 'tokens', units: 0 })).rejects.toThrow(/positive safe integer/)
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('getCreditBalance', () => {
  it('只统计未过期且有余额的行', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ total: '1234' }] })

    expect(await getCreditBalance('tenant-1', 'x402_settle')).toBe(1234n)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('expires_at IS NULL OR expires_at > NOW()')
    expect(params).toEqual(['tenant-1', 'x402_settle'])
  })

  it('无记录返回 0', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ total: '0' }] })
    expect(await getCreditBalance('tenant-1', 'tokens')).toBe(0n)
  })
})

describe('consumeCredits', () => {
  it('余额不足时不扣减并回滚', async () => {
    clientQueryMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('SELECT id, remaining')) {
        return { rows: [{ id: 1, remaining: '5' }] }
      }
      return { rows: [] }
    })

    expect(await consumeCredits('tenant-1', 'x402_settle', 6)).toBe(false)

    const sqls = clientQueryMock.mock.calls.map(([sql]) => String(sql))
    expect(sqls).toContain('ROLLBACK')
    expect(sqls.some((sql) => sql.startsWith('UPDATE tenant_credits'))).toBe(false)
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })

  it('跨行扣减：先耗尽第一行，再扣第二行', async () => {
    clientQueryMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('SELECT id, remaining')) {
        return {
          rows: [
            { id: 1, remaining: '5' },
            { id: 2, remaining: '10' },
          ],
        }
      }
      return { rows: [] }
    })

    expect(await consumeCredits('tenant-1', 'tokens', 12)).toBe(true)

    const updates = clientQueryMock.mock.calls
      .filter(([sql]) => String(sql).startsWith('UPDATE tenant_credits'))
      .map(([, params]) => params)
    expect(updates).toEqual([
      [1, '5'],
      [2, '7'],
    ])

    const sqls = clientQueryMock.mock.calls.map(([sql]) => String(sql))
    expect(sqls).toContain('COMMIT')
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })

  it('单行足够时只扣一行', async () => {
    clientQueryMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('SELECT id, remaining')) {
        return { rows: [{ id: 9, remaining: '100' }] }
      }
      return { rows: [] }
    })

    expect(await consumeCredits('tenant-1', 'tokens', 40)).toBe(true)

    const updates = clientQueryMock.mock.calls
      .filter(([sql]) => String(sql).startsWith('UPDATE tenant_credits'))
      .map(([, params]) => params)
    expect(updates).toEqual([[9, '40']])
  })

  it('查询失败时回滚并释放连接', async () => {
    clientQueryMock.mockRejectedValueOnce(new Error('db down'))

    await expect(consumeCredits('tenant-1', 'tokens', 1)).rejects.toThrow('db down')
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })
})
