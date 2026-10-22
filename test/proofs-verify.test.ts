// Actora Gateway — POST /api/v1/proofs/verify 单测（P5.4）
// 覆盖：合法签名通过 / 任一字段被篡改被拒 / 签名伪造 / { proof } 包装 / 非法 body。
// 复用 services/execution-proof.ts 的真实实现（不重复签名逻辑）。
import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import { privateKeyToAccount } from 'viem/accounts'
import type { Hex } from 'viem'
import { createProofBundle, manifestHashOf, type ExecutionManifest } from '../src/services/execution-proof'
import proofsRouter from '../src/routes/proofs'

const KEY = `0x${'11'.repeat(32)}` as Hex
const OTHER_KEY = `0x${'22'.repeat(32)}` as Hex
const SIGNER = privateKeyToAccount(KEY).address

const hash = (byte: string): Hex => `0x${byte.repeat(32)}` as Hex

const app = express()
app.use(express.json())
app.use('/api/v1/proofs', proofsRouter)

const NOW = Math.floor(Date.now() / 1000)

function baseManifest(overrides: Partial<ExecutionManifest> = {}): ExecutionManifest {
  return {
    agentId: 42,
    chainId: 56,
    taskId: 'task-1001',
    inputHash: hash('aa'),
    codeHash: hash('bb'),
    outputHash: hash('cc'),
    modelId: 'gpt-4o-mini',
    toolCalls: [{ name: 'search', argsHash: hash('01'), resultHash: hash('02') }],
    nonce: hash('dd'),
    issuedAt: NOW - 10,
    expiresAt: NOW + 3600,
    ...overrides,
  }
}

describe('POST /api/v1/proofs/verify', () => {
  it('合法签名 → valid=true，并回显 signer / manifestHash', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    const res = await request(app).post('/api/v1/proofs/verify').send(bundle)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      valid: true,
      signer: SIGNER,
      manifestHash: bundle.manifestHash,
    })
    expect(bundle.manifestHash).toBe(manifestHashOf(bundle.manifest))
  })

  it('支持 { proof } 包装', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    const res = await request(app).post('/api/v1/proofs/verify').send({ proof: bundle })

    expect(res.status).toBe(200)
    expect(res.body.valid).toBe(true)
    expect(res.body.signer).toBe(SIGNER)
  })

  it.each([
    ['outputHash', (m: ExecutionManifest) => (m.outputHash = hash('ff')), 'manifest-hash-mismatch'],
    ['issuedAt', (m: ExecutionManifest) => (m.issuedAt = m.issuedAt - 1), 'manifest-hash-mismatch'],
    ['toolCalls[0].resultHash', (m: ExecutionManifest) => (m.toolCalls[0]!.resultHash = hash('99')), 'manifest-hash-mismatch'],
    ['inputHash', (m: ExecutionManifest) => (m.inputHash = hash('12')), 'request-hash-mismatch'],
    ['agentId', (m: ExecutionManifest) => (m.agentId = 43), 'request-hash-mismatch'],
    ['modelId', (m: ExecutionManifest) => (m.modelId = 'evil-model'), 'request-hash-mismatch'],
  ])('篡改 %s → %s', async (_name, tamper, reason) => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    tamper(bundle.manifest)

    const res = await request(app).post('/api/v1/proofs/verify').send(bundle)
    expect(res.status).toBe(200)
    expect(res.body.valid).toBe(false)
    expect(res.body.reason).toBe(reason)
    expect(res.body.signer).toBe(SIGNER)
  })

  it('篡改 requestHash → request-hash-mismatch', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    bundle.requestHash = hash('00')

    const res = await request(app).post('/api/v1/proofs/verify').send(bundle)
    expect(res.body).toMatchObject({ valid: false, reason: 'request-hash-mismatch' })
  })

  it('用其它私钥伪造签名 → bad-signature', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    const forged = await createProofBundle(bundle.manifest, OTHER_KEY)
    bundle.signature = forged.signature

    const res = await request(app).post('/api/v1/proofs/verify').send(bundle)
    expect(res.body).toMatchObject({ valid: false, reason: 'bad-signature', signer: SIGNER })
  })

  it('tag 非 signed-manifest-v1 → bad-tag', async () => {
    const bundle = await createProofBundle(baseManifest(), KEY)
    const res = await request(app)
      .post('/api/v1/proofs/verify')
      .send({ ...bundle, tag: 'tee-v1' })

    expect(res.body).toMatchObject({ valid: false, reason: 'bad-tag' })
  })

  it('空 body → bad-tag（不 500）', async () => {
    const res = await request(app).post('/api/v1/proofs/verify').send({})
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ valid: false, signer: null, manifestHash: null, reason: 'bad-tag' })
  })
})
