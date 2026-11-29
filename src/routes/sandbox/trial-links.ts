import { Router, Request, Response } from 'express'
import { randomBytes } from 'node:crypto'
import { config } from '../../config'
import { getPool } from '../../lib/db'
import { TRIAL_MAX_CALLS } from '../trial'
import { requireSandbox } from './preflight'
import { isoString } from './flows'

// ── 限次试用链接（M3）─────────────────────────────────────────────────────
// 开发者给内测用户一条不可猜的链接（token 即凭证，无需登录），对方通过
// 公开端点 /api/v1/trial/:token 调用沙盒：
//   · 固定 20 次 tools/call（tools/list 免费）、7 天过期、可随时撤销；
//   · 只对未上线的沙盒有效，上线后链接返回 410；
//   · 调用记为 source='trial'（不计入上线预检，但进入调用流水）。

interface TrialLinkRow {
  id: string | number
  token: string
  max_calls: number
  used_calls: number
  expires_at: Date | string
  revoked_at: Date | string | null
  created_at: Date | string
}

function trialLinkUrl(token: string): string {
  return `${config.publicGatewayUrl.replace(/\/+$/, '')}/api/v1/trial/${token}`
}

function mapTrialLink(row: TrialLinkRow) {
  const usedCalls = Number(row.used_calls)
  const maxCalls = Number(row.max_calls)
  return {
    id: Number(row.id),
    token: row.token,
    url: trialLinkUrl(row.token),
    maxCalls,
    usedCalls,
    remaining: Math.max(0, maxCalls - usedCalls),
    expiresAt: isoString(row.expires_at),
    revokedAt: isoString(row.revoked_at),
    createdAt: isoString(row.created_at),
  }
}

const router = Router()

router.post('/agents/:id/trial-links', async (req: Request, res: Response) => {
  const agent = await requireSandbox(req, res)
  if (!agent) return

  const token = randomBytes(24).toString('base64url')
  const { rows } = await getPool().query(
    `INSERT INTO sandbox_trial_links (token, sandbox_agent_id, owner, max_calls, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '7 days')
     RETURNING id, token, max_calls, used_calls, expires_at, revoked_at, created_at`,
    [token, agent.id, agent.owner, TRIAL_MAX_CALLS]
  )
  res.status(201).json({ link: mapTrialLink(rows[0]) })
})

router.get('/agents/:id/trial-links', async (req: Request, res: Response) => {
  const agent = await requireSandbox(req, res)
  if (!agent) return

  const { rows } = await getPool().query(
    `SELECT id, token, max_calls, used_calls, expires_at, revoked_at, created_at
       FROM sandbox_trial_links
      WHERE sandbox_agent_id = $1 AND LOWER(owner) = LOWER($2)
      ORDER BY created_at DESC, id DESC`,
    [agent.id, agent.owner]
  )
  res.json({ links: rows.map(mapTrialLink) })
})

router.delete('/agents/:id/trial-links/:linkId', async (req: Request, res: Response) => {
  const agent = await requireSandbox(req, res)
  if (!agent) return

  const linkId = Number(req.params.linkId)
  if (!Number.isSafeInteger(linkId) || linkId <= 0) {
    res.status(400).json({ error: 'INVALID_LINK_ID', message: 'linkId must be a positive integer' })
    return
  }

  const { rows } = await getPool().query(
    `UPDATE sandbox_trial_links
        SET revoked_at = COALESCE(revoked_at, NOW())
      WHERE id = $1 AND sandbox_agent_id = $2 AND LOWER(owner) = LOWER($3)
      RETURNING id, token, max_calls, used_calls, expires_at, revoked_at, created_at`,
    [linkId, agent.id, agent.owner]
  )
  if (!rows[0]) {
    res.status(404).json({ error: 'TRIAL_LINK_NOT_FOUND' })
    return
  }
  res.json({ link: mapTrialLink(rows[0]) })
})

export default router
