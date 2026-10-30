// ---------------------------------------------------------------------------
// Actora Gateway — Admin Entitlements（073 平台侧调用权的写入口）
// ---------------------------------------------------------------------------
// GET    /api/v1/admin/entitlements          列出（必须至少一个过滤条件）
// POST   /api/v1/admin/entitlements          发放（单条或批量，幂等）
// POST   /api/v1/admin/entitlements/revoke   撤销（软删，保留审计）
//
// 只写平台自己发放的调用权；链上订阅仍由 agent-access 实时读链，不落本表。
// 鉴权由父级 admin router 的 adminAuth 统一处理。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import {
  grantEntitlements,
  listEntitlements,
  revokeEntitlement,
  type EntitlementSource,
} from '../services/entitlements'
import { log } from '../services/chain-data-reader'

const router = Router()

const SOURCES: EntitlementSource[] = ['central_plan', 'x402_per_call', 'free_quota', 'manual']
const MAX_BATCH = 200

/** entitlements 允许 central（自营 / 平台侧计划）与三条生产链。 */
const CHAINS = ['central', 'bsc', 'ethereum', 'base'] as const
type EntitlementChain = (typeof CHAINS)[number]

function parseChain(raw: unknown): EntitlementChain | null {
  const v = String(raw ?? '').trim().toLowerCase()
  return (CHAINS as readonly string[]).includes(v) ? (v as EntitlementChain) : null
}

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: code, message })
}

/** 允许负数 agentId（自营 agent chain='central'）。 */
function parseAgentId(raw: unknown): number | null {
  const n = Number(raw)
  return Number.isSafeInteger(n) ? n : null
}

function parseExpiresAt(raw: unknown): { ok: true; value: Date | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null }
  const d = new Date(String(raw))
  return Number.isNaN(d.getTime()) ? { ok: false } : { ok: true, value: d }
}

/** 次数配额：缺省 / null = 不限次；必须是非负整数（0 = 发放即用尽）。 */
function parseQuota(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null }
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? { ok: true, value: n } : { ok: false }
}

// ── List ───────────────────────────────────────────────────────────────────

router.get('/entitlements', async (req: Request, res: Response, next) => {
  try {
    const chain = typeof req.query.chain === 'string' ? parseChain(req.query.chain) : null
    const agentId = req.query.agentId !== undefined ? parseAgentId(req.query.agentId) : undefined
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : ''
    const sourceRaw = typeof req.query.source === 'string' ? req.query.source.trim() : ''
    const source = SOURCES.includes(sourceRaw as EntitlementSource)
      ? (sourceRaw as EntitlementSource)
      : undefined

    if (typeof req.query.chain === 'string' && !chain) {
      fail(res, 400, 'INVALID_CHAIN', 'chain 不合法')
      return
    }
    if (agentId === null) {
      fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是整数')
      return
    }
    if (!chain && agentId === undefined && !subject && !source) {
      fail(res, 400, 'FILTER_REQUIRED', '至少需要 chain / agentId / subject / source 之一')
      return
    }

    const entitlements = await listEntitlements({
      chain: chain ?? undefined,
      agentId,
      subject: subject || undefined,
      source,
      activeOnly: req.query.activeOnly === 'true',
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
    })
    res.json({ entitlements, count: entitlements.length })
  } catch (err) {
    next(err)
  }
})

// ── Grant ──────────────────────────────────────────────────────────────────

router.post('/entitlements', async (req: Request, res: Response, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>

    const agentId = parseAgentId(body.agentId)
    if (agentId === null) {
      fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是整数')
      return
    }

    const chain = body.chain === undefined ? 'central' : parseChain(String(body.chain))
    if (!chain) {
      fail(res, 400, 'INVALID_CHAIN', 'chain 不合法')
      return
    }

    const source = String(body.source ?? '')
    if (!SOURCES.includes(source as EntitlementSource)) {
      fail(res, 400, 'INVALID_SOURCE', `source 必须是 ${SOURCES.join(' / ')}`)
      return
    }

    // 单条用 subject，批量用 subjects；两者都没有则拒绝。
    const subjectsRaw = Array.isArray(body.subjects)
      ? body.subjects
      : typeof body.subject === 'string'
        ? [body.subject]
        : []
    if (subjectsRaw.length === 0) {
      fail(res, 400, 'SUBJECT_REQUIRED', 'subject 或 subjects 必填')
      return
    }
    if (subjectsRaw.length > MAX_BATCH) {
      fail(res, 400, 'BATCH_TOO_LARGE', `单次最多 ${MAX_BATCH} 个 subject`)
      return
    }

    const expires = parseExpiresAt(body.expiresAt)
    if (!expires.ok) {
      fail(res, 400, 'INVALID_EXPIRES_AT', 'expiresAt 必须是合法时间或 null')
      return
    }

    const quota = parseQuota(body.quota)
    if (!quota.ok) {
      fail(res, 400, 'INVALID_QUOTA', 'quota 必须是非负整数或 null（null = 不限次）')
      return
    }

    const metadata =
      body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
        ? (body.metadata as Record<string, unknown>)
        : {}

    const reference = body.reference === undefined ? '' : String(body.reference).slice(0, 200)

    const result = await grantEntitlements({
      chain,
      agentId,
      source: source as EntitlementSource,
      reference,
      expiresAt: expires.value,
      quota: quota.value,
      metadata,
      subjects: subjectsRaw.map(String),
    })

    log.info(
      `admin/entitlements grant: agent=${agentId} chain=${chain} source=${source} granted=${result.granted.length}`,
    )
    res.json(result)
  } catch (err) {
    next(err)
  }
})

// ── Revoke ─────────────────────────────────────────────────────────────────

router.post('/entitlements/revoke', async (req: Request, res: Response, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>

    const agentId = parseAgentId(body.agentId)
    if (agentId === null) {
      fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是整数')
      return
    }

    const chain = body.chain === undefined ? 'central' : parseChain(String(body.chain))
    if (!chain) {
      fail(res, 400, 'INVALID_CHAIN', 'chain 不合法')
      return
    }

    const sourceRaw = body.source === undefined ? undefined : String(body.source)
    if (sourceRaw !== undefined && !SOURCES.includes(sourceRaw as EntitlementSource)) {
      fail(res, 400, 'INVALID_SOURCE', `source 必须是 ${SOURCES.join(' / ')}`)
      return
    }

    const revoked = await revokeEntitlement({
      chain,
      agentId,
      subject: body.subject === undefined ? undefined : String(body.subject),
      source: sourceRaw as EntitlementSource | undefined,
      reference: body.reference === undefined ? undefined : String(body.reference),
    })

    // 防误伤：不带任何收窄条件时会把该 agent 的所有授权一并撤销。
    if (!body.subject && !body.source && body.reference === undefined && revoked > 0) {
      log.warn(`admin/entitlements revoke ALL: agent=${agentId} chain=${chain} revoked=${revoked}`)
    }
    res.json({ revoked })
  } catch (err) {
    next(err)
  }
})

export default router
