// ---------------------------------------------------------------------------
// Actora Gateway — 信誉透镜路由（公开只读）
// ---------------------------------------------------------------------------
// GET /api/v1/reputation-lens?chain=bsc&agentId=12
// GET /api/v1/reputation-lens/:chain/:agentId
// GET /api/v1/reputation-lens/:chain/:agentId/reviews?limit=50
//
// 仅接受已开通 canonical ReputationRegistry 的三链（bsc / ethereum / base）；
// chain 或 agentId 非法一律 400，避免误读其它链的同名 agentId。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { MARKET_CHAINS } from '../services/chain-config'
import type { ChainKey } from '../services/chain-config'
import { buildReputationLens, loadAgentReviews } from '../services/reputation-lens'

const router = Router()

/** 解析链参数：未注册 / 非市场链 → null。 */
function parseChain(raw: unknown): ChainKey | null {
  const v = String(raw ?? '').trim().toLowerCase()
  return (MARKET_CHAINS as readonly string[]).includes(v) ? (v as ChainKey) : null
}

/** agentId：非负整数（canonical agentId 0-based）。 */
function parseAgentId(raw: unknown): number | null {
  const v = String(raw ?? '').trim()
  if (!/^\d+$/.test(v)) return null
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : null
}

async function handle(req: Request, res: Response): Promise<void> {
  const chain = parseChain(req.query.chain ?? req.params.chain)
  const agentId = parseAgentId(req.query.agentId ?? req.params.agentId)

  if (!chain) {
    res.status(400).json({ error: `invalid chain (use ${MARKET_CHAINS.join(' | ')})` })
    return
  }
  if (agentId === null) {
    res.status(400).json({ error: 'invalid agentId' })
    return
  }

  try {
    res.json(await buildReputationLens(chain, agentId))
  } catch (err) {
    console.error('[reputation-lens] build failed:', (err as Error).message)
    res.status(500).json({ error: 'Failed to build reputation lens' })
  }
}

/** 逐条评价：与透镜同一套链/agentId 校验。 */
async function handleReviews(req: Request, res: Response): Promise<void> {
  const chain = parseChain(req.params.chain)
  const agentId = parseAgentId(req.params.agentId)
  const rawLimit = Number(req.query.limit ?? 50)
  const limit = Number.isFinite(rawLimit) ? rawLimit : 50

  if (!chain) {
    res.status(400).json({ error: `invalid chain (use ${MARKET_CHAINS.join(' | ')})` })
    return
  }
  if (agentId === null) {
    res.status(400).json({ error: 'invalid agentId' })
    return
  }

  try {
    res.json({ chain, agentId, reviews: await loadAgentReviews(chain, agentId, limit) })
  } catch (err) {
    console.error('[reputation-lens] reviews query failed:', (err as Error).message)
    res.status(500).json({ error: 'Failed to load agent reviews' })
  }
}

router.get('/:chain/:agentId/reviews', handleReviews)
router.get('/:chain/:agentId', handle)
router.get('/', handle)

export default router
