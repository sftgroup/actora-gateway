// Actora Gateway — Keel payment contract v1（Batch 2）单测。
// 覆盖：/x402/supported 能力发现、/x402/verify 的 verifyOnly + 幂等语义、
//       /settlement/:reference 读回与 404、reference 长度校验、响应不含 txHash。
import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const PAYER = '0xaa11bb22cc33dd44ee55ff66aa77bb88cc99dd00'
const TX = '0x' + 'ab'.repeat(32)
const AMOUNT = '1000000000000000'

const state = vi.hoisted(() => ({
  settlements: new Map<string, any>(),
  verify: vi.fn(),
  payer: '0xaa11bb22cc33dd44ee55ff66aa77bb88cc99dd00',
}))

vi.mock('../src/config', () => ({
  config: { stablecoinEnabled: false, stablecoinAsset: '' },
}))

vi.mock('../src/services/chain-config', () => ({
  CHAINS: {
    sepolia: { chainId: 11155111 },
    bsc: { chainId: 56 },
  },
  SETTLEMENT_CHAINS: ['sepolia', 'bsc'],
  normalizeChainIn: (input: unknown, allowed: string[], fallback?: string) => {
    const value = String(input ?? '').trim().toLowerCase()
    if (!value) return fallback ?? allowed[0]
    return allowed.includes(value) ? value : null
  },
  x402ChainKey: () => 'bsc',
  x402CollectorFor: (chain: string) =>
    chain === 'sepolia' || chain === 'bsc'
      ? { payTo: '0x0000000000000000000000000000000000000001', priceWei: AMOUNT, maxAmountWei: '', source: 'per-chain' }
      : null,
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('../src/services/x402', () => ({
  x402Available: () => true,
  verifyAndCredit: state.verify,
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('INSERT INTO payment_settlements')) {
        const [reference, chainId, chain, payer, amountWei, asset, method, metadata, , jobId, milestoneId] = params
        if (state.settlements.has(reference)) return { rowCount: 0, rows: [] }
        const row = {
          reference,
          chain_id: chainId,
          chain,
          payer,
          amount_wei: amountWei,
          asset,
          method,
          metadata: metadata ? JSON.parse(metadata) : null,
          settled_at: new Date('2026-10-20T00:00:00.000Z'),
          job_id: jobId ?? null,
          milestone_id: milestoneId ?? null,
        }
        state.settlements.set(reference, row)
        return { rowCount: 1, rows: [row] }
      }
      if (sql.includes('FROM payment_settlements')) {
        const row = state.settlements.get(params[0])
        return { rowCount: row ? 1 : 0, rows: row ? [row] : [] }
      }
      if (sql.includes('FROM x402_payments')) {
        return { rowCount: 1, rows: [{ from_address: state.payer }] }
      }
      return { rowCount: 0, rows: [] }
    },
  }),
}))

import paymentRouter from '../src/routes/payment'

const app = express()
app.use(express.json())
app.use('/api/v1/payment', paymentRouter)

beforeEach(() => {
  state.settlements.clear()
  state.verify.mockReset()
  state.verify.mockResolvedValue(BigInt(AMOUNT))
})

describe('GET /api/v1/payment/x402/supported', () => {
  it('声明 verifyOnly / 无 settle / v1+v2 / exact+upto / 链与资产', async () => {
    const res = await request(app).get('/api/v1/payment/x402/supported')
    expect(res.status).toBe(200)
    expect(res.body.verifyOnly).toBe(true)
    expect(res.body.settle).toBe(false)
    expect(res.body.x402Versions).toEqual([1, 2])
    expect(res.body.schemes).toEqual(['exact', 'upto'])
    expect(res.body.chains).toEqual([
      { chain: 'sepolia', chainId: 11155111, network: 'eip155:11155111', assets: ['0x0000000000000000000000000000000000000000'] },
      { chain: 'bsc', chainId: 56, network: 'eip155:56', assets: ['0x0000000000000000000000000000000000000000'] },
    ])
  })
})

describe('POST /api/v1/payment/x402/verify', () => {
  it('验链成功 → 记录结算并返回契约字段（不含 txHash）', async () => {
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'bsc', metadata: { agentId: 7 } })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      reference: TX,
      chainId: 56,
      chain: 'bsc',
      payer: PAYER,
      amountWei: AMOUNT,
      asset: '0x0000000000000000000000000000000000000000',
      method: 'x402',
      metadata: { agentId: 7 },
      idempotent: false,
    })
    expect(res.body).not.toHaveProperty('txHash')
    expect(state.verify).toHaveBeenCalledWith(TX, 'bsc')
  })

  it('带 jobId 的结算 → 单阶段 job 隐式 milestoneId=0', async () => {
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'bsc', jobId: 'job-42' })

    expect(res.status).toBe(200)
    expect(res.body.jobId).toBe('job-42')
    expect(res.body.milestoneId).toBe(0)
  })

  it('带 jobId + milestoneId 的结算 → 原样记录里程碑归属', async () => {
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'bsc', jobId: 'job-42', milestoneId: 2 })

    expect(res.status).toBe(200)
    expect(res.body.jobId).toBe('job-42')
    expect(res.body.milestoneId).toBe(2)
  })

  it('普通支付不带 job 归属 → 响应不含 jobId / milestoneId', async () => {
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'bsc' })

    expect(res.status).toBe(200)
    expect(res.body).not.toHaveProperty('jobId')
    expect(res.body).not.toHaveProperty('milestoneId')
  })

  it('jobId 超过 64 字符 → 400，且不落结算', async () => {
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'bsc', jobId: 'j'.repeat(65) })

    expect(res.status).toBe(400)
    expect(res.body.error).toContain('at most 64')
    expect(state.settlements.size).toBe(0)
  })

  it('相同 reference 重复提交 → 不重复验链 / 入账，返回首次结果', async () => {
    await request(app).post('/api/v1/payment/x402/verify').send({ txHash: TX, chain: 'bsc' })
    const again = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'bsc' })

    expect(again.status).toBe(200)
    expect(again.body.idempotent).toBe(true)
    expect(again.body.amountWei).toBe(AMOUNT)
    expect(state.verify).toHaveBeenCalledTimes(1)
  })

  it('reference 超过 100 字符 → 400', async () => {
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, reference: 'r'.repeat(101), chain: 'bsc' })

    expect(res.status).toBe(400)
    expect(res.body.error).toContain('at most 100')
    expect(state.verify).not.toHaveBeenCalled()
  })

  it('交易不是有效 x402 付款 → 422，且不落结算', async () => {
    state.verify.mockResolvedValueOnce(null)
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'bsc' })

    expect(res.status).toBe(422)
    expect(state.settlements.size).toBe(0)
  })

  it('未开通的链 → 400', async () => {
    const res = await request(app)
      .post('/api/v1/payment/x402/verify')
      .send({ txHash: TX, chain: 'ethereum' })

    expect(res.status).toBe(400)
    expect(state.verify).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/payment/settlement/:reference', () => {
  it('已结算 → 200 读回；未结算 → 404', async () => {
    await request(app).post('/api/v1/payment/x402/verify').send({ txHash: TX, chain: 'bsc' })

    const hit = await request(app).get(`/api/v1/payment/settlement/${TX}`)
    expect(hit.status).toBe(200)
    expect(hit.body.reference).toBe(TX)
    expect(hit.body.settledAt).toBe('2026-10-20T00:00:00.000Z')
    expect(hit.body).not.toHaveProperty('txHash')

    const miss = await request(app).get('/api/v1/payment/settlement/unknown-ref')
    expect(miss.status).toBe(404)
  })
})
