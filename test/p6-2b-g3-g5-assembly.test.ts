// P6-2b 组合根装配测试（g3 / g5 拆分）。
// 覆盖门禁：
//   ① 各 bind* 按 §2.3 端口矩阵处置（进程内 vs 远程），且不残留 U2 全量绑定；
//   ② 远程端口经 entries/{g3,g5}-http-clients 适配（不在进程内 import Owner 实现）；
//   ③ 绑定先于路由挂载（挂载前完成装配，fail-closed）；
//   ④ g3/g5 路由归属拆分正确（a2a → G3；receipts/webhooks → G5）；
//   ⑤ 守护按组拆分（G3: a2a-worker/schedule-daemon；G5: webhooks/reputation×3）；
//   ⑥ 未绑定端口 fail-closed 抛错（负向用例）。
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: vi.fn(async () => ({ rows: [] })) }),
  closePool: vi.fn(),
}))

import {
  agentPayeePort,
  agentPayGatePort,
  freeQuotaPort,
  paymentAccessPort,
  tenantPayeePort,
  subscriptionQuotePort,
  webhooksPort,
} from '../src/shared/contracts'

const g3App = fs.readFileSync(path.join(__dirname, '../src/entries/g3-app.ts'), 'utf8')
const g5App = fs.readFileSync(path.join(__dirname, '../src/entries/g5-app.ts'), 'utf8')
const g3Jobs = fs.readFileSync(path.join(__dirname, '../src/entries/g3-jobs.ts'), 'utf8')
const g5Jobs = fs.readFileSync(path.join(__dirname, '../src/entries/g5-jobs.ts'), 'utf8')

const calledAtLineStart = (src: string, bind: string) =>
  new RegExp(`^[ \\t]*${bind}\\(`, 'm').test(src)

// ── §2.3 端口矩阵（26 个 bind* 两组处置）────────────────────────────────────
const G3_INPROCESS_BINDS = ['bindUsagePort', 'bindAgentOwnerLlmPort']
const G3_REMOTE_BINDS = [
  'bindAgentAccessPort',
  'bindAgentAuthorizationPort',
  'bindTokenBillingPort',
  'bindTenantQuotaPort',
  'bindEntitlementPort',
  'bindA2APaymentLogPort',
  'bindDelegationAccessPort',
  'bindKeelGatePort',
  'bindReceiptsPort',
  'bindReputationChainPort',
]
const G3_UNBOUND_BINDS = [
  'bindAgentPayeePort',
  'bindAgentPayGatePort',
  'bindFreeQuotaPort',
  'bindPaymentAccessPort',
  'bindTenantPayeePort',
  'bindSubscriptionQuotePort',
  'bindWebhooksPort',
  'bindAgentReputationPort',
  'bindFiatWebhookPort',
  'bindTenantAlertsPort',
  'bindSubscriptionAccessPort',
  'bindClaimCodesPort',
  'bindPaymentsBridgePort',
  'bindPaymentSettlementsPort',
]

const G5_INPROCESS_BINDS = [
  'bindReceiptsPort',
  'bindReputationChainPort',
  'bindWebhooksPort',
  'bindAgentReputationPort',
  'bindFiatWebhookPort',
  'bindTenantAlertsPort',
]
const G5_REMOTE_BINDS = [
  'bindSubscriptionAccessPort',
  'bindClaimCodesPort',
  'bindPaymentsBridgePort',
  'bindPaymentSettlementsPort',
  'bindEntitlementPort',
]
const G5_UNBOUND_BINDS = [
  'bindAgentPayeePort',
  'bindAgentAccessPort',
  'bindAgentAuthorizationPort',
  'bindTokenBillingPort',
  'bindTenantQuotaPort',
  'bindA2APaymentLogPort',
  'bindDelegationAccessPort',
  'bindKeelGatePort',
  'bindAgentPayGatePort',
  'bindFreeQuotaPort',
  'bindPaymentAccessPort',
  'bindTenantPayeePort',
  'bindSubscriptionQuotePort',
  'bindUsagePort',
  'bindAgentOwnerLlmPort',
]

describe('P6-2b G3 组合根装配（静态）', () => {
  it('进程内绑 usage / agentOwnerLlm', () => {
    for (const b of G3_INPROCESS_BINDS) expect(calledAtLineStart(g3App, b)).toBe(true)
  })

  it('跨域 10 条经 g3-http-clients 远程绑定', () => {
    for (const b of G3_REMOTE_BINDS) expect(calledAtLineStart(g3App, b)).toBe(true)
    expect(g3App).toMatch(/from '\.\/g3-http-clients'/)
  })

  it('其余 14 条（U2 占位 / 仅他组读者）不绑，保持 fail-closed', () => {
    for (const b of G3_UNBOUND_BINDS) expect(calledAtLineStart(g3App, b)).toBe(false)
  })

  it('不进程内 import G2/G4/G5 Owner 实现', () => {
    for (const impl of [
      'agent-access',
      'agent-authorization',
      'token-credits',
      'tenant-quota',
      'entitlements',
      'a2a-pay-log',
      'delegation-payment',
      'keel-x402',
      'receipts',
      'reputation-chain',
    ]) {
      expect(g3App).not.toMatch(new RegExp(`import \\{[^}]*\\} from '\\.\\./services/${impl}'`))
    }
  })

  it('端口绑定先于路由挂载', () => {
    const bindIdx = g3App.indexOf('bindReputationChainPort(')
    const routeIdx = g3App.indexOf("app.use('/internal/v1/llm'")
    expect(bindIdx).toBeGreaterThan(-1)
    expect(bindIdx).toBeLessThan(routeIdx)
  })

  it('a2a 归 G3 挂载（纠正 U2 注释错位）', () => {
    expect(g3App).toMatch(/app\.use\('\/api\/v1\/a2a', a2aRouter\)/)
    expect(g3App).not.toMatch(/receiptsRouter|webhooksRouter/)
  })
})

describe('P6-2b G5 组合根装配（静态）', () => {
  it('进程内绑 receipts / reputationChain / webhooks / agentReputation / fiatWebhook / tenantAlerts', () => {
    for (const b of G5_INPROCESS_BINDS) expect(calledAtLineStart(g5App, b)).toBe(true)
  })

  it('跨域 5 条经 g5-http-clients 远程绑定', () => {
    for (const b of G5_REMOTE_BINDS) expect(calledAtLineStart(g5App, b)).toBe(true)
    expect(g5App).toMatch(/from '\.\/g5-http-clients'/)
  })

  it('其余 15 条不绑，保持 fail-closed', () => {
    for (const b of G5_UNBOUND_BINDS) expect(calledAtLineStart(g5App, b)).toBe(false)
  })

  it('端口绑定先于路由挂载', () => {
    const bindIdx = g5App.indexOf('bindEntitlementPort(')
    const routeIdx = g5App.indexOf("app.use('/internal/v1/receipts'")
    expect(bindIdx).toBeGreaterThan(-1)
    expect(bindIdx).toBeLessThan(routeIdx)
  })

  it('receipts / webhooks 归 G5 挂载，a2a 不在此进程', () => {
    expect(g5App).toMatch(/app\.use\('\/api\/v1\/receipts', receiptsRouter\)/)
    expect(g5App).toMatch(/app\.use\('\/api\/v1\/webhooks', apiKeyAuth, authMiddleware, webhooksRouter\)/)
    expect(g5App).not.toMatch(/a2aRouter/)
  })
})

describe('P6-2b 守护按组拆分（静态）', () => {
  it('G3 守护：a2a-worker + schedule-daemon', () => {
    expect(g3Jobs).toMatch(/services\/a2a-worker/)
    expect(g3Jobs).toMatch(/services\/schedule-daemon/)
    expect(g3Jobs).not.toMatch(/reputation-|webhooks/)
  })

  it('G5 守护：webhooks + reputation-buckets/indexer/mirror', () => {
    expect(g5Jobs).toMatch(/services\/webhooks/)
    expect(g5Jobs).toMatch(/services\/reputation-buckets/)
    expect(g5Jobs).toMatch(/services\/reputation-indexer/)
    expect(g5Jobs).toMatch(/services\/reputation-mirror/)
    expect(g5Jobs).not.toMatch(/a2a-worker|schedule-daemon/)
  })
})

describe('P6-2b 未绑定端口 fail-closed（负向）', () => {
  it('两组均不绑的 U2 占位端口在未绑定态抛错', () => {
    // 本测试模块从未调用 createG3App/createG5App，端口保持默认未绑定态。
    expect(() => agentPayeePort()).toThrow('AgentPayeePort 未绑定')
    expect(() => agentPayGatePort()).toThrow('AgentPayGatePort 未绑定')
    expect(() => freeQuotaPort()).toThrow('FreeQuotaPort 未绑定')
    expect(() => paymentAccessPort()).toThrow('PaymentAccessPort 未绑定')
    expect(() => tenantPayeePort()).toThrow('TenantPayeePort 未绑定')
    expect(() => subscriptionQuotePort()).toThrow('SubscriptionQuotePort 未绑定')
    // webhooks 仅 G5 进程内绑定；不在 G3 绑定集合内，未绑定时同样 fail-closed。
    expect(() => webhooksPort()).toThrow('WebhookDispatchPort 未绑定')
  })
})
