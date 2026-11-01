// Actora Gateway — 链槽启动校验单测（P1.3 遗留项）
// 覆盖：完整槽位通过 / RPC、chainId、SubscriptionManager 缺项与零地址分别报错。
// 每次用例重置模块并从同一份可变 config 重新构建 CHAINS。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const cfg = vi.hoisted(() => ({} as Record<string, unknown>))
vi.mock('../src/config', () => ({ config: cfg }))

const ADDR = (n: number) => `0x${String(n).repeat(40)}`

const VALID: Record<string, unknown> = {
  rpcUrl: 'https://sepolia.example.com',
  chainId: 11155111,
  subscriptionManager: ADDR(1),
  rpcUrlBsc: 'https://bsc.example.com',
  chainIdBsc: 56,
  subscriptionManagerBsc: ADDR(2),
  rpcUrlEthereum: 'https://eth.example.com',
  chainIdEthereum: 1,
  subscriptionManagerEthereum: ADDR(3),
  rpcUrlBase: 'https://base.example.com',
  chainIdBase: 8453,
  subscriptionManagerBase: ADDR(4),
}

function setConfig(overrides: Record<string, unknown> = {}) {
  for (const key of Object.keys(cfg)) delete cfg[key]
  Object.assign(cfg, VALID, overrides)
}

async function load() {
  vi.resetModules()
  return import('../src/services/chain-config')
}

beforeEach(() => setConfig())

describe('validateChainSlots', () => {
  it('四条支付链完整时返回空清单', async () => {
    const { validateChainSlots } = await load()
    expect(validateChainSlots()).toEqual([])
  })

  it('RPC 非法 / chainId 缺失 / SubscriptionManager 为空分别报错', async () => {
    setConfig({
      rpcUrlBase: 'base.example.com', // 缺协议
      chainIdEthereum: 0,
      subscriptionManagerBsc: '',
    })
    const { validateChainSlots } = await load()
    const problems = validateChainSlots()

    expect(problems).toHaveLength(3)
    expect(problems.some((p) => p.startsWith('base:') && p.includes('rpcUrl'))).toBe(true)
    expect(problems.some((p) => p.startsWith('ethereum:') && p.includes('chainId'))).toBe(true)
    expect(problems.some((p) => p.startsWith('bsc:') && p.includes('subscriptionManager'))).toBe(true)
  })

  it('SubscriptionManager 为零地址同样视为缺项', async () => {
    setConfig({ subscriptionManagerBase: '0x0000000000000000000000000000000000000000' })
    const { validateChainSlots } = await load()
    const problems = validateChainSlots()

    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/^base:.*subscriptionManager/)
  })

  it('只校验传入的链（可单独校验一条）', async () => {
    setConfig({ subscriptionManagerBase: '' })
    const { validateChainSlots } = await load()

    expect(validateChainSlots(['bsc'])).toEqual([])
    expect(validateChainSlots(['base'])).toHaveLength(1)
  })
})
