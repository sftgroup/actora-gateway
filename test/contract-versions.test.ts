// ---------------------------------------------------------------------------
// 契约版本登记表（P5-3 signed）⇄ 注册表 / U3 消费集合 的一致性门禁
// ---------------------------------------------------------------------------
// 锁死 58 条口径（3 模块级 + 55 注册表）、版本锚点 2026-11-23、兼容窗口，
// 并校验「按 (method,path) 物理去重 57」「U3 消费集合 ⊆ 登记表」
// 「per-id 兼容策略」「subscription-access 别名」「tenant errorCodes 与实现一致」。
// 后续任一侧增删条目/改版本都会在这里失败，避免仅靠人眼发现漂移。
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest'
import {
  CONTRACT_COMPAT_MIN_RELEASE_WINDOWS,
  CONTRACT_COMPAT_WINDOW_DAYS,
  CONTRACT_VERSION,
  CONTRACT_VERSION_REGISTRY,
  CONTRACT_VERSION_REGISTRY_COUNT,
  CONTRACT_SCOPE_COUNTS,
  getEndpointContract,
  PHYSICAL_ENDPOINT_COUNT,
} from '../src/shared/contracts/contract-versions'
import { U3_ENDPOINTS } from '../src/entries/u3-http-clients/contracts'

const BY_ID = new Map(CONTRACT_VERSION_REGISTRY.map((c) => [c.id, c]))

describe('契约版本登记表（P5-3 signed）', () => {
  it('58 条 = 模块级 3 + 注册表 55', () => {
    expect(CONTRACT_VERSION_REGISTRY).toHaveLength(58)
    expect(CONTRACT_VERSION_REGISTRY_COUNT).toEqual({ module: 3, registry: 55, total: 58 })
  })

  it('版本锚点 2026-11-23，全量 signed，兼容窗口 ≥14 天 / ≥2 窗口', () => {
    expect(CONTRACT_VERSION).toBe('2026-11-23')
    expect(CONTRACT_COMPAT_WINDOW_DAYS).toBeGreaterThanOrEqual(14)
    expect(CONTRACT_COMPAT_MIN_RELEASE_WINDOWS).toBeGreaterThanOrEqual(2)
    for (const c of CONTRACT_VERSION_REGISTRY) {
      expect(c.version).toBe(CONTRACT_VERSION)
      expect(c.status).toBe('signed')
      expect(c.compatWindowDays).toBe(CONTRACT_COMPAT_WINDOW_DAYS)
    }
  })

  it('id 唯一；按 (method,path) 去重为 57（subscription-access 同路径双登记）', () => {
    const ids = CONTRACT_VERSION_REGISTRY.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)

    const methodPaths = new Set(CONTRACT_VERSION_REGISTRY.map((c) => `${c.method} ${c.path}`))
    expect(methodPaths.size).toBe(57)
    expect(PHYSICAL_ENDPOINT_COUNT).toBe(57)
    // 去重差额恰为 1：moduleSubscriptionAccess 与 paymentsSubscriptionAccess 共享实路径。
    expect(methodPaths.size).toBe(CONTRACT_VERSION_REGISTRY.length - 1)

    const dupes = CONTRACT_VERSION_REGISTRY.filter(
      (c) => `${c.method} ${c.path}` === 'POST /internal/v1/subscription-access',
    )
      .map((c) => c.id)
      .sort()
    expect(dupes).toEqual(['moduleSubscriptionAccess', 'paymentsSubscriptionAccess'])
  })

  it('别名仅指向主登记：paymentsSubscriptionAccess → moduleSubscriptionAccess', () => {
    const alias = getEndpointContract('paymentsSubscriptionAccess')
    expect(alias.aliasOf).toBe('moduleSubscriptionAccess')
    expect(alias.kind).toBe('registry')

    const primary = getEndpointContract('moduleSubscriptionAccess')
    expect(primary.aliasOf).toBeUndefined()
    expect(primary.kind).toBe('module')
    expect(`${alias.method} ${alias.path}`).toBe(`${primary.method} ${primary.path}`)

    // 除该别名外，其余端点不得带 aliasOf。
    const aliased = CONTRACT_VERSION_REGISTRY.filter((c) => c.aliasOf !== undefined).map((c) => c.id)
    expect(aliased).toEqual(['paymentsSubscriptionAccess'])
  })

  it('同 (method,path) 的登记项版本唯一', () => {
    const byPath = new Map<string, Set<string>>()
    for (const c of CONTRACT_VERSION_REGISTRY) {
      const k = `${c.method} ${c.path}`
      if (!byPath.has(k)) byPath.set(k, new Set())
      byPath.get(k)!.add(c.version)
    }
    for (const versions of byPath.values()) expect(versions.size).toBe(1)
  })

  it('per-id 兼容策略：expand-contract 恰 10 条、module-endpoint 注册表 4 条，其余 dual-path', () => {
    const expand = CONTRACT_VERSION_REGISTRY.filter((c) => c.compatStrategy === 'expand-contract')
      .map((c) => c.id)
      .sort()
    expect(expand).toEqual(
      [
        'creditsConsumeOverflow',
        'payBindTenantPlan',
        'payEntitlementConsume',
        'paymentsX402Settle',
        'receiptsIssue',
        'runtimeBillTokens',
        'tenantX402PayeeChallenge',
        'tenantX402PayeeRegister',
        'tenantX402PayeeRevoke',
        'trustX402Receipt',
      ].sort(),
    )

    const registryModuleEndpoint = CONTRACT_VERSION_REGISTRY.filter(
      (c) => c.kind === 'registry' && c.compatStrategy === 'module-endpoint',
    )
      .map((c) => c.id)
      .sort()
    expect(registryModuleEndpoint).toEqual(
      ['identityListOwned', 'identityResolveAccess', 'identityIsFree', 'paymentsSubscriptionAccess'].sort(),
    )

    for (const c of CONTRACT_VERSION_REGISTRY) {
      if (c.kind === 'module') continue
      if (expand.includes(c.id) || registryModuleEndpoint.includes(c.id)) continue
      expect(c.compatStrategy).toBe('dual-path')
    }
  })

  it('范围 scope：cross-unit 42 / intra-unit 14 / planned 2；consumers 非空当且仅当 cross-unit', () => {
    expect(CONTRACT_SCOPE_COUNTS).toEqual({ crossUnit: 42, intraUnit: 14, planned: 2 })
    for (const c of CONTRACT_VERSION_REGISTRY) {
      if (c.scope === 'cross-unit') {
        expect(c.consumers).not.toBeNull()
        expect(c.consumers!.length).toBeGreaterThan(0)
        expect(c.consumerTBD).toBe(false)
      } else {
        // 单元内 / 登记未实现：无远端消费方，置 []（非 null，G5 会签），仅 planned 置 consumerTBD。
        expect(c.consumers).toEqual([])
        expect(c.consumerTBD).toBe(c.scope === 'planned')
      }
    }
    const planned = CONTRACT_VERSION_REGISTRY.filter((c) => c.scope === 'planned')
      .map((c) => c.id)
      .sort()
    expect(planned).toEqual(['adminPartners', 'adminRuns'])
  })

  it('U3 消费集合（16 远端 + 1 直连）⊆ 登记表', () => {
    const u3Ids = [...Object.keys(U3_ENDPOINTS), 'runtimeConversation']
    expect(u3Ids).toHaveLength(17)
    expect(u3Ids.filter((id) => !BY_ID.has(id))).toEqual([])
    for (const id of u3Ids) expect(getEndpointContract(id).consumers).toContain('U3')
  })

  it('3 个模块级端点齐全且为 module-endpoint 策略 / U3 消费 / 信封不变量', () => {
    for (const id of ['moduleAgentAccess', 'moduleSubscriptionAccess', 'moduleFreeAgent']) {
      const c = getEndpointContract(id)
      expect(c.kind).toBe('module')
      expect(c.compatStrategy).toBe('module-endpoint')
      expect(c.consumers).toEqual(['U3'])
      expect(c.moduleEnvelope).toBeDefined()
      expect(c.moduleEnvelope!.failureCodes).toEqual([400, 401, 404, 503])
      expect(c.moduleEnvelope!.no403).toBe(true)
      expect(c.moduleEnvelope!.additiveFields).toEqual(['error', 'etag', 'updatedAt'])
    }
  })

  it('tenant 6 条 errorCodes 与实现一致（锁定 G2 阻塞项）', () => {
    expect(getEndpointContract('tenantCredits').errorCodes).toEqual(['MISSING_TENANT_ID', 'INTERNAL'])
    expect(getEndpointContract('tenantX402Payee').errorCodes).toEqual(['MISSING_TENANT_ID', 'INTERNAL'])
    expect(getEndpointContract('tenantX402SettlementQuota').errorCodes).toEqual([
      'MISSING_TENANT_ID',
      'INTERNAL',
    ])
    expect(getEndpointContract('tenantX402PayeeChallenge').errorCodes).toEqual([
      'MISSING_TENANT_ID',
      'INVALID_PAYEE_ADDRESS',
      'KEEL_ERROR',
      'INTERNAL',
    ])
    expect(getEndpointContract('tenantX402PayeeRegister').errorCodes).toEqual([
      'MISSING_TENANT_ID',
      'INVALID_PAYEE_ADDRESS',
      'INVALID_CHALLENGE',
      'KEEL_ERROR',
      'INTERNAL',
    ])
    expect(getEndpointContract('tenantX402PayeeRevoke').errorCodes).toEqual([
      'MISSING_TENANT_ID',
      'INTERNAL',
    ])
    // tenantX402Payee 无 NOT_FOUND（未配置返回 200 空态）。
    expect(getEndpointContract('tenantX402Payee').errorCodes).not.toContain('NOT_FOUND')
  })

  it('未知 id 抛错', () => {
    expect(() => getEndpointContract('not-an-endpoint')).toThrow(/unknown endpoint id/)
  })
})
