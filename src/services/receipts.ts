// ---------------------------------------------------------------------------
// Actora Gateway — 调用回执（迁移 065）
// ---------------------------------------------------------------------------
// 一次 agent 调用结束后签发一张可独立校验的凭据：
//   { receiptId, chain, agentId, kind, subject, rail, reference, amountWei,
//     payTo, status, requestHash, responseHash, latencyMs, meta, issuedAt }
//   + issuer / signature（EIP-712，domain `ActoraReceipt`）。
//
// 信任模型与 execution-proof 一致，必须如实标注：
//   * 能证明：签名者确认「这张回执对应该次调用」，任何字段被改动都可检测；
//   * 不能证明：平台没有伪造回执，也无法证明远程 LLM 的真实推理过程。
//
// 回执不建 agents 外键：历史凭证必须在 agent 删除 / 下架后仍可校验。
// ---------------------------------------------------------------------------

import { randomUUID } from 'crypto'
import { keccak256, toBytes, verifyTypedData, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from '../config'
import { getPool } from '../lib/db'
import { CHAINS, type ChainKey } from './chain-config'
import { canonicalize } from './execution-proof'
import { dispatchEvent } from './webhooks'
import { log } from './chain-data-reader'
import {
  entitlementPort,
  subscriptionAccessPort,
  type ReceiptsIssuePort,
} from '../shared/contracts'

export const RECEIPT_TAG = 'receipt-v1'

const RECEIPT_DOMAIN_NAME = 'ActoraReceipt'
const RECEIPT_DOMAIN_VERSION = '1'
const RECEIPT_TYPES = {
  Receipt: [{ name: 'receiptHash', type: 'bytes32' }],
} as const

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/

export type ReceiptKind = 'run' | 'task' | 'a2a'
export type ReceiptRail = 'none' | 'owner' | 'entitlement' | 'subscription' | 'per_call'
export type ReceiptStatus = 'ok' | 'error'

export interface Receipt {
  receiptId: string
  chain: string
  agentId: number
  kind: ReceiptKind
  subject: string
  rail: ReceiptRail
  reference: string
  amountWei: string
  payTo: string
  status: ReceiptStatus
  requestHash: string
  responseHash: string
  latencyMs: number | null
  meta: Record<string, unknown>
  issuer: string
  signature: string
  issuedAt: string
  /** 是否带平台签名（未配置 SETTLEMENT_WRITER_PRIVATE_KEY 时为 false）。 */
  signed: boolean
}

export interface IssueReceiptInput {
  chain: string
  agentId: number
  kind?: ReceiptKind
  subject: string
  rail?: ReceiptRail
  reference?: string
  amountWei?: string
  payTo?: string
  status?: ReceiptStatus
  requestHash?: string
  responseHash?: string
  latencyMs?: number | null
  idempotencyKey?: string
  meta?: Record<string, unknown>
}

interface ReceiptCommitment {
  receiptId: string
  chain: string
  agentId: number
  kind: string
  subject: string
  rail: string
  reference: string
  amountWei: string
  payTo: string
  status: string
  requestHash: string
  responseHash: string
  latencyMs: number | null
  issuedAt: number
}

const RECEIPT_COLUMNS = `receipt_id, chain, agent_id, kind, subject, rail, reference,
  amount_wei, pay_to, status, request_hash, response_hash, latency_ms, meta,
  issuer, signature, issued_at`

function mapReceipt(row: Record<string, any>): Receipt {
  const signature = row.signature ?? ''
  return {
    receiptId: row.receipt_id,
    chain: row.chain,
    agentId: Number(row.agent_id),
    kind: row.kind as ReceiptKind,
    subject: row.subject ?? '',
    rail: row.rail as ReceiptRail,
    reference: row.reference ?? '',
    amountWei: String(row.amount_wei ?? '0'),
    payTo: row.pay_to ?? '',
    status: row.status as ReceiptStatus,
    requestHash: row.request_hash ?? '',
    responseHash: row.response_hash ?? '',
    latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
    meta: row.meta ?? {},
    issuer: row.issuer ?? '',
    signature,
    issuedAt: row.issued_at instanceof Date ? row.issued_at.toISOString() : String(row.issued_at),
    signed: Boolean(row.issuer && signature),
  }
}

/** 回执哈希：覆盖全部可验证字段（stable canonical JSON → keccak256）。 */
export function receiptHashOf(commitment: ReceiptCommitment): Hex {
  return keccak256(toBytes(canonicalize({ tag: RECEIPT_TAG, ...commitment })))
}

/** 已落库回执的承诺哈希（补签 / 独立校验共用，字段口径必须与签发时一致）。 */
export function receiptHashOfStored(receipt: Receipt): Hex {
  return receiptHashOf({
    receiptId: receipt.receiptId,
    chain: receipt.chain,
    agentId: receipt.agentId,
    kind: receipt.kind,
    subject: receipt.subject,
    rail: receipt.rail,
    reference: receipt.reference,
    amountWei: receipt.amountWei,
    payTo: receipt.payTo,
    status: receipt.status,
    requestHash: receipt.requestHash,
    responseHash: receipt.responseHash,
    latencyMs: receipt.latencyMs,
    issuedAt: Math.floor(new Date(receipt.issuedAt).getTime() / 1000),
  })
}

function domainFor(chain: string) {
  const chainId = (CHAINS[chain as ChainKey]?.chainId ?? 0) as number
  return { name: RECEIPT_DOMAIN_NAME, version: RECEIPT_DOMAIN_VERSION, chainId }
}

async function signReceipt(hash: Hex, chain: string): Promise<{ issuer: string; signature: string }> {
  const key = config.settlementWriterPrivateKey
  if (!PRIVATE_KEY_RE.test(key)) return { issuer: '', signature: '' }
  try {
    const account = privateKeyToAccount(key as Hex)
    const signature = await account.signTypedData({
      domain: domainFor(chain),
      types: RECEIPT_TYPES,
      primaryType: 'Receipt',
      message: { receiptHash: hash },
    })
    return { issuer: account.address, signature }
  } catch (err) {
    log.warn(`signReceipt failed: ${(err as Error).message}`)
    return { issuer: '', signature: '' }
  }
}

/**
 * 补签一张已落库回执：用当前配置的签名私钥重算哈希并签名。
 * 私钥缺失 / 非法时返回空串（调用方自行决定是否视为失败）。
 */
export async function signStoredReceipt(
  receipt: Receipt,
): Promise<{ issuer: string; signature: string }> {
  return signReceipt(receiptHashOfStored(receipt), receipt.chain)
}

/**
 * 签发回执。`idempotencyKey` 非空时同键只落一条（重复调用返回已存在的那张）。
 * 签名私钥缺失不阻断：落库为未签名回执（signed=false）。
 */
export async function issueReceipt(input: IssueReceiptInput): Promise<Receipt | null> {
  const subject = String(input.subject || '').toLowerCase()
  if (!subject || subject === 'unknown') return null
  if (!Number.isInteger(input.agentId)) return null

  try {
    const receiptId = randomUUID()
    const issuedAt = new Date()
    const commitment: ReceiptCommitment = {
      receiptId,
      chain: input.chain,
      agentId: input.agentId,
      kind: input.kind ?? 'run',
      subject,
      rail: input.rail ?? 'none',
      reference: input.reference ?? '',
      amountWei: String(input.amountWei ?? '0'),
      payTo: (input.payTo ?? '').toLowerCase(),
      status: input.status ?? 'ok',
      requestHash: input.requestHash ?? '',
      responseHash: input.responseHash ?? '',
      latencyMs: input.latencyMs ?? null,
      issuedAt: Math.floor(issuedAt.getTime() / 1000),
    }
    const { issuer, signature } = await signReceipt(receiptHashOf(commitment), input.chain)

    const { rows } = await getPool().query(
      `INSERT INTO receipts
         (receipt_id, chain, agent_id, kind, subject, rail, reference, amount_wei,
          pay_to, status, request_hash, response_hash, latency_ms, idempotency_key,
          meta, issuer, signature, issued_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17, $18)
       ON CONFLICT (idempotency_key) WHERE idempotency_key <> '' DO NOTHING
       RETURNING ${RECEIPT_COLUMNS}`,
      [
        receiptId,
        commitment.chain,
        commitment.agentId,
        commitment.kind,
        commitment.subject,
        commitment.rail,
        commitment.reference,
        commitment.amountWei,
        commitment.payTo,
        commitment.status,
        commitment.requestHash,
        commitment.responseHash,
        input.latencyMs ?? null,
        input.idempotencyKey ?? '',
        JSON.stringify(input.meta ?? {}),
        issuer,
        signature,
        issuedAt,
      ],
    )

    if (!rows[0]) {
      // 幂等命中：返回已存在的那张。
      const existing = await getPool().query(
        `SELECT ${RECEIPT_COLUMNS} FROM receipts WHERE idempotency_key = $1 LIMIT 1`,
        [input.idempotencyKey ?? ''],
      )
      return existing.rows[0] ? mapReceipt(existing.rows[0]) : null
    }

    const receipt = mapReceipt(rows[0])
    // 回执是 webhook 的唯一事件源；投递失败不影响签发。
    void dispatchEvent('receipt.created', {
      id: receipt.receiptId,
      receiptId: receipt.receiptId,
      chain: receipt.chain,
      agentId: receipt.agentId,
      kind: receipt.kind,
      subject: receipt.subject,
      rail: receipt.rail,
      status: receipt.status,
      issuedAt: receipt.issuedAt,
      issuer: receipt.issuer,
      signed: receipt.signed,
    }).catch(() => {})

    return receipt
  } catch (err) {
    log.warn(`issueReceipt failed (agent=${input.agentId} chain=${input.chain}): ${(err as Error).message}`)
    return null
  }
}

export async function getReceipt(receiptId: string): Promise<Receipt | null> {
  if (!UUID_RE.test(String(receiptId))) return null
  try {
    const { rows } = await getPool().query(
      `SELECT ${RECEIPT_COLUMNS} FROM receipts WHERE receipt_id = $1 LIMIT 1`,
      [receiptId],
    )
    return rows[0] ? mapReceipt(rows[0]) : null
  } catch (err) {
    log.warn(`getReceipt failed (${receiptId}): ${(err as Error).message}`)
    return null
  }
}

export interface ListReceiptsFilter {
  chain?: string
  agentId?: number
  subject?: string
  limit?: number
  /** 游标：只返回 issued_at 早于该时间的记录（ISO 时间串）。 */
  before?: string
}

export async function listReceipts(filter: ListReceiptsFilter): Promise<Receipt[]> {
  const where: string[] = []
  const params: unknown[] = []
  if (filter.chain) {
    params.push(filter.chain)
    where.push(`chain = $${params.length}`)
  }
  if (filter.agentId !== undefined) {
    params.push(filter.agentId)
    where.push(`agent_id = $${params.length}`)
  }
  if (filter.subject) {
    params.push(filter.subject.toLowerCase())
    where.push(`LOWER(subject) = $${params.length}`)
  }
  if (filter.before) {
    params.push(filter.before)
    where.push(`issued_at < $${params.length}`)
  }
  if (where.length === 0) return []

  const limit = Math.min(Math.max(Number(filter.limit) || 20, 1), 100)
  params.push(limit)
  try {
    const { rows } = await getPool().query(
      `SELECT ${RECEIPT_COLUMNS} FROM receipts
        WHERE ${where.join(' AND ')}
        ORDER BY issued_at DESC
        LIMIT $${params.length}`,
      params,
    )
    return rows.map(mapReceipt)
  } catch (err) {
    log.warn(`listReceipts failed: ${(err as Error).message}`)
    return []
  }
}

export interface UnsignedReceiptFilter {
  chain?: string
  limit?: number
  /** 只处理指定回执（补签单张时用）。 */
  receiptId?: string
}

/**
 * 列出「未签名」回执（`signed=false` 的历史数据），供离线补签脚本使用。
 * 缺私钥期间落库的记录不会自动补签，需运维显式执行补签脚本。
 */
export async function listUnsignedReceipts(filter: UnsignedReceiptFilter = {}): Promise<Receipt[]> {
  const where = [`(issuer IS NULL OR issuer = '')`, `(signature IS NULL OR signature = '')`]
  const params: unknown[] = []
  if (filter.chain) {
    params.push(filter.chain)
    where.push(`chain = $${params.length}`)
  }
  if (filter.receiptId) {
    params.push(filter.receiptId)
    where.push(`receipt_id = $${params.length}`)
  }
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 100), 1), 1000)
  params.push(limit)
  try {
    const { rows } = await getPool().query(
      `SELECT ${RECEIPT_COLUMNS} FROM receipts
        WHERE ${where.join(' AND ')}
        ORDER BY issued_at ASC
        LIMIT $${params.length}`,
      params,
    )
    return rows.map(mapReceipt)
  } catch (err) {
    log.warn(`listUnsignedReceipts failed: ${(err as Error).message}`)
    return []
  }
}

export type ReceiptVerifyReason =
  | 'unsigned'
  | 'hash-mismatch'
  | 'bad-signature'
  | 'signer-mismatch'

export interface ReceiptVerifyResult {
  valid: boolean
  reason?: ReceiptVerifyReason
}

/** 校验回执：重算哈希 + 验签（expectedIssuer 不传则以回执内 issuer 为准）。 */
export async function verifyReceipt(
  receipt: Receipt,
  expectedIssuer?: Address,
): Promise<ReceiptVerifyResult> {
  if (!receipt.issuer || !receipt.signature) return { valid: false, reason: 'unsigned' }

  const hash = receiptHashOfStored(receipt)

  if (expectedIssuer && expectedIssuer.toLowerCase() !== receipt.issuer.toLowerCase()) {
    return { valid: false, reason: 'signer-mismatch' }
  }

  try {
    const ok = await verifyTypedData({
      address: receipt.issuer as Address,
      domain: domainFor(receipt.chain),
      types: RECEIPT_TYPES,
      primaryType: 'Receipt',
      message: { receiptHash: hash },
      signature: receipt.signature as Hex,
    })
    return ok ? { valid: true } : { valid: false, reason: 'bad-signature' }
  } catch {
    return { valid: false, reason: 'bad-signature' }
  }
}

/**
 * 反查调用通道（best-effort）：owned → entitlement → subscription → none。
 * 供回执落库时标注 rail；查不到不影响签发。
 */
export async function resolveReceiptRail(
  subject: string,
  chain: string,
  agentId: number,
): Promise<ReceiptRail> {
  const sub = String(subject || '').toLowerCase()
  if (!sub || sub === 'unknown') return 'none'
  try {
    // accessor 在函数体内取（不在模块顶层）：U3 的 import 早于组合根 bind，
    // 顶层取会在 import 阶段抛错。取一次后复用。
    const entitlement = entitlementPort()
    const subscription = subscriptionAccessPort()
    if (agentId >= 0) {
      const { rows } = await getPool().query(
        `SELECT 1 FROM agents WHERE chain = $1 AND id = $2 AND LOWER(owner) = $3 LIMIT 1`,
        [chain, agentId, sub],
      )
      if (rows.length > 0) return 'owner'
    }
    if (await entitlement.hasActive(sub, agentId, agentId < 0 ? 'central' : chain)) return 'entitlement'
    const chainKey = chain in CHAINS ? (chain as ChainKey) : undefined
    if (await subscription.hasSubscriptionAccess(sub, agentId, chainKey)) return 'subscription'
  } catch (err) {
    log.warn(`resolveReceiptRail failed: ${(err as Error).message}`)
  }
  return 'none'
}

export interface A2ATaskReceiptInput {
  /** A2A 合约所在链；缺省 bsc。 */
  chain?: string
  agentId: number
  /** 发起调用的链上地址（A2A task.creator）。 */
  subject: string
  status?: ReceiptStatus
  latencyMs?: number | null
  /** 链上 taskId：作为幂等键，重跑不会重复签发。 */
  taskId?: number
  meta?: Record<string, unknown>
}

/**
 * A2A 任务终态签发回执（kind='a2a'）。
 * subject 口径 = **发起调用的链上地址**（`task.creator`），不是 agent owner；
 * 只对顶层链上任务签发（子委派 taskId 为负，调用方自行过滤）。
 *
 * 幂等键 `a2a:<chain>:<taskId>`：worker 重跑不会重复签发。
 */
export async function issueA2ATaskReceipt(input: A2ATaskReceiptInput): Promise<Receipt | null> {
  if (!input.subject || input.subject === 'unknown') return null
  const chain = input.chain ?? 'bsc'
  const rail = await resolveReceiptRail(input.subject, chain, input.agentId)
  return issueReceipt({
    chain,
    agentId: input.agentId,
    kind: 'a2a',
    subject: input.subject,
    rail,
    status: input.status ?? 'ok',
    latencyMs: input.latencyMs ?? null,
    idempotencyKey: input.taskId !== undefined ? `a2a:${chain}:${input.taskId}` : '',
    meta: { ...(input.taskId !== undefined ? { taskId: input.taskId } : {}), ...(input.meta ?? {}) },
  })
}

export interface RunReceiptInput {
  chain: string
  agentId: number
  subject: string
  status?: ReceiptStatus
  latencyMs?: number | null
  idempotencyKey?: string
  meta?: Record<string, unknown>
}

/** `/agent/runs` 结束后签发回执（通道反查 + 签发，全链路吞异常）。 */
export async function issueRunReceipt(input: RunReceiptInput): Promise<Receipt | null> {
  if (!input.subject || input.subject === 'unknown') return null
  // 自营 agent（负 ID）没有链上 token：与 agent_specs / entitlements 统一记 chain='central'。
  const chain = input.agentId < 0 ? 'central' : input.chain
  const rail = await resolveReceiptRail(input.subject, chain, input.agentId)
  return issueReceipt({
    chain,
    agentId: input.agentId,
    kind: 'run',
    subject: input.subject,
    rail,
    status: input.status ?? 'ok',
    latencyMs: input.latencyMs ?? null,
    idempotencyKey: input.idempotencyKey,
    meta: input.meta,
  })
}

export interface X402CallReceiptInput {
  chain: string
  agentId: number
  /** 付款方地址（EVM / base58），来自结算回执。 */
  payer: string
  status?: ReceiptStatus
  latencyMs?: number | null
  amountWei: string
  payTo: string
  /** x402 结算交易哈希：既作 reference，也作幂等键（一笔付款一次调用）。 */
  txHash: string
  meta?: Record<string, unknown>
}

/**
 * x402 付费调用结束后签发回执（rail='per_call'）。
 * 付款成功但执行失败时同样签发 status='error'：这是「声誉」而不是补偿，
 * 市场卡片按它展示近 30 天成功率。
 */
export async function issueX402CallReceipt(
  input: X402CallReceiptInput,
): Promise<Receipt | null> {
  if (!input.payer || input.payer === 'unknown') return null
  if (!input.txHash) return null
  return issueReceipt({
    chain: input.agentId < 0 ? 'central' : input.chain,
    agentId: input.agentId,
    kind: 'run',
    subject: input.payer,
    rail: 'per_call',
    reference: input.txHash,
    amountWei: input.amountWei,
    payTo: input.payTo,
    status: input.status ?? 'ok',
    latencyMs: input.latencyMs ?? null,
    idempotencyKey: `x402:${input.chain}:${input.txHash}`,
    meta: input.meta,
  })
}

// ── P3-3a A 段：端口实现对象（仅供组合根装配） ─────────────────────────────
// 函数体与语义零改动：issueRunReceipt / issueA2ATaskReceipt 仍各自「失败返回 null」。
export const receiptsPort: ReceiptsIssuePort = { issueRunReceipt, issueA2ATaskReceipt }
