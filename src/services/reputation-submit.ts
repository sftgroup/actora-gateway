// ---------------------------------------------------------------------------
// Actora Gateway — P4.2 submitSettlement API（PaymentReputationOracle）
// ---------------------------------------------------------------------------
// 端点：POST /api/v1/reputation/submit-settlement
//   body: { chain, agentId, reference, payer, payerSignature, deadline,
//           amountWei?, metadata? }
//
// 校验顺序（与任务单一致）：
//   1. chain 合法（INVALID_CHAIN）
//   2. 该链 PaymentReputationOracle 已部署（ORACLE_NOT_CONFIGURED）
//   3. 请求体字段格式（INVALID_BODY；deadline 过期同列）
//   4. PC-4 getSettlement(reference) 反查（SETTLEMENT_NOT_FOUND）
//   5. 付款方 EIP-712 验签（BAD_SIGNATURE）
//      domain = { name:'ActoraPaymentSettlement', version:'1', chainId,
//                 verifyingContract: Oracle }，逐字对齐合约构造函数
//      EIP712("ActoraPaymentSettlement", "1")。
//   6. 逐字段核对 payer / agentId / amount / chainId（FIELD_MISMATCH）
//   7. 幂等：同 (chain, reference) 已提交 → 直接返回首次结果
//   8. writer 私钥（WRITER_NOT_CONFIGURED，503）
//   9. 平台 writer 调 Oracle.submitSettlement(proof, signature)
//
// ⚠️ deadline 不在合约结构体内（合约只看 settlementRef 幂等），它只是网关侧
// 的请求有效期护栏；付款方签名对象必须是完整 SettlementProof（字段取自
// PC-4 结算记录），因此 signature 需在调用前按 getSettlement 的返回值构造。
// ---------------------------------------------------------------------------

import {
  createWalletClient,
  keccak256,
  recoverTypedDataAddress,
  stringToHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from '../config'
import { getPool } from '../lib/db'
import { CHAINS, normalizeChain, rpcTransport, type ChainKey } from './chain-config'
import { log } from './chain-data-reader'
import { oracleAddressFor } from './reputation-chain'
import { mirrorSubmission } from './reputation-mirror'
import { paymentSettlementsPort, type SettlementLike } from '../shared/contracts'

/** Oracle EIP-712 域（与合约 `EIP712("ActoraPaymentSettlement","1")` 逐字一致）。 */
export const SETTLEMENT_PROOF_DOMAIN_NAME = 'ActoraPaymentSettlement'
export const SETTLEMENT_PROOF_DOMAIN_VERSION = '1'

export const SETTLEMENT_PROOF_TYPES = {
  SettlementProof: [
    { name: 'agentId', type: 'uint256' },
    { name: 'payer', type: 'address' },
    { name: 'asset', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'rail', type: 'string' },
    { name: 'taskRef', type: 'bytes32' },
    { name: 'settlementRef', type: 'bytes32' },
    { name: 'settledAt', type: 'uint64' },
  ],
} as const

/** PaymentReputationOracle.submitSettlement / getPaymentReputation / getSettlement。 */
export const PAYMENT_REPUTATION_ORACLE_WRITE_ABI = [
  {
    type: 'function',
    name: 'submitSettlement',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'proof',
        type: 'tuple',
        components: [
          { name: 'agentId', type: 'uint256' },
          { name: 'payer', type: 'address' },
          { name: 'asset', type: 'address' },
          { name: 'amount', type: 'uint256' },
          { name: 'rail', type: 'string' },
          { name: 'taskRef', type: 'bytes32' },
          { name: 'settlementRef', type: 'bytes32' },
          { name: 'settledAt', type: 'uint64' },
        ],
      },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [],
  },
] as const

export type ReputationSubmitErrorCode =
  | 'INVALID_CHAIN'
  | 'INVALID_BODY'
  | 'ORACLE_NOT_CONFIGURED'
  | 'WRITER_NOT_CONFIGURED'
  | 'BAD_SIGNATURE'
  | 'SETTLEMENT_NOT_FOUND'
  | 'FIELD_MISMATCH'
  | 'ALREADY_SUBMITTED'
  | 'SUBMIT_FAILED'

export class ReputationSubmitError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ReputationSubmitErrorCode,
    message: string,
    public readonly detail?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ReputationSubmitError'
  }
}

export interface SettlementProofMessage {
  agentId: bigint
  payer: Address
  asset: Address
  amount: bigint
  rail: string
  taskRef: Hex
  settlementRef: Hex
  settledAt: bigint
}

export interface SubmitSettlementInput {
  chain: ChainKey
  agentId: number
  reference: string
  payer: string
  payerSignature: string
  deadline: number
  amountWei?: string
  metadata?: Record<string, unknown>
}

export interface SubmitSettlementResult {
  reference: string
  chain: ChainKey
  agentId: number
  payer: string
  amountWei: string
  status: string
  txHash: string | null
  idempotent: boolean
}

interface SubmissionRow {
  reference: string
  chain: string
  agent_id: string | number
  payer: string
  amount_wei: string | number
  tx_hash: string | null
  status: string
  error: string | null
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/

/** 稳定 settlementRef：keccak256(utf8(reference))，与 SettlementRegistry 中继一致。 */
export function settlementRefFor(reference: string): Hex {
  return keccak256(stringToHex(reference))
}

/** EIP-712 签名对象（domain + types + message）——供付款方/第三方复算。 */
export function settlementProofTypedData(
  chain: ChainKey,
  oracle: string,
  message: SettlementProofMessage,
) {
  return {
    domain: {
      name: SETTLEMENT_PROOF_DOMAIN_NAME,
      version: SETTLEMENT_PROOF_DOMAIN_VERSION,
      chainId: CHAINS[chain].chainId,
      verifyingContract: oracle as Address,
    },
    types: SETTLEMENT_PROOF_TYPES,
    primaryType: 'SettlementProof' as const,
    message,
  }
}

/** 由 PC-4 结算记录 + 请求参数构造合约结构体（字段顺序与合约一致）。 */
export function buildSettlementProof(input: {
  agentId: number
  payer: string
  settlement: SettlementLike
  rail?: string
  taskRef?: string
}): SettlementProofMessage {
  const meta = (input.settlement.metadata ?? {}) as Record<string, unknown>
  const metaRail = typeof meta.rail === 'string' ? meta.rail.trim() : ''
  const method = String(input.settlement.method ?? '').trim()
  const rail = (input.rail?.trim() || metaRail || method).trim()

  const taskRefRaw = (input.taskRef ?? '').trim()
  const taskRef = (taskRefRaw || settlementRefFor(input.settlement.reference)) as Hex

  const settledMs = Date.parse(input.settlement.settledAt)
  if (!Number.isFinite(settledMs)) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'settlement settledAt is invalid')
  }

  return {
    agentId: BigInt(input.agentId),
    payer: input.payer as Address,
    asset: input.settlement.asset as Address,
    amount: BigInt(input.settlement.amountWei),
    rail,
    taskRef,
    settlementRef: settlementRefFor(input.settlement.reference),
    settledAt: BigInt(Math.floor(settledMs / 1000)),
  }
}

interface ParsedBody {
  chain: ChainKey
  agentId: number
  reference: string
  payer: string
  payerSignature: Hex
  deadline: number
  amountWei?: string
  metadata?: Record<string, unknown>
}

/** 仅解析链（校验顺序：链 → Oracle → 其余 body 字段）。 */
function parseChainOnly(body: unknown): ChainKey {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'request body must be a JSON object')
  }
  const chainRaw = String((body as Record<string, unknown>).chain ?? '').trim()
  const chain = chainRaw ? normalizeChain(chainRaw) : null
  if (!chain) {
    throw new ReputationSubmitError(400, 'INVALID_CHAIN', `invalid chain "${chainRaw}"`)
  }
  return chain
}

/** 字段格式校验（不触网）。 */
export function parseSubmitBody(body: unknown): ParsedBody {
  const chain = parseChainOnly(body)
  const raw = body as Record<string, unknown>

  const agentIdRaw = String(raw.agentId ?? '').trim()
  const agentId = /^\d+$/.test(agentIdRaw) ? Number(agentIdRaw) : NaN
  if (!Number.isSafeInteger(agentId) || agentId < 0) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'agentId must be a non-negative integer')
  }

  const reference = String(raw.reference ?? '').trim()
  if (!reference || reference.length > 100) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'reference must be 1..100 characters')
  }

  const payer = String(raw.payer ?? '').trim()
  if (!ADDRESS_RE.test(payer)) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'payer must be a 20-byte hex address')
  }

  const payerSignature = String(raw.payerSignature ?? '').trim()
  if (!SIGNATURE_RE.test(payerSignature)) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'payerSignature must be a 65-byte hex signature')
  }

  const deadlineRaw = String(raw.deadline ?? '').trim()
  const deadline = /^\d+$/.test(deadlineRaw) ? Number(deadlineRaw) : NaN
  if (!Number.isSafeInteger(deadline) || deadline <= 0) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'deadline must be a unix timestamp (seconds)')
  }
  if (deadline * 1000 <= Date.now()) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'deadline expired')
  }

  let amountWei: string | undefined
  if (raw.amountWei !== undefined && raw.amountWei !== null && String(raw.amountWei).trim() !== '') {
    amountWei = String(raw.amountWei).trim()
    if (!/^\d+$/.test(amountWei)) {
      throw new ReputationSubmitError(400, 'INVALID_BODY', 'amountWei must be a decimal integer string')
    }
  }

  let metadata: Record<string, unknown> | undefined
  if (raw.metadata !== undefined && raw.metadata !== null) {
    if (typeof raw.metadata !== 'object' || Array.isArray(raw.metadata)) {
      throw new ReputationSubmitError(400, 'INVALID_BODY', 'metadata must be an object')
    }
    metadata = raw.metadata as Record<string, unknown>
  }

  const taskRef = metadata?.taskRef
  if (taskRef !== undefined && (typeof taskRef !== 'string' || !BYTES32_RE.test(taskRef))) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'metadata.taskRef must be a 32-byte hex value')
  }
  if (metadata?.rail !== undefined && (typeof metadata.rail !== 'string' || !metadata.rail.trim())) {
    throw new ReputationSubmitError(400, 'INVALID_BODY', 'metadata.rail must be a non-empty string')
  }

  return { chain, agentId, reference, payer, payerSignature: payerSignature as Hex, deadline, amountWei, metadata }
}

function agentIdFromSettlement(record: SettlementLike): number | null {
  const raw = (record.metadata as Record<string, unknown> | undefined)?.agentId
  if (typeof raw !== 'number' && typeof raw !== 'string') return null
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return null
  const id = Number(text)
  return Number.isSafeInteger(id) && id >= 0 ? id : null
}

/** 逐字段核对（PC-4 记录 vs 请求）。不一致抛 FIELD_MISMATCH。 */
function assertFieldsMatch(parsed: ParsedBody, record: SettlementLike): void {
  const mismatches: Record<string, unknown> = {}

  if (record.chain !== parsed.chain) mismatches.chain = { expected: parsed.chain, actual: record.chain }

  const chainId = CHAINS[parsed.chain].chainId
  if (Number(record.chainId) !== chainId) mismatches.chainId = { expected: chainId, actual: record.chainId }

  if (String(record.payer).toLowerCase() !== parsed.payer.toLowerCase()) {
    mismatches.payer = { expected: parsed.payer.toLowerCase(), actual: String(record.payer).toLowerCase() }
  }

  const settledAgentId = agentIdFromSettlement(record)
  if (settledAgentId === null || settledAgentId !== parsed.agentId) {
    mismatches.agentId = { expected: parsed.agentId, actual: settledAgentId }
  }

  const amount = /^\d+$/.test(String(record.amountWei)) ? BigInt(String(record.amountWei)) : null
  if (amount === null) mismatches.amount = { expected: 'decimal integer', actual: record.amountWei }
  else if (parsed.amountWei !== undefined && amount !== BigInt(parsed.amountWei)) {
    mismatches.amount = { expected: amount.toString(), actual: parsed.amountWei }
  }

  const metaRail = (record.metadata as Record<string, unknown> | undefined)?.rail
  const rail = (typeof metaRail === 'string' && metaRail.trim()) || String(record.method ?? '').trim()
  if (!rail) mismatches.rail = { expected: 'non-empty metadata.rail or method', actual: rail }
  else if (parsed.metadata?.rail !== undefined && String(parsed.metadata.rail).trim() !== rail) {
    mismatches.rail = { expected: rail, actual: parsed.metadata.rail }
  }

  if (!ADDRESS_RE.test(String(record.asset ?? ''))) {
    mismatches.asset = { expected: '20-byte hex address', actual: record.asset }
  }

  if (Object.keys(mismatches).length > 0) {
    throw new ReputationSubmitError(409, 'FIELD_MISMATCH', 'settlement record does not match request', mismatches)
  }
}

async function readSubmission(chain: ChainKey, reference: string): Promise<SubmissionRow | null> {
  const { rows } = await getPool().query(
    `SELECT reference, chain, agent_id, payer, amount_wei, tx_hash, status, error
       FROM reputation_submissions WHERE chain = $1 AND reference = $2`,
    [chain, reference],
  )
  return (rows[0] as SubmissionRow | undefined) ?? null
}

function existingResult(row: SubmissionRow, chain: ChainKey): SubmitSettlementResult {
  return {
    reference: row.reference,
    chain,
    agentId: Number(row.agent_id),
    payer: String(row.payer),
    amountWei: String(row.amount_wei),
    status: row.status,
    txHash: row.tx_hash,
    idempotent: true,
  }
}

function walletFor(chain: ChainKey) {
  const info = CHAINS[chain]
  const chainObj = {
    id: info.chainId,
    name: chain,
    nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [info.rpcUrl] } },
  }
  const account = privateKeyToAccount(config.settlementWriterPrivateKey as Hex)
  const wallet = createWalletClient({ chain: chainObj as any, transport: rpcTransport(chain) })
  return { wallet, account, chainObj }
}

/**
 * 提交一笔结算到 PaymentReputationOracle。
 * 失败以 ReputationSubmitError 抛出（路由统一映射为 HTTP 状态 + code）。
 */
export async function submitSettlement(body: unknown): Promise<SubmitSettlementResult> {
  // 1. 链合法 → 2. Oracle 已部署（其余字段格式校验放在其后，保持错误码优先级）。
  const chain = parseChainOnly(body)
  const oracle = oracleAddressFor(chain)
  if (!ADDRESS_RE.test(oracle)) {
    throw new ReputationSubmitError(
      409,
      'ORACLE_NOT_CONFIGURED',
      `PaymentReputationOracle is not configured for ${chain}`,
    )
  }

  const parsed = parseSubmitBody(body)

  // 端口在使用点取：调用方 routes/reputation-submit.ts 的 catch 对未知错误回 500，
  // 不把「未绑定」吞成成功；本函数此处的 try 从链上写入才开始，不含本调用。
  const record = await paymentSettlementsPort().getSettlement(parsed.reference)
  if (!record) {
    throw new ReputationSubmitError(404, 'SETTLEMENT_NOT_FOUND', `settlement "${parsed.reference}" not found`)
  }

  // 先做逐字段校对，再验签：字段不符时签名对象本身就是错的，报 FIELD_MISMATCH
  // 比 BAD_SIGNATURE 更可解释（避免用户误以为私钥/签名格式错误）。
  assertFieldsMatch(parsed, record)

  const proof = buildSettlementProof({
    agentId: parsed.agentId,
    payer: parsed.payer,
    settlement: record,
    rail: typeof parsed.metadata?.rail === 'string' ? parsed.metadata.rail : undefined,
    taskRef: typeof parsed.metadata?.taskRef === 'string' ? parsed.metadata.taskRef : undefined,
  })

  let recovered: Address
  try {
    recovered = await recoverTypedDataAddress({
      ...settlementProofTypedData(parsed.chain, oracle, proof),
      signature: parsed.payerSignature,
    })
  } catch (err) {
    throw new ReputationSubmitError(400, 'BAD_SIGNATURE', `signature could not be recovered: ${(err as Error).message}`)
  }
  if (recovered.toLowerCase() !== parsed.payer.toLowerCase()) {
    throw new ReputationSubmitError(400, 'BAD_SIGNATURE', 'signature does not match payer', {
      recovered,
      payer: parsed.payer.toLowerCase(),
    })
  }

  // 幂等：同 (chain, reference) 已有成功结果（含 mirrored / mirror_failed）→ 返回首次结果；
  // 上次上链失败（status='failed'）允许重试：重新占位后再次广播。
  const existing = await readSubmission(parsed.chain, parsed.reference)
  if (existing && existing.status !== 'failed') {
    if (existing.status === 'pending') {
      throw new ReputationSubmitError(409, 'ALREADY_SUBMITTED', 'submission is in progress')
    }
    return existingResult(existing, parsed.chain)
  }

  if (!/^0x[0-9a-fA-F]{64}$/.test(config.settlementWriterPrivateKey)) {
    throw new ReputationSubmitError(503, 'WRITER_NOT_CONFIGURED', 'SETTLEMENT_WRITER_PRIVATE_KEY is not configured')
  }

  let claimed = false
  if (existing) {
    await getPool().query(
      `UPDATE reputation_submissions
          SET status = 'pending', error = NULL, tx_hash = NULL, updated_at = NOW()
        WHERE chain = $1 AND reference = $2`,
      [parsed.chain, parsed.reference],
    )
    claimed = true
  }

  if (!claimed) {
    const inserted = await getPool().query(
      `INSERT INTO reputation_submissions
         (reference, chain, agent_id, payer, amount_wei, status, submitted_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', NOW(), NOW())
       ON CONFLICT (chain, reference) DO NOTHING
       RETURNING id`,
      [parsed.reference, parsed.chain, parsed.agentId, parsed.payer.toLowerCase(), proof.amount.toString()],
    )
    if (inserted.rows.length === 0) {
      // 并发提交：另一个请求已占位。
      const raced = await readSubmission(parsed.chain, parsed.reference)
      if (raced && raced.status !== 'pending' && raced.status !== 'failed') {
        return existingResult(raced, parsed.chain)
      }
      throw new ReputationSubmitError(409, 'ALREADY_SUBMITTED', 'submission is in progress')
    }
  }

  const { wallet, account, chainObj } = walletFor(parsed.chain)

  try {
    const txHash = await wallet.writeContract({
      chain: chainObj as any,
      account,
      address: oracle as Address,
      abi: PAYMENT_REPUTATION_ORACLE_WRITE_ABI,
      functionName: 'submitSettlement',
      args: [proof, parsed.payerSignature],
    })
    await getPool().query(
      `UPDATE reputation_submissions
          SET status = 'submitted', tx_hash = $3, error = NULL, updated_at = NOW()
        WHERE chain = $1 AND reference = $2`,
      [parsed.chain, parsed.reference, txHash],
    )
    log.info(
      `[reputation-submit] ${parsed.chain}/${parsed.reference} agent=${parsed.agentId} tx=${txHash}`,
    )

    // 提交成功后异步触发一次镜像；失败只记日志，由补偿任务重试。
    void mirrorSubmission({
      chain: parsed.chain,
      agentId: parsed.agentId,
      reference: parsed.reference,
    }).catch((err) => log.warn(`[reputation-submit] mirror trigger failed: ${(err as Error).message}`))

    return {
      reference: parsed.reference,
      chain: parsed.chain,
      agentId: parsed.agentId,
      payer: parsed.payer.toLowerCase(),
      amountWei: proof.amount.toString(),
      status: 'submitted',
      txHash,
      idempotent: false,
    }
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    if (message.includes('SettlementAlreadyUsed')) {
      await getPool().query(
        `UPDATE reputation_submissions
            SET status = 'submitted', error = $3, updated_at = NOW()
          WHERE chain = $1 AND reference = $2`,
        [parsed.chain, parsed.reference, 'already recorded on Oracle'],
      )
      throw new ReputationSubmitError(409, 'ALREADY_SUBMITTED', 'settlement already recorded on Oracle')
    }
    await getPool().query(
      `UPDATE reputation_submissions
          SET status = 'failed', error = $3, updated_at = NOW()
        WHERE chain = $1 AND reference = $2`,
      [parsed.chain, parsed.reference, message.slice(0, 1000)],
    )
    log.error(`[reputation-submit] ${parsed.chain}/${parsed.reference} failed: ${message}`)
    throw new ReputationSubmitError(502, 'SUBMIT_FAILED', `submitSettlement failed: ${message}`)
  }
}
