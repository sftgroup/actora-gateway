// Actora Gateway — WS3 Chain RPC (:9130) 下沉开关单测。
// 覆盖：默认回退公共节点、CHAIN_RPC_URL（含 {chain} 占位）、CHAIN_RPC_URL_<CHAIN> 按链优先、
// CHAINS 生效。全部留空 = 现状（回滚语义）。
import { describe, it, expect, vi, afterEach } from 'vitest'

const MANAGED = [
  'RPC_URL_BSC',
  'CHAIN_RPC_URL',
  'CHAIN_RPC_URL_BSC',
  'CHAIN_RPC_URL_BASE',
]
const saved: Record<string, string | undefined> = {}
for (const k of MANAGED) saved[k] = process.env[k]

afterEach(() => {
  for (const k of MANAGED) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

async function loadChainConfig(env: Record<string, string | undefined>) {
  vi.resetModules()
  // 固定基准（默认公共节点），避免 .env 干扰断言
  process.env.RPC_URL_BSC = 'https://default-bsc'
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  return import('../src/services/chain-config')
}

describe('rpcUrlFor — Chain RPC 下沉覆盖', () => {
  it('未配置覆盖 → 回退默认公共节点', async () => {
    const { rpcUrlFor } = await loadChainConfig({ CHAIN_RPC_URL: undefined, CHAIN_RPC_URL_BSC: undefined })
    expect(rpcUrlFor('bsc')).toBe('https://default-bsc')
  })

  it('CHAIN_RPC_URL 含 {chain} 占位 → 按链替换', async () => {
    const { rpcUrlFor } = await loadChainConfig({ CHAIN_RPC_URL: 'https://rpc-gw.0xainet.top/{chain}' })
    expect(rpcUrlFor('bsc')).toBe('https://rpc-gw.0xainet.top/bsc')
    expect(rpcUrlFor('base')).toBe('https://rpc-gw.0xainet.top/base')
  })

  it('CHAIN_RPC_URL_<CHAIN> 优先于统一入口', async () => {
    const { rpcUrlFor } = await loadChainConfig({
      CHAIN_RPC_URL: 'https://gw/{chain}',
      CHAIN_RPC_URL_BSC: 'https://bsc-only',
    })
    expect(rpcUrlFor('bsc')).toBe('https://bsc-only')
    expect(rpcUrlFor('base')).toBe('https://gw/base')
  })

  it('CHAINS[chain].rpcUrl 使用覆盖值', async () => {
    const { CHAINS } = await loadChainConfig({ CHAIN_RPC_URL_BASE: 'https://base-chain-rpc' })
    expect(CHAINS.base.rpcUrl).toBe('https://base-chain-rpc')
  })
})
