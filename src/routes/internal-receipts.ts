// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/receipts（G5 内部契约）
// ---------------------------------------------------------------------------
// 供 U3 进程通过 HTTP 调用回执签发与回查；webhook 投递器仍由本进程守护，不在
// 本契约内。签发语义沿用 services/receipts.ts：
//   · 流结束后异步调用，失败可容忍（HTTP 层只把失败显式报给调用方）；
//   · 同一 executionId 幂等：映射为 `exec:<executionId>` 幂等键，不重复签发。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import {
  getReceipt,
  issueReceipt,
  issueX402CallReceipt,
  listReceipts,
  resolveReceiptRail,
  signStoredReceipt,
  type ReceiptKind,
  type ReceiptRail,
  type ReceiptStatus,
  type X402CallReceiptInput,
} from '../services/receipts'
import { internalError, internalGuard } from './internal-guard'

const router = Router()
router.use(internalGuard)

const KINDS: ReceiptKind[] = ['run', 'task', 'a2a']
const RAILS: ReceiptRail[] = ['none', 'owner', 'entitlement', 'subscription', 'per_call']
const STATUSES: ReceiptStatus[] = ['ok', 'error']

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}
}

function optionalString(value: unknown, maxLength: number): string | null | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length > maxLength) return null
  return value
}

function optionalEnum<T extends string>(value: unknown, allowed: T[]): T | undefined | null {
  if (value === undefined || value === null) return undefined
  return typeof value === 'string' && (allowed as string[]).includes(value) ? (value as T) : null
}

// POST /internal/v1/receipts/issue — 签发（executionId 幂等）
router.post('/issue', async (req: Request, res: Response) => {
  const body = bodyOf(req)

  const executionId = typeof body.executionId === 'string' ? body.executionId.trim() : ''
  if (!executionId || executionId.length > 200) {
    internalError(res, 400, 'INVALID_REQUEST', 'executionId is required (max 200 chars)', false)
    return
  }

  const chain = typeof body.chain === 'string' ? body.chain.trim() : ''
  if (!chain || chain.length > 16) {
    internalError(res, 400, 'INVALID_REQUEST', 'chain is required (max 16 chars)', false)
    return
  }

  const agentId = Number(body.agentId)
  if (!Number.isInteger(agentId)) {
    internalError(res, 400, 'INVALID_REQUEST', 'agentId must be an integer', false)
    return
  }

  const subject = typeof body.subject === 'string' ? body.subject.trim() : ''
  if (!subject || subject.toLowerCase() === 'unknown' || subject.length > 128) {
    internalError(res, 400, 'INVALID_REQUEST', 'subject is required (max 128 chars)', false)
    return
  }

  const kind = optionalEnum(body.kind, KINDS)
  if (kind === null) {
    internalError(res, 400, 'INVALID_REQUEST', `kind must be one of ${KINDS.join(' | ')}`, false)
    return
  }
  const rail = optionalEnum(body.rail, RAILS)
  if (rail === null) {
    internalError(res, 400, 'INVALID_REQUEST', `rail must be one of ${RAILS.join(' | ')}`, false)
    return
  }
  const status = optionalEnum(body.status, STATUSES)
  if (status === null) {
    internalError(res, 400, 'INVALID_REQUEST', `status must be one of ${STATUSES.join(' | ')}`, false)
    return
  }

  const payTo = optionalString(body.payTo, 42)
  const reference = optionalString(body.reference, 4096)
  const requestHash = optionalString(body.requestHash, 66)
  const responseHash = optionalString(body.responseHash, 66)
  if ([payTo, reference, requestHash, responseHash].some((v) => v === null)) {
    internalError(res, 400, 'INVALID_REQUEST', 'payTo/reference/requestHash/responseHash are invalid', false)
    return
  }

  let amountWei: string | undefined
  if (body.amountWei !== undefined && body.amountWei !== null) {
    const raw = String(body.amountWei)
    if (!/^\d+$/.test(raw)) {
      internalError(res, 400, 'INVALID_REQUEST', 'amountWei must be a decimal integer string', false)
      return
    }
    amountWei = raw
  }

  let latencyMs: number | null | undefined
  if (body.latencyMs !== undefined) {
    if (body.latencyMs === null) {
      latencyMs = null
    } else {
      const n = Number(body.latencyMs)
      if (!Number.isFinite(n) || n < 0) {
        internalError(res, 400, 'INVALID_REQUEST', 'latencyMs must be a non-negative number', false)
        return
      }
      latencyMs = Math.trunc(n)
    }
  }

  let meta: Record<string, unknown> | undefined
  if (body.meta !== undefined && body.meta !== null) {
    if (typeof body.meta !== 'object' || Array.isArray(body.meta)) {
      internalError(res, 400, 'INVALID_REQUEST', 'meta must be a JSON object', false)
      return
    }
    meta = body.meta as Record<string, unknown>
  }

  try {
    // rail 缺省：按付费来源反查（owner → entitlement → subscription → none），
    // 与服务层 issueRunReceipt/issueA2ATaskReceipt 的口径一致，避免远程调用
    // 缺省 rail 时一律落 'none' 丢失分类。
    const effectiveRail = rail ?? (await resolveReceiptRail(subject, chain, agentId))
    const receipt = await issueReceipt({
      chain,
      agentId,
      kind,
      subject,
      rail: effectiveRail,
      status,
      reference: reference ?? undefined,
      amountWei,
      payTo: payTo ?? undefined,
      requestHash: requestHash ?? undefined,
      responseHash: responseHash ?? undefined,
      latencyMs,
      meta,
      // 同一 executionId 只落一张回执（DB 唯一索引兜底并发）。
      idempotencyKey: `exec:${executionId}`,
    })
    if (!receipt) {
      internalError(res, 503, 'RECEIPT_ISSUE_FAILED', 'receipt issuance failed', true)
      return
    }
    res.json({ executionId, receipt })
  } catch (err) {
    console.warn(`[internal-receipts] issue failed: ${(err as Error).message}`)
    // DB / 依赖故障走 503，调用方按 §3 可用同一派生键重试。
    internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', 'receipt issuance dependency unavailable', true)
  }
})

// POST /internal/v1/receipts/x402 — x402 付费调用回执（rail='per_call'）
// 幂等键由服务层按 `x402:<chain>:<txHash>` 生成：一笔付款只签发一张回执。
router.post('/x402', async (req: Request, res: Response) => {
  const body = bodyOf(req)

  const chain = typeof body.chain === 'string' ? body.chain.trim() : ''
  if (!chain || chain.length > 16) {
    internalError(res, 400, 'INVALID_REQUEST', 'chain is required (max 16 chars)', false)
    return
  }

  const agentId = Number(body.agentId)
  if (!Number.isInteger(agentId)) {
    internalError(res, 400, 'INVALID_REQUEST', 'agentId must be an integer', false)
    return
  }

  const payer = typeof body.payer === 'string' ? body.payer.trim() : ''
  if (!payer || payer.toLowerCase() === 'unknown' || payer.length > 128) {
    internalError(res, 400, 'INVALID_REQUEST', 'payer is required (max 128 chars)', false)
    return
  }

  const amountWei = typeof body.amountWei === 'string' ? body.amountWei.trim() : ''
  if (!/^\d+$/.test(amountWei)) {
    internalError(res, 400, 'INVALID_REQUEST', 'amountWei must be a decimal integer string', false)
    return
  }

  const payTo = typeof body.payTo === 'string' ? body.payTo.trim() : ''
  if (!payTo || payTo.length > 128) {
    internalError(res, 400, 'INVALID_REQUEST', 'payTo is required (max 128 chars)', false)
    return
  }

  const txHash = typeof body.txHash === 'string' ? body.txHash.trim() : ''
  if (!txHash || txHash.length > 128) {
    internalError(res, 400, 'INVALID_REQUEST', 'txHash is required (max 128 chars)', false)
    return
  }

  const status = optionalEnum(body.status, STATUSES)
  if (status === null) {
    internalError(res, 400, 'INVALID_REQUEST', `status must be one of ${STATUSES.join(' | ')}`, false)
    return
  }

  let latencyMs: number | null | undefined
  if (body.latencyMs !== undefined) {
    if (body.latencyMs === null) {
      latencyMs = null
    } else {
      const n = Number(body.latencyMs)
      if (!Number.isFinite(n) || n < 0) {
        internalError(res, 400, 'INVALID_REQUEST', 'latencyMs must be a non-negative number', false)
        return
      }
      latencyMs = Math.trunc(n)
    }
  }

  let meta: Record<string, unknown> | undefined
  if (body.meta !== undefined && body.meta !== null) {
    if (typeof body.meta !== 'object' || Array.isArray(body.meta)) {
      internalError(res, 400, 'INVALID_REQUEST', 'meta must be a JSON object', false)
      return
    }
    meta = body.meta as Record<string, unknown>
  }

  const input: X402CallReceiptInput = {
    chain,
    agentId,
    payer,
    amountWei,
    payTo,
    txHash,
    status,
    latencyMs,
    meta,
  }

  try {
    const receipt = await issueX402CallReceipt(input)
    if (!receipt) {
      internalError(res, 503, 'RECEIPT_ISSUE_FAILED', 'receipt issuance failed', true)
      return
    }
    res.json({ receipt })
  } catch (err) {
    console.warn(`[internal-receipts] x402 issue failed: ${(err as Error).message}`)
    internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', 'receipt issuance dependency unavailable', true)
  }
})

// GET /internal/v1/receipts?chain=&agentId=&subject=&limit=&before=
router.get('/', async (req: Request, res: Response) => {
  const chain = typeof req.query.chain === 'string' ? req.query.chain.trim() : undefined
  const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : undefined
  const before = typeof req.query.before === 'string' ? req.query.before.trim() : undefined

  let agentId: number | undefined
  if (req.query.agentId !== undefined) {
    agentId = Number(req.query.agentId)
    if (!Number.isInteger(agentId)) {
      internalError(res, 400, 'INVALID_REQUEST', 'agentId must be an integer', false)
      return
    }
  }

  if (!chain && agentId === undefined && !subject) {
    internalError(
      res,
      400,
      'INVALID_REQUEST',
      'chain, agentId or subject is required',
      false,
    )
    return
  }

  try {
    const receipts = await listReceipts({
      chain,
      agentId,
      subject,
      before,
      limit: Number(req.query.limit) || 20,
    })
    res.json({ receipts })
  } catch (err) {
    console.warn(`[internal-receipts] list failed: ${(err as Error).message}`)
    internalError(res, 500, 'INTERNAL_ERROR', 'unexpected receipt query failure', true)
  }
})

// GET /internal/v1/receipts/:receiptId
router.get('/:receiptId', async (req: Request, res: Response) => {
  try {
    const receipt = await getReceipt(req.params.receiptId)
    if (!receipt) {
      internalError(res, 404, 'RECEIPT_NOT_FOUND', 'receipt not found', false)
      return
    }
    res.json({ receipt })
  } catch (err) {
    console.warn(`[internal-receipts] get failed: ${(err as Error).message}`)
    internalError(res, 500, 'INTERNAL_ERROR', 'unexpected receipt query failure', true)
  }
})

// POST /internal/v1/receipts/:receiptId/sign — 用当前私钥重算哈希并补签（只返回结果）
router.post('/:receiptId/sign', async (req: Request, res: Response) => {
  try {
    const receipt = await getReceipt(req.params.receiptId)
    if (!receipt) {
      internalError(res, 404, 'RECEIPT_NOT_FOUND', 'receipt not found', false)
      return
    }
    const { issuer, signature } = await signStoredReceipt(receipt)
    if (!issuer || !signature) {
      internalError(
        res,
        503,
        'RECEIPT_SIGNING_UNAVAILABLE',
        'platform signing key is not configured',
        false,
      )
      return
    }
    res.json({ receiptId: receipt.receiptId, issuer, signature })
  } catch (err) {
    console.warn(`[internal-receipts] sign failed: ${(err as Error).message}`)
    internalError(res, 500, 'INTERNAL_ERROR', 'unexpected receipt signing failure', true)
  }
})

export default router
