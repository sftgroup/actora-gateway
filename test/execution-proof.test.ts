// Actora Gateway — 执行证明（signed-manifest-v1）单测
// 覆盖：稳定序列化 / 签名验证 / 字段篡改 / 过期 / 签名者不匹配 / requestHash 篡改。
import { describe, it, expect } from 'vitest'
import {
  PROOF_TAG,
  canonicalize,
  createProofBundle,
  manifestHashOf,
  requestHashOf,
  verifyProofBundle,
  type ExecutionManifest,
} from '../src/services/execution-proof'
import { privateKeyToAccount } from 'viem/accounts'
import type { Hex } from 'viem'

const KEY = `0x${'11'.repeat(32)}` as Hex
const OTHER_KEY = `0x${'22'.repeat(32)}` as Hex
const SIGNER = privateKeyToAccount(KEY).address
const OTHER = privateKeyToAccount(OTHER_KEY).address

const hash = (byte: string): Hex => `0x${byte.repeat(32)}` as Hex

function baseManifest(overrides: Partial<ExecutionManifest> = {}): ExecutionManifest {
  return {
    agentId: 42,
    chainId: 56,
    taskId: 'task-1001',
    inputHash: hash('aa'),
    codeHash: hash('bb'),
    outputHash: hash('cc'),
    modelId: 'gpt-4o-mini',
    toolCalls: [
      { name: 'search', argsHash: hash('01'), resultHash: hash('02') },
    ],
    nonce: hash('dd'),
    issuedAt: 1_760_000_000,
    expiresAt: 1_760_003_600,
    ...overrides,
  }
}

describe('canonicalize', () => {
  it('对象键顺序不同 → 哈希一致', () => {
    const a = { b: 1, a: { d: 2, c: 3 } }
    const b = { a: { c: 3, d: 2 }, b: 1 }
    expect(canonicalize(a)).toBe(canonicalize(b))
  })

  it('数组顺序保持（工具调用是有序的）', () => {
    const a = canonicalize([{ x: 1 }, { x: 2 }])
    const b = canonicalize([{ x: 2 }, { x: 1 }])
    expect(a).not.toBe(b)
  })

  it('忽略 undefined 字段', () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe(canonicalize({ a: 1 }))
  })
})

describe('createProofBundle / verifyProofBundle', () => {
  it('正常签名并通过验证', async () => {
    const manifest = baseManifest()
    const bundle = await createProofBundle(manifest, KEY)

    expect(bundle.tag).toBe(PROOF_TAG)
    expect(bundle.signer).toBe(SIGNER)
    expect(bundle.requestHash).toBe(requestHashOf(manifest))
    expect(bundle.manifestHash).toBe(manifestHashOf(manifest))

    const result = await verifyProofBundle(bundle, SIGNER, 1_760_000_100)
    expect(result).toEqual({ valid: true })
  })

  it('输出被篡改 → manifest-hash-mismatch', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    bundle.manifest.outputHash = hash('ff')
    const result = await verifyProofBundle(bundle, SIGNER, 1_760_000_100)
    expect(result.valid).toBe(false)
    expect(result.reason).toBe('manifest-hash-mismatch')
  })

  it('工具调用被篡改 → manifest-hash-mismatch', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    bundle.manifest.toolCalls[0].resultHash = hash('99')
    const result = await verifyProofBundle(bundle, SIGNER, 1_760_000_100)
    expect(result.reason).toBe('manifest-hash-mismatch')
  })

  it('输入承诺被篡改 → request-hash-mismatch', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    bundle.manifest.inputHash = hash('12')
    const result = await verifyProofBundle(bundle, SIGNER, 1_760_000_100)
    expect(result.reason).toBe('request-hash-mismatch')
  })

  it('requestHash 字段被篡改 → request-hash-mismatch', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    bundle.requestHash = hash('00')
    const result = await verifyProofBundle(bundle, SIGNER, 1_760_000_100)
    expect(result.reason).toBe('request-hash-mismatch')
  })

  it('过期 → expired', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    const result = await verifyProofBundle(bundle, SIGNER, 1_760_003_601)
    expect(result).toEqual({ valid: false, reason: 'expired' })
  })

  it('期望签名者不符 → signer-mismatch', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    const result = await verifyProofBundle(bundle, OTHER, 1_760_000_100)
    expect(result).toEqual({ valid: false, reason: 'signer-mismatch' })
  })

  it('用另一个私钥重签 → bad-signature', async () => {
    const manifest = baseManifest()
    const bundle = await createProofBundle(manifest, KEY)
    const forged = await createProofBundle(manifest, OTHER_KEY)
    // 保留原 signer 地址，但换成另一把钥匙的签名
    bundle.signature = forged.signature
    const result = await verifyProofBundle(bundle, SIGNER, 1_760_000_100)
    expect(result.reason).toBe('bad-signature')
  })

  it('tag 被替换 → bad-tag', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    const result = await verifyProofBundle(
      { ...bundle, tag: 'tee-v1' as typeof PROOF_TAG },
      SIGNER,
      1_760_000_100,
    )
    expect(result.reason).toBe('bad-tag')
  })

  it('非法哈希输入被拒绝', async () => {
    await expect(
      createProofBundle(baseManifest({ outputHash: '0x1234' }), KEY),
    ).rejects.toThrow('outputHash')
  })
})
