// Actora Gateway — sessionTokenCap 单测（082：按次固定 USDC）
// 口径：permission.targets 必须含代币合约，且 tokenLimits 里该代币的 maxPerTx > 0；
//       多份权限取最小值（最严格上限）。
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: vi.fn() }) }))
vi.mock('../src/config', () => ({ config: {} }))
vi.mock('../src/lib/crypto', () => ({ decryptApiKey: (s: string) => s }))
vi.mock('../src/lib/aa-relay', () => ({ AA_GAS: {}, submitUserOp: vi.fn() }))
vi.mock('../src/lib/aa-keel', () => ({
  buildAgentSessionOp: vi.fn(),
  erc20TransferCall: vi.fn(),
  estimateKeelFees: vi.fn(),
  keelTokenPaymasterFor: vi.fn(),
  normalizeSessionPolicy: vi.fn(),
}))
vi.mock('../src/services/chain-data-reader', () => ({ log: { info: vi.fn(), warn: vi.fn() } }))

import { sessionTokenCap } from '../src/services/session-pay'

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const OTHER = '0x1111111111111111111111111111111111111111'

describe('sessionTokenCap', () => {
  it('targets 含 USDC 且 tokenLimits 有正数上限 → 返回该上限', () => {
    const policy = {
      permissions: [{
        targets: [USDC],
        tokenLimits: [{ token: USDC.toLowerCase(), maxPerTx: '10000000', maxDaily: '100000000' }],
      }],
    }
    expect(sessionTokenCap(policy, USDC)).toBe(10_000_000n)
  })

  it('targets 不含 USDC（只授权了原生币）→ null（需重新授权）', () => {
    const policy = {
      permissions: [{
        targets: [OTHER],
        tokenLimits: [{ token: USDC, maxPerTx: '10000000' }],
      }],
    }
    expect(sessionTokenCap(policy, USDC)).toBeNull()
  })

  it('上限为 0 / 缺失 → null（0 不是有效授权）', () => {
    const policy = {
      permissions: [{
        targets: [USDC],
        tokenLimits: [{ token: USDC, maxPerTx: '0' }],
      }],
    }
    expect(sessionTokenCap(policy, USDC)).toBeNull()
  })

  it('多份权限命中同一代币 → 取最小值', () => {
    const policy = {
      permissions: [
        { targets: [USDC], tokenLimits: [{ token: USDC, maxPerTx: '9000' }] },
        { targets: [USDC], tokenLimits: [{ token: USDC, maxPerTx: '5000' }] },
      ],
    }
    expect(sessionTokenCap(policy, USDC)).toBe(5_000n)
  })

  it('policy 形状非法 → null（不抛错）', () => {
    expect(sessionTokenCap(null, USDC)).toBeNull()
    expect(sessionTokenCap({}, USDC)).toBeNull()
    expect(sessionTokenCap({ permissions: 'nope' }, USDC)).toBeNull()
  })
})
