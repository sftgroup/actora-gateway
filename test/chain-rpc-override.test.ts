// Actora Gateway — WS3 Chain RPC (:9130) 下沉开关单测。
// 覆盖：默认回退公共节点、CHAIN_RPC_URL（含 {chain} 占位）、CHAIN_RPC_URL_<CHAIN> 按链优先、
// CHAINS 生效、Keel 鉴权头（Authorization: Bearer sk_wallet_*）只在走下沉入口时发送。
// 全部留空 = 现状（回滚语义）。
import { describe, it, expect, vi, afterEach } from 'vitest'

const MANAGED = [
  'RPC_URL_BSC',
  'CHAIN_RPC_URL',
  'CHAIN_RPC_URL_BSC',
  'CHAIN_RPC_URL_BASE',
  'CHAIN_RPC_KEY',
  'CHAIN_RPC_KEY_BSC',
  'CHAIN_RPC_KEY_BASE',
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

describe('rpcHeadersFor — Keel Chain RPC 鉴权头', () => {
  it('走下沉入口 + 统一 key → Authorization: Bearer', async () => {
    const { rpcHeadersFor, CHAINS } = await loadChainConfig({
      CHAIN_RPC_URL: 'https://keel.codes/v1/wallet/chain/rpc/{chain}',
      CHAIN_RPC_KEY: 'sk_wallet_unified',
      CHAIN_RPC_KEY_BSC: undefined,
      CHAIN_RPC_KEY_BASE: undefined,
    })
    expect(rpcHeadersFor('bsc')).toEqual({ Authorization: 'Bearer sk_wallet_unified' })
    expect(CHAINS.bsc.rpcHeaders).toEqual({ Authorization: 'Bearer sk_wallet_unified' })
  })

  it('CHAIN_RPC_KEY_<CHAIN> 优先于统一 key', async () => {
    const { rpcHeadersFor } = await loadChainConfig({
      CHAIN_RPC_URL: 'https://keel.codes/v1/wallet/chain/rpc/{chain}',
      CHAIN_RPC_KEY: 'sk_wallet_unified',
      CHAIN_RPC_KEY_BSC: 'sk_wallet_bsc',
    })
    expect(rpcHeadersFor('bsc')).toEqual({ Authorization: 'Bearer sk_wallet_bsc' })
    expect(rpcHeadersFor('base')).toEqual({ Authorization: 'Bearer sk_wallet_unified' })
  })

  it('未配置 key → 空头', async () => {
    const { rpcHeadersFor } = await loadChainConfig({
      CHAIN_RPC_URL: 'https://keel.codes/v1/wallet/chain/rpc/{chain}',
      CHAIN_RPC_KEY: undefined,
      CHAIN_RPC_KEY_BSC: undefined,
    })
    expect(rpcHeadersFor('bsc')).toEqual({})
  })

  it('走公共节点时不下发 key（避免泄露给第三方 RPC）', async () => {
    const { rpcHeadersFor } = await loadChainConfig({
      CHAIN_RPC_URL: undefined,
      CHAIN_RPC_URL_BASE: undefined,
      CHAIN_RPC_KEY: 'sk_wallet_unified',
    })
    expect(rpcHeadersFor('base')).toEqual({})
  })

  it('rpcFetchRequestFor 把鉴权头写进 ethers FetchRequest', async () => {
    const { rpcFetchRequestFor } = await loadChainConfig({
      CHAIN_RPC_URL_BSC: 'https://keel.codes/v1/wallet/chain/rpc/bsc',
      CHAIN_RPC_KEY_BSC: 'sk_wallet_bsc',
    })
    const request = rpcFetchRequestFor('bsc')
    expect(request.url).toBe('https://keel.codes/v1/wallet/chain/rpc/bsc')
    expect(request.getHeader('authorization')).toBe('Bearer sk_wallet_bsc')
  })
})
