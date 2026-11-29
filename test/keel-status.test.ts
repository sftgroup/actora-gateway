// Actora Gateway — Keel chain-rpc 状态地址推导单测
import { describe, it, expect } from 'vitest'
import { deriveKeelStatusUrl } from '../src/services/keel-status'

describe('deriveKeelStatusUrl', () => {
  it('旧 B 端入口 /wallet/chain/rpc/<chain> → /wallet/chain/status', () => {
    expect(deriveKeelStatusUrl('https://keel.codes/v1/wallet/chain/rpc/bsc')).toBe(
      'https://keel.codes/v1/wallet/chain/status',
    )
  })

  it('独立 HA 入口 rpc.keel.codes/v1/jsonrpc/<chain> → /v1/wallet/chain/status', () => {
    expect(deriveKeelStatusUrl('https://rpc.keel.codes/v1/jsonrpc/bsc')).toBe(
      'https://rpc.keel.codes/v1/wallet/chain/status',
    )
  })

  it('KEEL_STATUS_URL 显式覆盖优先', () => {
    expect(
      deriveKeelStatusUrl('https://rpc.keel.codes/v1/jsonrpc/bsc', 'https://internal.test/status'),
    ).toBe('https://internal.test/status')
  })

  it('未知入口 / 空值 → null', () => {
    expect(deriveKeelStatusUrl('https://public.example/rpc')).toBeNull()
    expect(deriveKeelStatusUrl('')).toBeNull()
    expect(deriveKeelStatusUrl('not a url')).toBeNull()
  })
})
