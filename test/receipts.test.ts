// Actora Gateway — 调用回执单测（065）
// 覆盖：哈希稳定性、EIP-712 签发与验签、幂等、rail 反查、查询参数缺失时的短路。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { privateKeyToAccount } from 'viem/accounts'
import type { Hex } from 'viem'

const queryMock = vi.hoisted(() => vi.fn())
const configMock = vi.hoisted(() => ({ config: { settlementWriterPrivateKey: '' } }))
const entitlementMock = vi.hoisted(() => vi.fn())
const subscriptionMock = vi.hoisted(() => vi.fn())
const dispatchMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/config', () => configMock)
vi.mock('../src/services/chain-config', () => ({
  CHAINS: { bsc: { chainId: 56 }, ethereum: { chainId: 1 }, base: { chainId: 8453 }, sepolia: { chainId: 11155111 } },
}))
vi.mock('../src/services/webhooks', () => ({ dispatchEvent: dispatchMock }))

import {
  RECEIPT_TAG,
  getReceipt,
  issueA2ATaskReceipt,
  issueReceipt,
  issueRunReceipt,
  issueX402CallReceipt,
  listReceipts,
  listUnsignedReceipts,
  receiptHashOf,
  resolveReceiptRail,
  signStoredReceipt,
  verifyReceipt,
} from '../src/services/receipts'
import { bindEntitlementPort, bindSubscriptionAccessPort } from '../src/shared/contracts'

// Anvil #1 — 固定的测试私钥，只用于本地签名。
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex
const ISSUER = privateKeyToAccount(TEST_KEY).address

const receipts = new Map<string, Record<string, unknown>>()
const byIdempotency = new Map<string, Record<string, unknown>>()

function installDb(): void {
  queryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const s = String(sql)
    if (s.includes('INSERT INTO receipts')) {
      const idem = String(params[13] ?? '')
      if (idem && byIdempotency.has(idem)) return { rows: [], rowCount: 0 }
      const row = {
        receipt_id: params[0],
        chain: params[1],
        agent_id: params[2],
        kind: params[3],
        subject: params[4],
        rail: params[5],
        reference: params[6],
        amount_wei: params[7],
        pay_to: params[8],
        status: params[9],
        request_hash: params[10],
        response_hash: params[11],
        latency_ms: params[12],
        meta: JSON.parse(String(params[14])),
        issuer: params[15],
        signature: params[16],
        issued_at: params[17],
      }
      receipts.set(String(row.receipt_id), row)
      if (idem) byIdempotency.set(idem, row)
      return { rows: [row], rowCount: 1 }
    }
    if (s.includes('WHERE receipt_id = $1')) {
      const row = receipts.get(String(params[0]))
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (s.includes('WHERE idempotency_key = $1')) {
      const row = byIdempotency.get(String(params[0]))
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (s.includes('FROM agents WHERE chain')) return { rows: [], rowCount: 0 }
    // 补签查询：模拟「issuer / signature 为空」过滤。
    if (s.includes('issuer IS NULL')) {
      const rows = [...receipts.values()].filter((r) => !r.issuer && !r.signature)
      return { rows, rowCount: rows.length }
    }
    if (s.includes('FROM receipts')) return { rows: [...receipts.values()], rowCount: receipts.size }
    return { rows: [], rowCount: 0 }
  })
}

beforeEach(() => {
  receipts.clear()
  byIdempotency.clear()
  queryMock.mockReset()
  entitlementMock.mockReset().mockResolvedValue(false)
  subscriptionMock.mockReset().mockResolvedValue(false)
  dispatchMock.mockReset().mockResolvedValue(0)
  // resolveReceiptRail 经端口访问 G4/G2；用假端口绑定，不 mock accessor。
  bindEntitlementPort({ hasActive: entitlementMock, consume: vi.fn() })
  bindSubscriptionAccessPort({ hasSubscriptionAccess: subscriptionMock })
  configMock.config.settlementWriterPrivateKey = TEST_KEY
  installDb()
})

describe('receiptHashOf', () => {
  const base = {
    receiptId: '11111111-1111-4111-8111-111111111111',
    chain: 'bsc',
    agentId: 7,
    kind: 'run',
    subject: '0xabc',
    rail: 'subscription',
    reference: '',
    amountWei: '0',
    payTo: '',
    status: 'ok',
    requestHash: '',
    responseHash: '',
    latencyMs: null,
    issuedAt: 1700000000,
  }

  it('同一输入恒等，任一字段变化都改变哈希', () => {
    expect(receiptHashOf(base)).toBe(receiptHashOf({ ...base }))
    expect(receiptHashOf({ ...base, agentId: 8 })).not.toBe(receiptHashOf(base))
    expect(receiptHashOf({ ...base, status: 'error' })).not.toBe(receiptHashOf(base))
  })

  it('覆盖 tag 常量', () => {
    expect(RECEIPT_TAG).toBe('receipt-v1')
  })
})

describe('issueReceipt', () => {
  it('落库并带平台签名，同时派发 receipt.created 事件', async () => {
    const receipt = await issueReceipt({
      chain: 'bsc',
      agentId: 7,
      subject: '0xABC',
      rail: 'subscription',
      latencyMs: 1200,
      meta: { model: 'gpt-x', tokens: 42 },
    })

    expect(receipt).not.toBeNull()
    expect(receipt!.subject).toBe('0xabc') // 统一小写
    expect(receipt!.signed).toBe(true)
    expect(receipt!.issuer).toBe(ISSUER)
    expect(receipt!.meta).toEqual({ model: 'gpt-x', tokens: 42 })
    expect(dispatchMock).toHaveBeenCalledWith(
      'receipt.created',
      expect.objectContaining({ receiptId: receipt!.receiptId, chain: 'bsc', agentId: 7 }),
    )
  })

  it('idempotencyKey 相同时返回同一张回执且不重复派发', async () => {
    const first = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc', idempotencyKey: 'run-1' })
    const second = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc', idempotencyKey: 'run-1' })

    expect(second!.receiptId).toBe(first!.receiptId)
    expect(dispatchMock).toHaveBeenCalledTimes(1)
  })

  it('subject 为空 / unknown 时不签发，也不落库', async () => {
    expect(await issueReceipt({ chain: 'bsc', agentId: 7, subject: '' })).toBeNull()
    expect(await issueReceipt({ chain: 'bsc', agentId: 7, subject: 'unknown' })).toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('未配置签名私钥时落库为未签名回执', async () => {
    configMock.config.settlementWriterPrivateKey = ''
    const receipt = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc' })

    expect(receipt!.signed).toBe(false)
    expect(receipt!.issuer).toBe('')
    expect(receipt!.signature).toBe('')
  })
})

describe('verifyReceipt', () => {
  it('未改动 → valid，字段被改 → 验签失败', async () => {
    const receipt = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc', latencyMs: 10 })
    expect((await verifyReceipt(receipt!)).valid).toBe(true)

    const tampered = { ...receipt!, latencyMs: 999999 }
    const result = await verifyReceipt(tampered)
    expect(result.valid).toBe(false)
    expect(result.reason).toBe('bad-signature')
  })

  it('issuer 与期望不符 → signer-mismatch', async () => {
    const receipt = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc' })
    const other = privateKeyToAccount(
      '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as Hex,
    ).address

    const result = await verifyReceipt(receipt!, other)
    expect(result).toEqual({ valid: false, reason: 'signer-mismatch' })
  })

  it('未签名回执 → unsigned', async () => {
    const receipt = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc' })
    const unsigned = { ...receipt!, signature: '' }
    expect(await verifyReceipt(unsigned)).toEqual({ valid: false, reason: 'unsigned' })
  })
})

describe('补签（离线脚本共用）', () => {
  it('signStoredReceipt 重算哈希签名后可通过验签', async () => {
    configMock.config.settlementWriterPrivateKey = ''
    const unsigned = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc', latencyMs: 42 })
    expect((await verifyReceipt(unsigned!)).reason).toBe('unsigned')

    configMock.config.settlementWriterPrivateKey = TEST_KEY
    const { issuer, signature } = await signStoredReceipt(unsigned!)
    expect(issuer).toBe(ISSUER)
    expect(signature).not.toBe('')

    expect((await verifyReceipt({ ...unsigned!, issuer, signature, signed: true })).valid).toBe(true)
  })

  it('私钥缺失时补签返回空串（脚本据此判失败）', async () => {
    configMock.config.settlementWriterPrivateKey = ''
    const unsigned = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc' })
    expect(await signStoredReceipt(unsigned!)).toEqual({ issuer: '', signature: '' })
  })

  it('listUnsignedReceipts 只返回 issuer / signature 为空的行', async () => {
    configMock.config.settlementWriterPrivateKey = ''
    const unsigned = await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc' })

    configMock.config.settlementWriterPrivateKey = TEST_KEY
    await issueReceipt({ chain: 'bsc', agentId: 8, subject: '0xdef' })

    const rows = await listUnsignedReceipts({ chain: 'bsc', limit: 10 })
    expect(rows.map((r) => r.receiptId)).toEqual([unsigned!.receiptId])

    const [sql, params] = queryMock.mock.calls.at(-1)!
    expect(String(sql)).toContain("issuer IS NULL OR issuer = ''")
    expect(String(sql)).toContain('chain = $1')
    expect(params).toEqual(['bsc', 10])
  })
})

describe('issueA2ATaskReceipt（A2A 终态回执）', () => {
  it('kind=a2a、subject=发起地址、幂等键 a2a:<chain>:<taskId>', async () => {
    subscriptionMock.mockResolvedValue(true)
    const receipt = await issueA2ATaskReceipt({
      agentId: 12,
      subject: '0xABC',
      taskId: 42,
      latencyMs: 1500,
      meta: { taskType: 'audit' },
    })

    expect(receipt!.kind).toBe('a2a')
    expect(receipt!.subject).toBe('0xabc')
    expect(receipt!.chain).toBe('bsc')
    expect(receipt!.rail).toBe('subscription')
    expect(receipt!.latencyMs).toBe(1500)
    expect(receipt!.meta).toEqual({ taskId: 42, taskType: 'audit' })

    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO receipts'))!
    expect(insert[1][13]).toBe('a2a:bsc:42')
  })

  it('同一 taskId 重复签发返回同一张（worker 重跑不重复）', async () => {
    const first = await issueA2ATaskReceipt({ agentId: 12, subject: '0xabc', taskId: 42 })
    const second = await issueA2ATaskReceipt({ agentId: 12, subject: '0xabc', taskId: 42 })

    expect(second!.receiptId).toBe(first!.receiptId)
    expect(dispatchMock).toHaveBeenCalledTimes(1)
  })

  it('空 subject 直接返回 null（不查库）', async () => {
    expect(await issueA2ATaskReceipt({ agentId: 12, subject: '', taskId: 42 })).toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('getReceipt / listReceipts', () => {
  it('非法 UUID 直接返回 null（不查库）', async () => {
    expect(await getReceipt('not-a-uuid')).toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('无过滤条件时列表短路为空（不查库）', async () => {
    expect(await listReceipts({})).toEqual([])
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('按 subject 查询走 LOWER(subject)', async () => {
    await issueReceipt({ chain: 'bsc', agentId: 7, subject: '0xabc' })
    queryMock.mockClear()
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })

    await listReceipts({ subject: '0xABC', limit: 5 })

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('LOWER(subject) = $1')
    expect(params).toEqual(['0xabc', 5])
  })
})

describe('issueRunReceipt', () => {
  it('自营 agent（负 ID）回执统一记 chain=central', async () => {
    const receipt = await issueRunReceipt({ chain: 'bsc', agentId: -5, subject: '0xabc', latencyMs: 5 })
    expect(receipt!.chain).toBe('central')
    expect(receipt!.agentId).toBe(-5)
    expect(receipt!.kind).toBe('run')
  })

  it('subject 为空 / unknown 时不签发', async () => {
    expect(await issueRunReceipt({ chain: 'bsc', agentId: 7, subject: 'unknown' })).toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('issueX402CallReceipt（x402 按次结算回执）', () => {
  const TX = '0xaaa5784154fde8e8dbb6c59752295ac4a338378d96fe4af87e6da8f9ca6ad384'

  it('rail=per_call、reference=txHash、幂等键 x402:<chain>:<txHash>', async () => {
    const receipt = await issueX402CallReceipt({
      chain: 'base',
      agentId: 7,
      payer: '0xABC',
      amountWei: '10000',
      payTo: '0xdef',
      txHash: TX,
      latencyMs: 800,
    })

    expect(receipt!.rail).toBe('per_call')
    expect(receipt!.kind).toBe('run')
    expect(receipt!.status).toBe('ok')
    expect(receipt!.subject).toBe('0xabc')
    expect(receipt!.reference).toBe(TX)
    expect(receipt!.amountWei).toBe('10000')
    expect(receipt!.payTo).toBe('0xdef')
    expect(receipt!.latencyMs).toBe(800)

    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO receipts'))!
    expect(insert[1][13]).toBe(`x402:base:${TX}`)
  })

  it('同一 txHash 重放不重复签发（网关重试幂等）', async () => {
    const args = { chain: 'base', agentId: 7, payer: '0xabc', amountWei: '1', payTo: '0xdef', txHash: TX }
    const first = await issueX402CallReceipt(args)
    const second = await issueX402CallReceipt(args)

    expect(second!.receiptId).toBe(first!.receiptId)
    expect(dispatchMock).toHaveBeenCalledTimes(1)
  })

  it('付款后执行失败记 status=error（只降声誉，不补偿）', async () => {
    const receipt = await issueX402CallReceipt({
      chain: 'base',
      agentId: 7,
      payer: '0xabc',
      amountWei: '1',
      payTo: '0xdef',
      txHash: TX,
      status: 'error',
    })
    expect(receipt!.status).toBe('error')
  })

  it('自营 agent（负 ID）回执 chain=central，幂等键仍用实际结算链', async () => {
    const receipt = await issueX402CallReceipt({
      chain: 'base',
      agentId: -5,
      payer: '0xabc',
      amountWei: '1',
      payTo: '0xdef',
      txHash: TX,
    })
    expect(receipt!.chain).toBe('central')

    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO receipts'))!
    expect(insert[1][13]).toBe(`x402:base:${TX}`)
  })

  it('payer 为空 / unknown / 无 txHash 直接返回 null（不查库）', async () => {
    const base = { chain: 'base', agentId: 7, amountWei: '1', payTo: '0xdef', txHash: TX }
    expect(await issueX402CallReceipt({ ...base, payer: '' })).toBeNull()
    expect(await issueX402CallReceipt({ ...base, payer: 'unknown' })).toBeNull()
    expect(await issueX402CallReceipt({ ...base, payer: '0xabc', txHash: '' })).toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('resolveReceiptRail', () => {
  it('owner → entitlement → subscription → none', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 })
    expect(await resolveReceiptRail('0xabc', 'bsc', 7)).toBe('owner')

    entitlementMock.mockResolvedValueOnce(true)
    expect(await resolveReceiptRail('0xabc', 'bsc', 7)).toBe('entitlement')

    subscriptionMock.mockResolvedValueOnce(true)
    expect(await resolveReceiptRail('0xabc', 'bsc', 7)).toBe('subscription')

    expect(await resolveReceiptRail('0xabc', 'bsc', 7)).toBe('none')
  })

  it('自营 agent（负 ID）按 central 查授权', async () => {
    entitlementMock.mockResolvedValueOnce(true)
    expect(await resolveReceiptRail('0xabc', 'central', -3)).toBe('entitlement')
    expect(entitlementMock).toHaveBeenCalledWith('0xabc', -3, 'central')
  })
})
