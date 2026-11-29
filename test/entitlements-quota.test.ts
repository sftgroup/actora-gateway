// ---------------------------------------------------------------------------
// Actora Gateway — 调用权次数配额 + 免费额度自动发放（078）
// ---------------------------------------------------------------------------
// 覆盖：
//   · 发放落 quota；判权要求 used < quota；
//   · 消耗是原子自增，未设配额 / 已用尽时不扣减（返回 false）；
//   · 免费额度只发一次（ON CONFLICT DO NOTHING）；
//   · 自动发放读 G4 只读副本 `rm_agent_specs.card.freeQuota`，副本缺失 / 非法时完全无副作用；
//   · Admin 发放接受 quota，非法值 400。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const specMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('../src/services/free-quota-rm', () => ({ getSpecCardForQuota: specMock }))

import {
  clearEntitlementCache,
  consumeEntitlement,
  grantEntitlement,
  grantFreeQuotaOnce,
  hasActiveEntitlement,
} from '../src/services/entitlements'
import {
  tryAutoGrantFreeQuota,
  declaredFreeQuota,
  AUTO_FREE_QUOTA_REFERENCE,
} from '../src/services/free-quota'
import { adminAuth } from '../src/middleware/adminAuth'
import entitlementsRouter from '../src/routes/admin-entitlements'

beforeEach(() => {
  queryMock.mockReset()
  specMock.mockReset()
  clearEntitlementCache()
  queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
})

describe('grantEntitlement — 写入配额', () => {
  it('quota 落库，重复发放只更新 quota 不重置 used', async () => {
    await grantEntitlement({ agentId: -2, subject: '0xABC', source: 'free_quota', quota: 10 })

    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('quota')
    expect(sql).toContain('ON CONFLICT')
    expect(sql).not.toContain('used = 0')
    expect(params[0]).toBe('central')
    expect(params[1]).toBe(-2)
    expect(params[2]).toBe('0xabc')
    expect(params[6]).toBe(10)
  })

  it('不传 quota → NULL（不限次）', async () => {
    await grantEntitlement({ agentId: 7, chain: 'bsc', subject: '0xabc', source: 'manual' })
    const [, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(params[6]).toBeNull()
  })
})

describe('hasActiveEntitlement — 用尽即失效', () => {
  it('查询条件包含 used < quota', async () => {
    queryMock.mockResolvedValue({ rows: [{ '?column?': 1 }] })
    const ok = await hasActiveEntitlement('0xabc', 7, 'bsc')

    expect(ok).toBe(true)
    const [sql] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('(quota IS NULL OR used < quota)')
  })
})

describe('consumeEntitlement — 原子扣减', () => {
  it('命中则 used + 1 并返回 true', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 'e1' }] })
    const consumed = await consumeEntitlement('0xABC', 7, 'bsc')

    expect(consumed).toBe(true)
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('SET used = used + 1')
    expect(sql).toContain('quota IS NOT NULL AND used < quota')
    expect(params).toEqual(['bsc', 7, '0xabc'])
  })

  it('没有可扣减的行 → false（不限次 / 已用尽 / 无授权）', async () => {
    const consumed = await consumeEntitlement('0xabc', 7, 'bsc')
    expect(consumed).toBe(false)
  })

  it('空主体 / unknown → 不查库', async () => {
    expect(await consumeEntitlement('', 7)).toBe(false)
    expect(await consumeEntitlement('unknown', 7)).toBe(false)
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('grantFreeQuotaOnce — 只发一次', () => {
  it('首次插入返回 true，source 固定 free_quota', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 'e1' }] })
    const granted = await grantFreeQuotaOnce({ agentId: 7, chain: 'bsc', subject: '0xabc', quota: 5, reference: 'auto-free' })

    expect(granted).toBe(true)
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('ON CONFLICT')
    expect(sql).toContain('DO NOTHING')
    expect(params).toEqual(['bsc', 7, '0xabc', 'auto-free', null, 5, '{}'])
  })

  it('冲突（已发过）返回 false', async () => {
    const granted = await grantFreeQuotaOnce({ agentId: 7, subject: '0xabc', quota: 5, reference: 'auto-free' })
    expect(granted).toBe(false)
  })

  it('非法配额不发', async () => {
    expect(await grantFreeQuotaOnce({ agentId: 7, subject: '0xabc', quota: 0, reference: 'x' })).toBe(false)
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('declaredFreeQuota — 读 G4 只读副本 rm_agent_specs', () => {
  it('副本行 freeQuota=3 → 3', async () => {
    specMock.mockResolvedValue({ card: { freeQuota: 3 }, specVersion: '1.0' })
    expect(await declaredFreeQuota('bsc', 7)).toBe(3)
    expect(specMock).toHaveBeenCalledWith('bsc', 7)
  })

  it('freeQuota=0 / 字符串 / 缺失 → null', async () => {
    for (const card of [{ freeQuota: 0 }, { freeQuota: 'abc' }, {}]) {
      specMock.mockResolvedValue({ card, specVersion: '1.0' })
      expect(await declaredFreeQuota('bsc', 7)).toBeNull()
    }
  })

  it('无副本行 → null（fail-closed，不回源）', async () => {
    specMock.mockResolvedValue(null)
    expect(await declaredFreeQuota('bsc', 7)).toBeNull()
  })
})

describe('tryAutoGrantFreeQuota — 读 G4 只读副本', () => {
  it('未声明 / 无副本 → false 且不写库', async () => {
    specMock.mockResolvedValue({ card: {}, specVersion: '1.0' })
    expect(await tryAutoGrantFreeQuota('0xabc', 7, 'bsc')).toBe(false)

    specMock.mockResolvedValue(null)
    expect(await tryAutoGrantFreeQuota('0xabc', 7, 'bsc')).toBe(false)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('声明 freeQuota → 用固定 reference 发放', async () => {
    specMock.mockResolvedValue({ card: { freeQuota: 3 }, specVersion: '1.0' })
    queryMock.mockResolvedValue({ rows: [{ id: 'e1' }] })

    expect(await tryAutoGrantFreeQuota('0xABC', 7, 'bsc')).toBe(true)
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain("'free_quota'")
    expect(params[3]).toBe(AUTO_FREE_QUOTA_REFERENCE)
    expect(params[5]).toBe(3)
  })

  it('非法值（0 / 负数 / 字符串）不触发发放', async () => {
    for (const v of [0, -1, 'many']) {
      specMock.mockResolvedValue({ card: { freeQuota: v }, specVersion: '1.0' })
      expect(await tryAutoGrantFreeQuota('0xabc', 7, 'bsc')).toBe(false)
    }
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/admin/entitlements — quota 校验', () => {
  const ADMIN_KEY = 'test-admin-key'
  const app = express()
  app.use(express.json())
  app.use('/api/v1/admin', adminAuth, entitlementsRouter)

  beforeEach(() => {
    process.env.ADMIN_KEY = ADMIN_KEY
  })

  it('quota 非法 → 400 INVALID_QUOTA', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set('X-Admin-Key', ADMIN_KEY)
      .send({ agentId: 7, source: 'free_quota', subject: '0xabc', quota: -5 })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_QUOTA')
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('quota 合法 → 落库', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set('X-Admin-Key', ADMIN_KEY)
      .send({ agentId: 7, chain: 'bsc', source: 'free_quota', subject: '0xabc', quota: 20 })

    expect(res.status).toBe(200)
    const [, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(params[6]).toBe(20)
  })
})
