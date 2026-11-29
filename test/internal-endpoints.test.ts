// ---------------------------------------------------------------------------
// 内部端点注册表 ⇄ U3 调用契约的一致性门禁
// ---------------------------------------------------------------------------
// B3：注册表是命名权威（55 条），U3 实际使用 17 条（16 条远端 + 1 条直连
// conversation-service）。U3_ENDPOINTS 只放 16 条远端；直连路径单独导出为
// CONVERSATION_RUN_PATH，避免「17 key 但有 1 条不是远端」的计数歧义。
// 任何一侧改名/删条目都会在这里失败，而不是等到运行时 404。
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest'
import {
  INTERNAL_API_PREFIX,
  INTERNAL_ENDPOINTS,
  getInternalEndpoint,
} from '../src/shared/contracts/internal-endpoints'
import {
  CONVERSATION_RUN_PATH,
  U3_DIRECT_ENDPOINT_COUNT,
  U3_ENDPOINTS,
  U3_REMOTE_ENDPOINT_COUNT,
} from '../src/entries/u3-http-clients/contracts'

const U3_KEYS = Object.keys(U3_ENDPOINTS)
const REGISTRY_BY_ID = new Map(INTERNAL_ENDPOINTS.map((e) => [e.id, e]))

/** U3 仍走模块级已上线端点（不是注册表的逐函数目标路径）的 id。 */
const MODULE_LEVEL = new Set([
  'identityListOwned',
  'identityResolveAccess',
  'identityIsFree',
  'paymentsSubscriptionAccess',
])

describe('internal-endpoints registry ⊇ U3 endpoints', () => {
  it('注册表 55 条（G2×9 / G3×6 / G4×31 / G5×9）', () => {
    expect(INTERNAL_ENDPOINTS).toHaveLength(55)
    const byOwner = INTERNAL_ENDPOINTS.reduce<Record<string, number>>((acc, e) => {
      acc[e.owner] = (acc[e.owner] ?? 0) + 1
      return acc
    }, {})
    expect(byOwner).toEqual({ G2: 9, G3: 6, G4: 31, G5: 9 })
  })

  it('U3 使用 17 条：远端 16 + 直连 conversation-service 1', () => {
    expect(U3_KEYS).toHaveLength(16)
    expect(U3_REMOTE_ENDPOINT_COUNT).toBe(16)
    expect(U3_DIRECT_ENDPOINT_COUNT).toBe(1)
    expect(CONVERSATION_RUN_PATH).toBe('/runs')
    expect(getInternalEndpoint('runtimeConversation').legacyPath).toBe('/runs')
  })

  it('U3 的每个端点 id 都能在注册表中找到', () => {
    const missing = U3_KEYS.filter((id) => !REGISTRY_BY_ID.has(id))
    expect(missing).toEqual([])
  })

  it('U3 按注册表取路径的端点与注册表 path 完全一致', () => {
    for (const id of U3_KEYS) {
      if (MODULE_LEVEL.has(id)) continue
      expect(U3_ENDPOINTS[id as keyof typeof U3_ENDPOINTS]).toBe(getInternalEndpoint(id).path)
    }
  })

  it('注册表 id / (method,path) 唯一、路径带版本前缀、method 合法', () => {
    const ids = INTERNAL_ENDPOINTS.map((e) => e.id)
    // 同路径可同时登记 GET / POST / DELETE（如 tenant/x402-payee），唯一性按方法+路径。
    const methodPaths = INTERNAL_ENDPOINTS.map((e) => `${e.method} ${e.path}`)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(methodPaths).size).toBe(methodPaths.length)
    for (const e of INTERNAL_ENDPOINTS) {
      expect(e.path.startsWith(`${INTERNAL_API_PREFIX}/`)).toBe(true)
      expect(['GET', 'POST', 'DELETE']).toContain(e.method)
      expect(['required', 'read-only', 'derived', 'none']).toContain(e.idempotency)
      expect(e.timeoutMs).toBeGreaterThan(0)
    }
  })

  it('未知 id 立即抛错（防止手抄路径绕过注册表）', () => {
    expect(() => getInternalEndpoint('not-an-endpoint')).toThrow(/unknown endpoint id/)
  })
})
