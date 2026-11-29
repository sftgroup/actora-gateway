// ---------------------------------------------------------------------------
// Actora Gateway — 调用权消耗幂等台账（P6-2 G-7）
// ---------------------------------------------------------------------------
// 覆盖：
//   · 首次 consume(refId)：台账 INSERT → used+1 → 台账 consumed=TRUE，同事务 COMMIT；
//   · 同 refId 重放：INSERT ... ON CONFLICT DO NOTHING 无返回 → 读首次结果，
//     不再 UPDATE entitlements（不双扣），ROLLBACK；
//   · 首次未扣减（无可用配额）→ consumed=false，重放读取同一 false；
//   · DB 错误 → 向上抛出（供端点 503 fail-closed），且 ROLLBACK、不 COMMIT；
//   · 不带 refId 的旧路径不开启事务（向后兼容）。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

const db = vi.hoisted(() => ({
  ledgerInsert: { rows: [] as unknown[] },
  updateEntitlements: { rows: [] as unknown[] },
  selectConsumed: { rows: [] as unknown[] },
  failOn: '' as '' | 'INSERT' | 'UPDATE' | 'SELECT',
  events: [] as string[],
}))

vi.mock('../src/lib/db', () => {
  const client = {
    query: async (sql: string) => {
      if (/\bBEGIN\b/.test(sql)) {
        db.events.push('BEGIN')
        return { rows: [] }
      }
      if (/^\s*COMMIT/i.test(sql)) {
        db.events.push('COMMIT')
        return { rows: [] }
      }
      if (/^\s*ROLLBACK/i.test(sql)) {
        db.events.push('ROLLBACK')
        return { rows: [] }
      }
      if (sql.includes('INSERT INTO entitlement_consumptions')) {
        db.events.push('INSERT')
        if (db.failOn === 'INSERT') throw new Error('db down')
        return db.ledgerInsert
      }
      if (sql.includes('SELECT consumed FROM entitlement_consumptions')) {
        db.events.push('SELECT')
        if (db.failOn === 'SELECT') throw new Error('db down')
        return db.selectConsumed
      }
      if (sql.includes('UPDATE entitlements')) {
        db.events.push('UPDATE_ENT')
        if (db.failOn === 'UPDATE') throw new Error('db down')
        return db.updateEntitlements
      }
      if (sql.includes('UPDATE entitlement_consumptions')) {
        db.events.push('UPDATE_LEDGER')
        return { rows: [] }
      }
      return { rows: [] }
    },
    release: () => db.events.push('RELEASE'),
  }
  return {
    getPool: () => ({
      // 旧路径（无 refId）走这里；本测试断言它不被事务路径使用。
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: async () => client,
    }),
  }
})

import { consumeEntitlement, clearEntitlementCache } from '../src/services/entitlements'

beforeEach(() => {
  db.events.length = 0
  db.failOn = ''
  db.ledgerInsert = { rows: [] }
  db.updateEntitlements = { rows: [] }
  db.selectConsumed = { rows: [] }
  clearEntitlementCache()
})

describe('consumeEntitlement(refId) — 幂等台账', () => {
  it('首次：台账 INSERT + used+1 + 台账置 consumed，同事务 COMMIT', async () => {
    db.ledgerInsert = { rows: [{ run_id: 'run-1' }] }
    db.updateEntitlements = { rows: [{ id: 'e1' }] }

    const ok = await consumeEntitlement('0xABC', 7, 'bsc', 'run-1')
    expect(ok).toBe(true)
    expect(db.events).toEqual(['BEGIN', 'INSERT', 'UPDATE_ENT', 'UPDATE_LEDGER', 'COMMIT', 'RELEASE'])
  })

  it('同 refId 重放：不双扣，读取首次结果后 ROLLBACK', async () => {
    db.ledgerInsert = { rows: [] } // ON CONFLICT DO NOTHING
    db.selectConsumed = { rows: [{ consumed: true }] }

    const ok = await consumeEntitlement('0xabc', 7, 'bsc', 'run-1')
    expect(ok).toBe(true)
    expect(db.events).toContain('ROLLBACK')
    expect(db.events).not.toContain('UPDATE_ENT') // 关键：重放不再 used+1
    expect(db.events).not.toContain('COMMIT')
  })

  it('首次未扣减（无可用配额）→ false，重放读取同一 false', async () => {
    db.ledgerInsert = { rows: [{ run_id: 'run-2' }] }
    db.updateEntitlements = { rows: [] }
    expect(await consumeEntitlement('0xabc', 7, 'bsc', 'run-2')).toBe(false)

    db.events.length = 0
    db.ledgerInsert = { rows: [] }
    db.selectConsumed = { rows: [{ consumed: false }] }
    expect(await consumeEntitlement('0xabc', 7, 'bsc', 'run-2')).toBe(false)
    expect(db.events).not.toContain('UPDATE_ENT')
  })

  it('DB 错误 → 向上抛出（供 503 fail-closed），ROLLBACK 且不 COMMIT', async () => {
    db.ledgerInsert = { rows: [{ run_id: 'run-3' }] }
    db.failOn = 'UPDATE'

    await expect(consumeEntitlement('0xabc', 7, 'bsc', 'run-3')).rejects.toThrow('db down')
    expect(db.events).toContain('ROLLBACK')
    expect(db.events).not.toContain('COMMIT')
  })

  it('空主体 / unknown → false，不开启事务', async () => {
    expect(await consumeEntitlement('', 7, 'bsc', 'run-4')).toBe(false)
    expect(await consumeEntitlement('unknown', 7, 'bsc', 'run-4')).toBe(false)
    expect(db.events).toEqual([])
  })
})

describe('consumeEntitlement() — 无 refId 旧路径向后兼容', () => {
  it('不开启事务（走 pool.query，非 connect）', async () => {
    const ok = await consumeEntitlement('0xabc', 7, 'bsc')
    expect(ok).toBe(false) // mock pool.query 返回空行
    expect(db.events).toEqual([])
  })
})
