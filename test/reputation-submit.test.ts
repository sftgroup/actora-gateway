// ---------------------------------------------------------------------------
// P4.2 submitSettlement 单测
// ---------------------------------------------------------------------------
// 覆盖：链非法 / Oracle 未部署 / body 非法 / 结算不存在 / 字段不符 / 验签失败 /
// 幂等命中 / writer 未配置 / 合约 AlreadyUsed / 正常提交参数 + 触发镜像。
// 链上写入与镜像全部 mock，绝不触网。
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { privateKeyToAccount } from 'viem/accounts'
import type { Hex } from 'viem'

const ORACLE = vi.hoisted(() => '0x00000000000000000000000000000000000000a1')
const PAYER_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const OTHER_PK = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba'
const REF = 'settle-ref-001'
const TX = `0x${'ab'.repeat(32)}` as Hex
const ZERO = '0x0000000000000000000000000000000000000000'

const queryMock = vi.hoisted(() => vi.fn())
const writeContractMock = vi.hoisted(() => vi.fn())
const getSettlementMock = vi.hoisted(() => vi.fn())
const mirrorMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config')>()
  return {
    config: {
      ...actual.config,
      settlementWriterPrivateKey: `0x${'11'.repeat(32)}`,
    },
  }
})

vi.mock('../src/services/chain-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/chain-config')>()
  return {
    ...actual,
    CHAINS: {
      ...actual.CHAINS,
      bsc: { ...actual.CHAINS.bsc, paymentReputationOracle: ORACLE },
    },
    rpcTransport: () => ({}),
  }
})

vi.mock('../src/services/reputation-mirror', () => ({
  mirrorSubmission: mirrorMock,
}))

vi.mock('../src/services/chain-data-reader', () => ({ log: logMock }))

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return {
    ...actual,
    createWalletClient: () => ({ writeContract: writeContractMock }),
  }
})

import { config } from '../src/config'
import { CHAINS } from '../src/services/chain-config'
import { bindPaymentSettlementsPort } from '../src/shared/contracts'
import type { SettlementRecord } from '../src/services/payment-settlements'
import {
  buildSettlementProof,
  ReputationSubmitError,
  settlementProofTypedData,
  submitSettlement,
} from '../src/services/reputation-submit'

const payer = privateKeyToAccount(PAYER_PK)
const other = privateKeyToAccount(OTHER_PK)

function settlement(overrides: Partial<SettlementRecord> = {}): SettlementRecord {
  return {
    reference: REF,
    chainId: CHAINS.bsc.chainId,
    chain: 'bsc',
    payer: payer.address.toLowerCase(),
    amountWei: '1000000000000000000',
    asset: ZERO,
    method: 'x402',
    metadata: { agentId: 7 },
    settledAt: '2026-10-21T00:00:00.000Z',
    ...overrides,
  }
}

async function signProof(
  record: SettlementRecord,
  signer: ReturnType<typeof privateKeyToAccount>,
  body: { agentId: number; payer: string },
  opts: { rail?: string } = {},
): Promise<Hex> {
  const proof = buildSettlementProof({
    agentId: body.agentId,
    payer: body.payer,
    settlement: record,
    rail: opts.rail,
  })
  const typed = settlementProofTypedData('bsc', ORACLE, proof)
  return signer.signTypedData({
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
  })
}

interface SubmissionRow {
  reference: string
  chain: string
  agent_id: number
  payer: string
  amount_wei: string
  tx_hash: string | null
  status: string
  error: string | null
}

/** DB mock：处理幂等查询 / 占位插入 / 状态更新。 */
function setupDb(existing: SubmissionRow | null = null) {
  let row = existing
  queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM reputation_submissions WHERE chain = $1 AND reference = $2')) {
      return { rows: row ? [row] : [] }
    }
    if (sql.includes('INSERT INTO reputation_submissions')) {
      if (row) return { rows: [] }
      row = {
        reference: String(params?.[0]),
        chain: String(params?.[1]),
        agent_id: Number(params?.[2]),
        payer: String(params?.[3]),
        amount_wei: String(params?.[4]),
        tx_hash: null,
        status: 'pending',
        error: null,
      }
      return { rows: [{ id: 1 }] }
    }
    if (sql.includes('UPDATE reputation_submissions')) {
      if (row && sql.includes("status = 'submitted'")) {
        row = { ...row, status: 'submitted', tx_hash: String(params?.[2] ?? row.tx_hash) }
      } else if (row && sql.includes("status = 'failed'")) {
        row = { ...row, status: 'failed', error: String(params?.[2] ?? '') }
      }
      return { rows: [] }
    }
    return { rows: [] }
  })
  return () => row
}

async function validBody(record = settlement(), overrides: Record<string, unknown> = {}) {
  const body = {
    chain: 'bsc',
    agentId: 7,
    reference: REF,
    payer: record.payer,
    deadline: Math.floor(Date.now() / 1000) + 600,
    amountWei: record.amountWei,
    ...overrides,
  }
  const payerSignature =
    typeof overrides.payerSignature === 'string'
      ? (overrides.payerSignature as Hex)
      : await signProof(record, payer, { agentId: Number(overrides.agentId ?? 7), payer: String(body.payer) })
  return { ...body, payerSignature }
}

async function expectCode(promise: Promise<unknown>, code: string, status: number) {
  await expect(promise).rejects.toBeInstanceOf(ReputationSubmitError)
  await promise.catch((err) => {
    expect(err.code).toBe(code)
    expect(err.status).toBe(status)
  })
}

beforeEach(() => {
  queryMock.mockReset()
  writeContractMock.mockReset()
  getSettlementMock.mockReset()
  bindPaymentSettlementsPort({ getSettlement: getSettlementMock })
  mirrorMock.mockReset()
  mirrorMock.mockResolvedValue({ ok: true, status: 'mirrored' })
  writeContractMock.mockResolvedValue(TX)
  ;(config as any).settlementWriterPrivateKey = `0x${'11'.repeat(32)}`
})

describe('P4.2 submitSettlement — 校验顺序', () => {
  it('链非法 → INVALID_CHAIN（不读库）', async () => {
    await expectCode(submitSettlement({ chain: 'nope' }), 'INVALID_CHAIN', 400)
    expect(getSettlementMock).not.toHaveBeenCalled()
  })

  it('Oracle 未部署 → ORACLE_NOT_CONFIGURED 409', async () => {
    const body = await validBody()
    await expectCode(
      submitSettlement({ ...body, chain: 'sepolia' }),
      'ORACLE_NOT_CONFIGURED',
      409,
    )
    expect(getSettlementMock).not.toHaveBeenCalled()
  })

  it('body 缺字段 / 签名格式错 → INVALID_BODY 400', async () => {
    await expectCode(submitSettlement({ chain: 'bsc' }), 'INVALID_BODY', 400)
    const body = await validBody()
    await expectCode(
      submitSettlement({ ...body, payerSignature: '0xdeadbeef' }),
      'INVALID_BODY',
      400,
    )
  })

  it('deadline 过期 → INVALID_BODY 400', async () => {
    const body = await validBody(settlement(), { deadline: 1 })
    await expectCode(submitSettlement(body), 'INVALID_BODY', 400)
  })

  it('PC-4 结算不存在 → SETTLEMENT_NOT_FOUND 404', async () => {
    getSettlementMock.mockResolvedValue(null)
    const body = await validBody()
    await expectCode(submitSettlement(body), 'SETTLEMENT_NOT_FOUND', 404)
  })

  it('payer 与结算记录不一致 → FIELD_MISMATCH 409', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    const body = await validBody(record, { payer: other.address })
    await expectCode(submitSettlement(body), 'FIELD_MISMATCH', 409)
  })

  it('agentId 与结算 metadata 不一致 → FIELD_MISMATCH 409', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    const body = await validBody(record, { agentId: 8 })
    await expectCode(submitSettlement(body), 'FIELD_MISMATCH', 409)
  })

  it('amountWei 与结算记录不一致 → FIELD_MISMATCH 409', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    const body = await validBody(record, { amountWei: '2' })
    await expectCode(submitSettlement(body), 'FIELD_MISMATCH', 409)
  })

  it('签名恢复地址 ≠ payer → BAD_SIGNATURE 400', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    const body = await validBody(record)
    const wrongSig = await signProof(record, other, { agentId: 7, payer: record.payer })
    await expectCode(submitSettlement({ ...body, payerSignature: wrongSig }), 'BAD_SIGNATURE', 400)
  })
})

describe('P4.2 submitSettlement — 提交与幂等', () => {
  it('正常提交：调用 Oracle.submitSettlement(proof, signature) 并异步入镜', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    const getRow = setupDb(null)
    const body = await validBody(record)

    const result = await submitSettlement(body)

    expect(result).toMatchObject({
      reference: REF,
      chain: 'bsc',
      agentId: 7,
      status: 'submitted',
      txHash: TX,
      idempotent: false,
    })
    expect(writeContractMock).toHaveBeenCalledTimes(1)
    const call = writeContractMock.mock.calls[0][0]
    expect(call.address).toBe(ORACLE)
    expect(call.functionName).toBe('submitSettlement')
    const [proofArg, sigArg] = call.args
    expect(sigArg).toBe(body.payerSignature)
    expect(proofArg).toEqual({
      agentId: 7n,
      payer: record.payer,
      asset: ZERO,
      amount: 1000000000000000000n,
      rail: 'x402',
      taskRef: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      settlementRef: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      settledAt: 1792540800n,
    })
    expect(getRow()?.status).toBe('submitted')
    // 异步触发镜像（microtask）
    await Promise.resolve()
    expect(mirrorMock).toHaveBeenCalledWith({ chain: 'bsc', agentId: 7, reference: REF })
  })

  it('同 reference 已提交 → 幂等返回首次结果，不发交易、不重复镜像', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    setupDb({
      reference: REF,
      chain: 'bsc',
      agent_id: 7,
      payer: record.payer,
      amount_wei: record.amountWei,
      tx_hash: TX,
      status: 'mirrored',
      error: null,
    })
    const body = await validBody(record)

    const result = await submitSettlement(body)

    expect(result).toMatchObject({ status: 'mirrored', txHash: TX, idempotent: true })
    expect(writeContractMock).not.toHaveBeenCalled()
    expect(mirrorMock).not.toHaveBeenCalled()
  })

  it('上次提交失败（status=failed）→ 允许重试并重新广播', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    setupDb({
      reference: REF,
      chain: 'bsc',
      agent_id: 7,
      payer: record.payer,
      amount_wei: record.amountWei,
      tx_hash: null,
      status: 'failed',
      error: 'insufficient funds for gas',
    })
    const body = await validBody(record)

    const result = await submitSettlement(body)

    expect(result).toMatchObject({ status: 'submitted', txHash: TX, idempotent: false })
    expect(writeContractMock).toHaveBeenCalledTimes(1)
  })

  it('writer 未配置 → WRITER_NOT_CONFIGURED 503', async () => {
    ;(config as any).settlementWriterPrivateKey = ''
    getSettlementMock.mockResolvedValue(settlement())
    setupDb(null)
    const body = await validBody()
    await expectCode(submitSettlement(body), 'WRITER_NOT_CONFIGURED', 503)
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('合约已记账（SettlementAlreadyUsed）→ ALREADY_SUBMITTED 409', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    setupDb(null)
    writeContractMock.mockRejectedValueOnce(new Error('reverted: Oracle__SettlementAlreadyUsed'))
    const body = await validBody(record)
    await expectCode(submitSettlement(body), 'ALREADY_SUBMITTED', 409)
  })

  it('广播失败 → SUBMIT_FAILED 502，DB 状态 failed', async () => {
    const record = settlement()
    getSettlementMock.mockResolvedValue(record)
    const getRow = setupDb(null)
    writeContractMock.mockRejectedValueOnce(new Error('insufficient funds for gas'))
    const body = await validBody(record)
    await expectCode(submitSettlement(body), 'SUBMIT_FAILED', 502)
    expect(getRow()?.status).toBe('failed')
  })
})
