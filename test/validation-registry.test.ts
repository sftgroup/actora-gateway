// ---------------------------------------------------------------------------
// ValidationRegistry 服务 + 路由单测（P5.4）
// ---------------------------------------------------------------------------
// 覆盖：
//   · 未部署链 409 VALIDATION_NOT_CONFIGURED（不回落其它链）
//   · writer 私钥缺失 503
//   · validationRequest / validationResponse 参数与合约一致
//   · 路由：request/response 落库幂等（同 requestHash 不重复广播）
//   · GET 链上状态 + 本地记录
// viem 客户端、chain-config、DB 全部 mock，绝不触网。
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { privateKeyToAccount } from 'viem/accounts'
import type { Hex } from 'viem'

const KEY = `0x${'11'.repeat(32)}` as Hex
const WRITER = privateKeyToAccount(KEY).address

const cfg = vi.hoisted(() => ({ settlementWriterPrivateKey: '' }))

const REGISTRY = '0x00000000000000000000000000000000000000aa'
const HASH = `0x${'ab'.repeat(32)}`
const TX = `0x${'cd'.repeat(32)}`
const TX2 = `0x${'ef'.repeat(32)}`

const chainMocks = vi.hoisted(() => {
  const chains = {
    sepolia: { chainId: 11155111, rpcUrl: 'http://sepolia.invalid', validationRegistry: '' },
    bsc: { chainId: 56, rpcUrl: 'http://bsc.invalid', validationRegistry: '0x00000000000000000000000000000000000000aa' },
    ethereum: { chainId: 1, rpcUrl: 'http://eth.invalid', validationRegistry: '' },
    base: { chainId: 8453, rpcUrl: 'http://base.invalid', validationRegistry: '' },
  }
  return {
    CHAINS: chains,
    rpcTransport: () => ({}),
    normalizeChain: (input: unknown, fallback: string = 'bsc'): string | null => {
      const raw = String(input ?? '').trim().toLowerCase()
      if (!raw) return fallback
      return (['sepolia', 'bsc', 'ethereum', 'base'] as string[]).includes(raw) ? raw : null
    },
  }
})

const viemMocks = vi.hoisted(() => ({
  writeContract: vi.fn(),
  readContract: vi.fn(),
}))

const dbMocks = vi.hoisted(() => ({ query: vi.fn() }))

vi.mock('../src/config', () => ({ config: cfg }))
vi.mock('../src/services/chain-config', () => chainMocks)
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: dbMocks.query }) }))
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return {
    ...actual,
    createPublicClient: () => ({ readContract: viemMocks.readContract }),
    createWalletClient: () => ({ writeContract: viemMocks.writeContract }),
  }
})

import {
  ValidationRegistryError,
  readValidationStatus,
  requestValidation,
  respondValidation,
  validationRegistryFor,
} from '../src/services/validation-registry'
import proofsRouter, { validationRouter } from '../src/routes/proofs'

const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  // 模拟已完成登录（authMiddleware 见 req.tenant 直接放行）。
  ;(req as any).tenant = { id: 'tenant-1', walletAddress: WRITER }
  next()
})
app.use('/api/v1/proofs', proofsRouter)
app.use('/api/v1/validation', validationRouter)

beforeEach(() => {
  vi.clearAllMocks()
  cfg.settlementWriterPrivateKey = KEY
  viemMocks.writeContract.mockReset()
  viemMocks.readContract.mockReset()
  dbMocks.query.mockReset()
  viemMocks.writeContract.mockResolvedValue(TX)
  dbMocks.query.mockResolvedValue({ rows: [], rowCount: 0 })
})

// ── 服务层 ──────────────────────────────────────────────────────────────────

describe('validationRegistryFor', () => {
  it('已部署链返回地址', () => {
    expect(validationRegistryFor('bsc')).toBe(REGISTRY)
  })

  it('未部署链 → 409（不回落其它链）', () => {
    for (const chain of ['sepolia', 'ethereum', 'base'] as const) {
      try {
        validationRegistryFor(chain)
        throw new Error('should have thrown')
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationRegistryError)
        expect((err as ValidationRegistryError).code).toBe('VALIDATION_NOT_CONFIGURED')
        expect((err as ValidationRegistryError).status).toBe(409)
      }
    }
  })
})

describe('writer 私钥', () => {
  it('缺失 → 503 VALIDATION_WRITER_UNAVAILABLE', async () => {
    cfg.settlementWriterPrivateKey = ''
    await expect(requestValidation('bsc', { agentId: 7, requestHash: HASH as Hex })).rejects.toMatchObject({
      code: 'VALIDATION_WRITER_UNAVAILABLE',
      status: 503,
    })
  })
})

describe('链上调用参数（以合约为准）', () => {
  it('requestValidation：validator=writer, agentId, requestURI, requestHash', async () => {
    const tx = await requestValidation('bsc', { agentId: 7, requestHash: HASH as Hex, requestURI: 'ipfs://p' })

    expect(tx).toBe(TX)
    const call = viemMocks.writeContract.mock.calls[0]![0]
    expect(call.address).toBe(REGISTRY)
    expect(call.functionName).toBe('validationRequest')
    expect(call.args).toEqual([WRITER, 7n, 'ipfs://p', HASH])
  })

  it('respondValidation：requestHash, response, responseURI, responseHash, tag', async () => {
    await respondValidation('bsc', {
      requestHash: HASH as Hex,
      response: 95,
      responseURI: 'ipfs://r',
      responseHash: HASH as Hex,
      tag: 'signed-manifest-v1',
    })

    const call = viemMocks.writeContract.mock.calls[0]![0]
    expect(call.functionName).toBe('validationResponse')
    expect(call.args).toEqual([HASH, 95, 'ipfs://r', HASH, 'signed-manifest-v1'])
  })
})

describe('readValidationStatus', () => {
  it('解析 getValidationStatus 返回元组', async () => {
    viemMocks.readContract.mockResolvedValue([WRITER, 7n, 95, HASH, 'signed-manifest-v1', 1_760_000_000n])

    await expect(readValidationStatus('bsc', HASH as Hex)).resolves.toEqual({
      validatorAddress: WRITER,
      agentId: 7,
      response: 95,
      responseHash: HASH,
      tag: 'signed-manifest-v1',
      lastUpdate: 1_760_000_000,
    })
  })

  it('合约 revert unknown → null', async () => {
    viemMocks.readContract.mockRejectedValue(new Error("reverted with reason string 'unknown'"))
    await expect(readValidationStatus('bsc', HASH as Hex)).resolves.toBeNull()
  })

  it('未部署链 → 409（不读链）', async () => {
    await expect(readValidationStatus('sepolia', HASH as Hex)).rejects.toMatchObject({
      code: 'VALIDATION_NOT_CONFIGURED',
      status: 409,
    })
    expect(viemMocks.readContract).not.toHaveBeenCalled()
  })
})

// ── 路由层 ──────────────────────────────────────────────────────────────────

type QueryRow = Record<string, unknown>

/** 按 SQL 分发 SELECT / INSERT。 */
function setupDb(opts: {
  existingRequest?: QueryRow | null
  proof?: QueryRow | null
  localRow?: QueryRow | null
  onInsert?: (sql: string, params: unknown[]) => void
} = {}) {
  dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
    const s = String(sql)
    if (s.includes('FROM execution_proofs')) {
      return { rows: opts.proof ? [opts.proof] : [], rowCount: opts.proof ? 1 : 0 }
    }
    if (s.includes('INSERT INTO validation_requests')) {
      opts.onInsert?.(s, params)
      return { rows: [], rowCount: 1 }
    }
    if (s.includes('FROM validation_requests')) {
      const row = opts.localRow ?? opts.existingRequest ?? null
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    return { rows: [], rowCount: 0 }
  })
}

describe('POST /api/v1/validation/request', () => {
  it('发链上 validationRequest 并落库', async () => {
    let insertParams: unknown[] = []
    setupDb({ onInsert: (_sql, params) => (insertParams = params) })

    const res = await request(app)
      .post('/api/v1/validation/request')
      .send({ chain: 'bsc', agentId: 7, payloadHash: HASH, requestURI: 'ipfs://p' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ requestHash: HASH, txHash: TX })
    expect(viemMocks.writeContract).toHaveBeenCalledTimes(1)
    expect(insertParams.slice(0, 3)).toEqual(['bsc', HASH, 7])
  })

  it('同一 (chain, requestHash) 已有 tx → 幂等返回，不重复广播', async () => {
    setupDb({
      existingRequest: { chain: 'bsc', request_hash: HASH, agent_id: 7, proof_id: null, status: 'requested', tx_hash: TX },
    })

    const res = await request(app)
      .post('/api/v1/validation/request')
      .send({ chain: 'bsc', agentId: 7, payloadHash: HASH })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ requestHash: HASH, txHash: TX, idempotent: true })
    expect(viemMocks.writeContract).not.toHaveBeenCalled()
  })

  it('proofId 提供时校验归属并从证明包取 requestHash', async () => {
    setupDb({
      proof: {
        proof_id: 'p-1',
        agent_id: 7,
        chain: 'bsc',
        manifest_hash: HASH,
        payload: { requestHash: HASH },
      },
    })

    const res = await request(app)
      .post('/api/v1/validation/request')
      .send({ chain: 'bsc', agentId: 7, proofId: 'p-1' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ requestHash: HASH, txHash: TX })
  })

  it('proof 属于其它链接 → 409 PROOF_MISMATCH', async () => {
    setupDb({
      proof: { proof_id: 'p-1', agent_id: 7, chain: 'base', manifest_hash: HASH, payload: { requestHash: HASH } },
    })

    const res = await request(app)
      .post('/api/v1/validation/request')
      .send({ chain: 'bsc', agentId: 7, proofId: 'p-1' })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('PROOF_MISMATCH')
  })

  it('未部署链 → 409 VALIDATION_NOT_CONFIGURED', async () => {
    const res = await request(app)
      .post('/api/v1/validation/request')
      .send({ chain: 'sepolia', agentId: 7, payloadHash: HASH })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('VALIDATION_NOT_CONFIGURED')
    expect(viemMocks.writeContract).not.toHaveBeenCalled()
  })

  it('writer 私钥缺失 → 503 VALIDATION_WRITER_UNAVAILABLE', async () => {
    cfg.settlementWriterPrivateKey = ''
    setupDb({})

    const res = await request(app)
      .post('/api/v1/validation/request')
      .send({ chain: 'bsc', agentId: 7, payloadHash: HASH })

    expect(res.status).toBe(503)
    expect(res.body.error).toBe('VALIDATION_WRITER_UNAVAILABLE')
  })

  it('缺少 payloadHash / proofId → 400', async () => {
    setupDb({})
    const res = await request(app)
      .post('/api/v1/validation/request')
      .send({ chain: 'bsc', agentId: 7 })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('MISSING_REQUEST_HASH')
  })
})

describe('POST /api/v1/validation/response', () => {
  it('发链上 validationResponse 并落库', async () => {
    let insertParams: unknown[] = []
    setupDb({
      existingRequest: { chain: 'bsc', request_hash: HASH, agent_id: 7, proof_id: null, status: 'requested', tx_hash: TX, response: null, response_hash: null, response_tx_hash: null },
      onInsert: (_sql, params) => (insertParams = params),
    })

    const res = await request(app)
      .post('/api/v1/validation/response')
      .send({ chain: 'bsc', requestHash: HASH, response: 95, responseURI: 'ipfs://r' })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ requestHash: HASH, txHash: TX, response: 95 })
    expect(viemMocks.writeContract).toHaveBeenCalledTimes(1)
    const call = viemMocks.writeContract.mock.calls[0]![0]
    expect(call.functionName).toBe('validationResponse')
    expect(call.args).toEqual([HASH, 95, 'ipfs://r', HASH, 'signed-manifest-v1'])
    expect(insertParams.slice(0, 2)).toEqual(['bsc', HASH])
  })

  it('同一 response 已上链 → 幂等返回，不重复广播', async () => {
    setupDb({
      existingRequest: { chain: 'bsc', request_hash: HASH, agent_id: 7, proof_id: null, status: 'responded', tx_hash: TX, response: 95, response_hash: HASH, response_tx_hash: TX2 },
    })

    const res = await request(app)
      .post('/api/v1/validation/response')
      .send({ chain: 'bsc', requestHash: HASH, response: 95 })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ txHash: TX2, response: 95, idempotent: true })
    expect(viemMocks.writeContract).not.toHaveBeenCalled()
  })

  it('response 越界 → 400', async () => {
    setupDb({})
    const res = await request(app)
      .post('/api/v1/validation/response')
      .send({ chain: 'bsc', requestHash: HASH, response: 101 })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_RESPONSE')
  })
})

describe('GET /api/v1/validation/:chain/:requestHash', () => {
  it('返回链上状态 + 本地记录', async () => {
    viemMocks.readContract.mockResolvedValue([WRITER, 7n, 95, HASH, 'signed-manifest-v1', 1_760_000_000n])
    setupDb({
      localRow: { chain: 'bsc', request_hash: HASH, agent_id: 7, status: 'responded', response: 95 },
    })

    const res = await request(app).get(`/api/v1/validation/bsc/${HASH}`)

    expect(res.status).toBe(200)
    expect(res.body.onchain).toMatchObject({ agentId: 7, response: 95, tag: 'signed-manifest-v1' })
    expect(res.body.local).toMatchObject({ request_hash: HASH, status: 'responded' })
  })

  it('链上与本地都没有 → 404', async () => {
    viemMocks.readContract.mockRejectedValue(new Error("reverted with reason string 'unknown'"))
    setupDb({ localRow: null })

    const res = await request(app).get(`/api/v1/validation/bsc/${HASH}`)
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('VALIDATION_NOT_FOUND')
  })

  it('未部署链 → 409', async () => {
    const res = await request(app).get(`/api/v1/validation/base/${HASH}`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('VALIDATION_NOT_CONFIGURED')
    expect(viemMocks.readContract).not.toHaveBeenCalled()
  })
})
