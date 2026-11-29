// P5-1（方案甲）组合根守护测试。
// 覆盖删除条件：① 18 项不残留 bind/import；② 3 项仅回滚态 bind 且先于守护启动；
// ③ 回滚闭包间接读取（entitlement / subscriptionAccess / paymentAccess）绑定后
//    判权可放行、回执 rail 非 none（防静默降级回归）；
// ④ 生产态未绑定端口 fail-closed 抛错（G3 终审建议的负向用例）；
// ⑤ entitlement 命中时 rail 优先取 entitlement、agentAccess.resolve 经端口放行（G2 终审补充）。
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: vi.fn(async () => ({ rows: [] })) }),
  closePool: vi.fn(),
}))

import {
  agentAccessPort,
  agentPayGatePort,
  bindAgentAccessPort,
  bindEntitlementPort,
  bindPaymentAccessPort,
  bindSubscriptionAccessPort,
} from '../src/shared/contracts'
import { agentAccessPort as agentAccessImpl } from '../src/services/agent-access'
import { resolveReceiptRail } from '../src/services/receipts'
import { hasSubscriptionAccess } from '../src/services/subscription-access'
import type {
  EntitlementPort,
  PaymentAccessPort,
  SubscriptionAccessPort,
} from '../src/shared/contracts/domain-ports'

const REMOVED_BINDS = [
  'bindAgentPayeePort',
  'bindAgentAuthorizationPort',
  'bindTokenBillingPort',
  'bindTenantQuotaPort',
  'bindKeelGatePort',
  'bindAgentPayGatePort',
  'bindFreeQuotaPort',
  'bindTenantPayeePort',
  'bindSubscriptionQuotePort',
  'bindWebhooksPort',
  'bindAgentReputationPort',
  'bindFiatWebhookPort',
  'bindTenantAlertsPort',
  'bindClaimCodesPort',
  'bindPaymentsBridgePort',
  'bindPaymentSettlementsPort',
  'bindUsagePort',
  'bindAgentOwnerLlmPort',
]

const RETAINED_BINDS = [
  'bindAgentAccessPort',
  'bindDelegationAccessPort',
  'bindA2APaymentLogPort',
  'bindReceiptsPort',
  'bindReputationChainPort',
]

const ROLLBACK_ONLY_BINDS = [
  'bindEntitlementPort',
  'bindPaymentAccessPort',
  'bindSubscriptionAccessPort',
]

describe('P5-1 组合根装配（静态）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8')
  // 行首锚定：只匹配「调用语句」，避免被注释/字符串中的名字误满足或误伤。
  const calledAtLineStart = (bind: string) => new RegExp(`^[ \\t]*${bind}\\(`, 'm')

  it('18 项已随会签删除（无 bind、无实现 import）', () => {
    const removedImpls = REMOVED_BINDS.map((b) =>
      b.replace(/^bind/, '').replace(/Port$/, '').replace(/^[A-Z]/, (c) => c.toLowerCase()),
    )
    for (const bind of REMOVED_BINDS) {
      expect(src).not.toMatch(calledAtLineStart(bind))
    }
    for (const impl of removedImpls) {
      expect(src).not.toMatch(new RegExp(`^[ \\t]*import \\{ ${impl}Port \\} from`, 'm'))
    }
  })

  it('5 项常驻绑定保留', () => {
    for (const bind of RETAINED_BINDS) expect(src).toMatch(calledAtLineStart(bind))
  })

  it('3 项仅回滚态绑定，且位于守护进程启动之前', () => {
    const branch = src.indexOf('if (u2WorkersExternal)')
    const elseIdx = src.indexOf('} else {', branch)
    const daemonIdx = src.indexOf('startBackgroundJobs()', elseIdx)
    expect(branch).toBeGreaterThan(-1)
    expect(elseIdx).toBeGreaterThan(branch)
    expect(daemonIdx).toBeGreaterThan(elseIdx)
    for (const bind of ROLLBACK_ONLY_BINDS) {
      const idx = src.indexOf(`${bind}(`, elseIdx)
      expect(idx).toBeGreaterThan(elseIdx)
      expect(idx).toBeLessThan(daemonIdx)
    }
  })
})

describe('P5-1 回滚闭包功能断言', () => {
  it('生产态未绑定端口 fail-closed（不静默降级）', () => {
    // agentPayGate 属删除清单 18 项：U0 生产态不装配，必须抛错而非返回默认值。
    expect(() => agentPayGatePort()).toThrow('AgentPayGatePort 未绑定')
  })

  it('回执 rail 非 none（subscription 通道可解析）', async () => {
    bindEntitlementPort({
      hasActive: async () => false,
      consume: async () => false,
    } satisfies EntitlementPort)
    bindSubscriptionAccessPort({
      hasSubscriptionAccess: async () => true,
    } satisfies SubscriptionAccessPort)

    await expect(resolveReceiptRail('0xrail', 'bsc', -1)).resolves.toBe('subscription')
  })

  it('订阅判权经 paymentAccess 端口放行（非静默拒绝）', async () => {
    bindPaymentAccessPort({
      resolveAccess: async () => true,
    } satisfies PaymentAccessPort)

    await expect(hasSubscriptionAccess('0xjudge', 65, 'bsc')).resolves.toBe(true)
  })

  it('entitlement 命中时 rail 优先取 entitlement（先于 subscription）', async () => {
    bindEntitlementPort({
      hasActive: async () => true,
      consume: async () => false,
    } satisfies EntitlementPort)
    // subscription 也放行，用于证明判定顺序为 entitlement → subscription。
    bindSubscriptionAccessPort({
      hasSubscriptionAccess: async () => true,
    } satisfies SubscriptionAccessPort)

    await expect(resolveReceiptRail('0xrail2', 'bsc', -1)).resolves.toBe('entitlement')
  })

  it('agentAccessPort().resolve() 经 entitlement 端口对权益主体放行', async () => {
    bindAgentAccessPort(agentAccessImpl)
    bindEntitlementPort({
      hasActive: async () => true,
      consume: async () => false,
    } satisfies EntitlementPort)
    bindSubscriptionAccessPort({
      hasSubscriptionAccess: async () => false,
    } satisfies SubscriptionAccessPort)

    await expect(agentAccessPort().resolve('0xsub2', -1, 'bsc')).resolves.toEqual({
      chain: 'bsc',
      granted: true,
    })
  })
})
