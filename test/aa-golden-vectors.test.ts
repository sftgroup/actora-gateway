// Actora Gateway — AA 黄金测试向量（Batch 3 逐字节兼容基线）
//
// fixture 由 scripts/aa-golden-vectors.mjs 从 @0xinfrax/aa-sdk 0.2.1 生成。
// 生产 AA 栈已切 @keelcodes/sdk，生成器仅用于复现冻结基线；
// @0xinfrax/aa-sdk@0.2.1 为 devDependency（精确固定），不进运行时。
// 本测试断言「生成器可复现 fixture」= 锁定基线。
import { describe, expect, it } from 'vitest'
import fixture from './fixtures/aa-golden-vectors.json'

const EXPECTED_CASES = [
  'bsc-simple',
  'bsc-enhanced',
  'ethereum-enhanced',
  'base-enhanced',
]

describe('AA golden vectors', () => {
  it('fixture 覆盖全部链与两条 session ABI 路径', () => {
    expect(fixture.addressDerivation.map((c) => c.chain)).toEqual(['bsc', 'ethereum', 'base'])
    expect(fixture.sessionCases.map((c) => c.name)).toEqual(EXPECTED_CASES)

    const selectors = new Map(fixture.sessionCases.map((c) => [c.name, c.expected.enableDataSelector]))
    expect(selectors.get('bsc-simple')).toBe('0x7d993787') // 5 参数
    expect(selectors.get('bsc-enhanced')).toBe('0xc620957b') // 6 参数（tokenLimits）
  })

  it('Kernel initialize 统一 5 参数（v3.1+）', () => {
    const byChain = new Map(fixture.addressDerivation.map((c) => [c.chain, c.factoryData]))
    // 0x3c3b752b = initialize(bytes21,address,bytes,bytes,bytes[])（v3.1+）
    expect(byChain.get('bsc')).toContain('3c3b752b')
    expect(byChain.get('ethereum')).toContain('3c3b752b')
    expect(byChain.get('base')).toContain('3c3b752b')
  })

  it('payload 模式必须携带权限承诺，onchain 模式不得携带', () => {
    for (const c of fixture.sessionCases) {
      if (c.sessionSigMode === 'payload') {
        expect(c.expected.permissionsPayload).toBeTruthy()
        expect(c.expected.permissionsHash).toBeTruthy()
        expect(c.expected.userOpSignature.startsWith(c.policy.sessionId)).toBe(true)
      } else {
        expect(c.expected.permissionsPayload).toBeNull()
        expect(c.expected.permissionsHash).toBeNull()
      }
    }
  })

  it('当前生成器逐字节复现 fixture（时间戳 / 在线地址除外）', async () => {
    // @ts-expect-error 生成器为 .mjs，无类型声明
    const { deriveVectors } = await import('../scripts/aa-golden-vectors.mjs')
    const actual = await deriveVectors()
    // predictedAddress 由 RPC 在线核验（可空），不参与离线逐字节比对。
    const normalize = (v: typeof fixture) => ({
      ...v,
      meta: { ...v.meta, generatedAt: 'FIXED' },
      addressDerivation: v.addressDerivation.map((c) => ({ ...c, predictedAddress: null })),
    })
    expect(normalize(actual as typeof fixture)).toEqual(normalize(fixture))
  })
})
