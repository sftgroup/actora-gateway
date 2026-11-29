// ---------------------------------------------------------------------------
// Actora Gateway — Admin Runs（096 调用流水）
// ---------------------------------------------------------------------------
// GET /api/v1/admin/runs — 分页列出 agent_runs，支持 tenantId / subject /
//                          chain / agentId / status / from / to 过滤。
//
// 与 /admin/usage 的区别：usage 是计费口径（平台 key 的 token 汇总），
// 这里是「每一次调用的生命周期」——含 BYOK、失败原因、端到端延迟。
// 鉴权由父级 admin router 的 adminAuth 统一处理。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { listRuns, type AgentRunStatus } from '../services/agent-runs'

const router = Router()

const STATUSES: AgentRunStatus[] = ['running', 'ok', 'error']
const CHAINS = ['bsc', 'ethereum', 'base', 'central'] as const

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: code, message })
}

function parseDate(raw: unknown): { ok: true; value: Date | undefined } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
  const d = new Date(String(raw))
  return Number.isNaN(d.getTime()) ? { ok: false } : { ok: true, value: d }
}

router.get('/runs', async (req: Request, res: Response, next) => {
  try {
    const statusRaw = typeof req.query.status === 'string' ? req.query.status.trim() : ''
    if (statusRaw && !STATUSES.includes(statusRaw as AgentRunStatus)) {
      fail(res, 400, 'INVALID_STATUS', `status 必须是 ${STATUSES.join(' / ')}`)
      return
    }

    const chainRaw = typeof req.query.chain === 'string' ? req.query.chain.trim().toLowerCase() : ''
    if (chainRaw && !(CHAINS as readonly string[]).includes(chainRaw)) {
      fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${CHAINS.join(' / ')}`)
      return
    }

    const agentIdRaw = typeof req.query.agentId === 'string' ? req.query.agentId.trim() : ''
    const agentId = agentIdRaw === '' ? undefined : Number(agentIdRaw)
    if (agentId !== undefined && !Number.isSafeInteger(agentId)) {
      fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是整数')
      return
    }

    const since = parseDate(req.query.from)
    const until = parseDate(req.query.to)
    if (!since.ok || !until.ok) {
      fail(res, 400, 'INVALID_TIME_RANGE', 'from / to 必须是合法时间')
      return
    }

    const result = await listRuns({
      tenantId: typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : undefined,
      subject: typeof req.query.subject === 'string' ? req.query.subject.trim() : undefined,
      chain: chainRaw || undefined,
      agentId,
      status: statusRaw ? (statusRaw as AgentRunStatus) : undefined,
      since: since.value,
      until: until.value,
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      offset: req.query.offset !== undefined ? Number(req.query.offset) : undefined,
    })

    res.json(result)
  } catch (err) {
    next(err)
  }
})

export default router
