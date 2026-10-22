// ---------------------------------------------------------------------------
// Actora Gateway — 执行证明校验 + ValidationRegistry 请求/响应（P5.4）
// ---------------------------------------------------------------------------
// 证明（公开）：
//   POST /api/v1/proofs/verify  校验 signed-manifest-v1（复用 execution-proof.ts）
//   GET  /api/v1/proofs/:proofId 读取落库的证明记录
// 链上验证（写入需登录；validator = gateway writer）：
//   POST /api/v1/validation/request   发 validationRequest + 落库（幂等）
//   POST /api/v1/validation/response  发 validationResponse + 落库（幂等）
//   GET  /api/v1/validation/:chain/:requestHash  链上状态 + 本地记录
//
// 未部署 ValidationRegistry 的链一律 409 VALIDATION_NOT_CONFIGURED，不回落其它链。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { PROOF_TAG, verifyProofBundle, type ExecutionProofBundle } from '../services/execution-proof'
import { normalizeChain, type ChainKey } from '../services/chain-config'
import {
  ValidationRegistryError,
  readValidationStatus,
  requestValidation,
  respondValidation,
} from '../services/validation-registry'

const router = Router()
export const validationRouter = Router()

const HASH_RE = /^0x[0-9a-fA-F]{64}$/

function fail(res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>): void {
  res.status(status).json({ error: code, message, ...(extra ?? {}) })
}

/** 链名必须显式给出且已注册；空串不回落默认链。 */
function parseChain(raw: unknown): ChainKey | null {
  const text = String(raw ?? '').trim().toLowerCase()
  if (!text) return null
  return normalizeChain(text, 'bsc')
}

/** agentId：非负整数（canonical agentId 0-based）。 */
function parseAgentId(raw: unknown): number | null {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const n = Number(text)
  return Number.isSafeInteger(n) ? n : null
}

/** bytes32（统一转小写，作为跨链唯一键的一部分）。 */
function parseHash(raw: unknown): `0x${string}` | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  return HASH_RE.test(text) ? (text.toLowerCase() as `0x${string}`) : null
}

function handleServiceError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof ValidationRegistryError) {
    fail(res, err.status, err.code, err.message)
    return
  }
  console.error(`[proofs] ${fallback}:`, (err as Error)?.message ?? err)
  fail(res, 500, 'INTERNAL', fallback)
}

// ── 证明校验 / 查询（公开）──────────────────────────────────────────────────

router.post('/verify', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const bundle = (body.proof ?? body) as ExecutionProofBundle
    const result = await verifyProofBundle(bundle)

    res.json({
      valid: result.valid,
      signer: bundle?.signer ?? null,
      manifestHash: bundle?.manifestHash ?? null,
      ...(result.reason ? { reason: result.reason } : {}),
    })
  } catch (err) {
    handleServiceError(res, err, 'Failed to verify proof')
  }
})

router.get('/:proofId', async (req: Request, res: Response) => {
  const proofId = String(req.params.proofId ?? '').trim()
  if (!proofId || proofId.length > 128) return fail(res, 400, 'INVALID_PROOF_ID', 'proofId 非法')

  try {
    const { rows } = await getPool().query(
      `SELECT proof_id, agent_id, chain, manifest_hash, signer, payload, created_at
         FROM execution_proofs
        WHERE proof_id = $1
        LIMIT 1`,
      [proofId],
    )
    if (rows.length === 0) return fail(res, 404, 'PROOF_NOT_FOUND', '证明记录不存在')
    res.json(rows[0])
  } catch (err) {
    handleServiceError(res, err, '查询证明记录失败')
  }
})

// ── ValidationRegistry 链上写入 ─────────────────────────────────────────────

interface ProofRow {
  proof_id: string
  agent_id: number
  chain: string
  manifest_hash: string
  payload: unknown
}

/** 读取证明记录；payload 兼容 pg 已解析对象 / JSON 字符串两种形态。 */
async function loadProof(proofId: string): Promise<ProofRow | null> {
  const { rows } = await getPool().query(
    `SELECT proof_id, agent_id, chain, manifest_hash, payload
       FROM execution_proofs
      WHERE proof_id = $1
      LIMIT 1`,
    [proofId],
  )
  if (!rows[0]) return null
  const row = rows[0] as ProofRow
  if (typeof row.payload === 'string') {
    try {
      row.payload = JSON.parse(row.payload)
    } catch {
      row.payload = {}
    }
  }
  return row
}

function payloadObject(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
}

validationRouter.post('/request', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const chain = parseChain(body.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 sepolia / bsc / ethereum / base')

    const agentId = parseAgentId(body.agentId)
    if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是非负整数')

    let proofId: string | null = null
    if (body.proofId !== undefined && body.proofId !== null && body.proofId !== '') {
      if (typeof body.proofId !== 'string' || !body.proofId.trim() || body.proofId.trim().length > 128) {
        return fail(res, 400, 'INVALID_PROOF_ID', 'proofId 非法')
      }
      proofId = body.proofId.trim()
    }

    if (body.requestURI !== undefined && typeof body.requestURI !== 'string') {
      return fail(res, 400, 'INVALID_REQUEST_URI', 'requestURI 必须是字符串')
    }
    const requestURI = typeof body.requestURI === 'string' ? body.requestURI : ''

    if (body.payloadHash !== undefined && body.payloadHash !== null && body.payloadHash !== '') {
      if (parseHash(body.payloadHash) === null) {
        return fail(res, 400, 'INVALID_PAYLOAD_HASH', 'payloadHash 必须是 32 字节 hex')
      }
    }
    let requestHash = parseHash(body.payloadHash)

    // proofId → 校验归属并从证明包取执行前承诺 requestHash。
    let proof: ProofRow | null = null
    if (proofId) {
      proof = await loadProof(proofId)
      if (!proof) return fail(res, 404, 'PROOF_NOT_FOUND', '证明记录不存在')
      if (String(proof.chain) !== chain || Number(proof.agent_id) !== agentId) {
        return fail(res, 409, 'PROOF_MISMATCH', 'proof 的 chain / agentId 与请求不一致')
      }
      if (!requestHash) requestHash = parseHash(payloadObject(proof.payload).requestHash)
    }

    if (!requestHash) {
      return fail(res, 400, 'MISSING_REQUEST_HASH', 'payloadHash 或证明包内 requestHash 必须提供')
    }

    const pool = getPool()
    const existing = await pool.query(
      `SELECT chain, request_hash, agent_id, proof_id, status, tx_hash
         FROM validation_requests
        WHERE chain = $1 AND request_hash = $2
        LIMIT 1`,
      [chain, requestHash],
    )
    const prior = existing.rows[0]
    if (prior) {
      if (Number(prior.agent_id) !== agentId) {
        return fail(res, 409, 'REQUEST_HASH_CONFLICT', 'requestHash 已被其它 agentId 占用')
      }
      // 幂等：已发过 requestValidation 的直接复用交易哈希，不重复广播。
      if (prior.tx_hash) {
        return res.json({
          requestHash,
          txHash: prior.tx_hash,
          status: prior.status,
          idempotent: true,
        })
      }
    }

    const txHash = await requestValidation(chain, { agentId, requestHash, requestURI })

    await pool.query(
      `INSERT INTO validation_requests
         (chain, request_hash, agent_id, proof_id, status, tx_hash, request_uri, updated_at)
       VALUES ($1, $2, $3, $4, 'requested', $5, $6, NOW())
       ON CONFLICT (chain, request_hash) DO UPDATE
         SET agent_id = EXCLUDED.agent_id,
             proof_id = COALESCE(EXCLUDED.proof_id, validation_requests.proof_id),
             status = 'requested',
             tx_hash = EXCLUDED.tx_hash,
             request_uri = EXCLUDED.request_uri,
             updated_at = NOW()`,
      [chain, requestHash, agentId, proofId, txHash, requestURI],
    )

    res.json({ requestHash, txHash })
  } catch (err) {
    handleServiceError(res, err, 'validationRequest 发送失败')
  }
})

validationRouter.post('/response', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const chain = parseChain(body.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 sepolia / bsc / ethereum / base')

    const requestHash = parseHash(body.requestHash)
    if (!requestHash) return fail(res, 400, 'INVALID_REQUEST_HASH', 'requestHash 必须是 32 字节 hex')

    const rawResponse = body.response
    const responseValue =
      typeof rawResponse === 'number'
        ? rawResponse
        : typeof rawResponse === 'string' && /^\d+$/.test(rawResponse.trim())
          ? Number(rawResponse.trim())
          : NaN
    if (!Number.isInteger(responseValue) || responseValue < 0 || responseValue > 100) {
      return fail(res, 400, 'INVALID_RESPONSE', 'response 必须是 0..100 的整数')
    }

    if (body.responseURI !== undefined && typeof body.responseURI !== 'string') {
      return fail(res, 400, 'INVALID_RESPONSE_URI', 'responseURI 必须是字符串')
    }
    const responseURI = typeof body.responseURI === 'string' ? body.responseURI : ''

    if (body.payloadHash !== undefined && body.payloadHash !== null && body.payloadHash !== '') {
      if (parseHash(body.payloadHash) === null) {
        return fail(res, 400, 'INVALID_PAYLOAD_HASH', 'payloadHash 必须是 32 字节 hex')
      }
    }
    let responseHash = parseHash(body.payloadHash)

    const pool = getPool()
    const existing = await pool.query(
      `SELECT chain, request_hash, agent_id, proof_id, status, tx_hash, response, response_hash, response_tx_hash
         FROM validation_requests
        WHERE chain = $1 AND request_hash = $2
        LIMIT 1`,
      [chain, requestHash],
    )
    const prior = existing.rows[0]

    // 幂等：同一 response 已上链 → 复用响应交易哈希，不重复广播。
    if (prior?.response_tx_hash && prior.response !== null && Number(prior.response) === responseValue) {
      return res.json({
        requestHash,
        txHash: prior.response_tx_hash,
        response: Number(prior.response),
        responseHash: prior.response_hash,
        status: prior.status,
        idempotent: true,
      })
    }

    // responseHash 缺省：优先 proof.manifestHash（执行后哈希），否则退回 requestHash。
    if (!responseHash && prior?.proof_id) {
      const proof = await loadProof(String(prior.proof_id))
      if (proof) responseHash = parseHash(proof.manifest_hash)
    }
    if (!responseHash) responseHash = requestHash

    const txHash = await respondValidation(chain, {
      requestHash,
      response: responseValue,
      responseURI,
      responseHash,
      tag: PROOF_TAG,
    })

    await pool.query(
      `INSERT INTO validation_requests
         (chain, request_hash, agent_id, proof_id, status, response, response_uri, response_hash,
          response_tx_hash, tag, updated_at)
       VALUES ($1, $2, $3, $4, 'responded', $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (chain, request_hash) DO UPDATE
         SET status = 'responded',
             response = EXCLUDED.response,
             response_uri = EXCLUDED.response_uri,
             response_hash = EXCLUDED.response_hash,
             response_tx_hash = EXCLUDED.response_tx_hash,
             tag = EXCLUDED.tag,
             proof_id = COALESCE(validation_requests.proof_id, EXCLUDED.proof_id),
             updated_at = NOW()`,
      [
        chain,
        requestHash,
        prior ? Number(prior.agent_id) : 0,
        prior?.proof_id ?? null,
        responseValue,
        responseURI,
        responseHash,
        txHash,
        PROOF_TAG,
      ],
    )

    res.json({ requestHash, txHash, response: responseValue, responseHash })
  } catch (err) {
    handleServiceError(res, err, 'validationResponse 发送失败')
  }
})

// ── 链上状态 + 本地记录（公开只读）──────────────────────────────────────────

validationRouter.get('/:chain/:requestHash', async (req: Request, res: Response) => {
  const chain = parseChain(req.params.chain)
  if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 sepolia / bsc / ethereum / base')

  const requestHash = parseHash(req.params.requestHash)
  if (!requestHash) return fail(res, 400, 'INVALID_REQUEST_HASH', 'requestHash 必须是 32 字节 hex')

  try {
    const onchain = await readValidationStatus(chain, requestHash)
    const { rows } = await getPool().query(
      `SELECT chain, request_hash, agent_id, proof_id, status, tx_hash, request_uri,
              response, response_uri, response_hash, response_tx_hash, tag, created_at, updated_at
         FROM validation_requests
        WHERE chain = $1 AND request_hash = $2
        LIMIT 1`,
      [chain, requestHash],
    )

    if (!onchain && rows.length === 0) {
      return fail(res, 404, 'VALIDATION_NOT_FOUND', '链上与本地均无该 requestHash 的记录')
    }

    res.json({ chain, requestHash, onchain, local: rows[0] ?? null })
  } catch (err) {
    handleServiceError(res, err, '查询验证状态失败')
  }
})

export default router
