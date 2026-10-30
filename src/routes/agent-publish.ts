// ---------------------------------------------------------------------------
// Actora Gateway — 发布计划（075）
// ---------------------------------------------------------------------------
// GET /api/v1/agents/:chain/:agentId/publish-plan
//   → 单一描述源翻译出的多渠道物料（不含任何密钥；公开可读）
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { buildPublishPlan } from '../services/agent-publisher'

const router = Router()

const CHAINS = new Set(['central', 'bsc', 'ethereum', 'base'])

router.get('/:chain/:agentId/publish-plan', async (req: Request, res: Response, next) => {
  try {
    const chain = String(req.params.chain ?? '').trim().toLowerCase()
    if (!CHAINS.has(chain)) {
      res.status(400).json({ error: 'INVALID_CHAIN' })
      return
    }

    const agentId = Number(req.params.agentId)
    if (!Number.isSafeInteger(agentId) || agentId === 0) {
      res.status(400).json({ error: 'INVALID_AGENT_ID' })
      return
    }

    const plan = await buildPublishPlan(chain, agentId)
    if (!plan) {
      res.status(404).json({ error: 'AGENT_NOT_FOUND' })
      return
    }

    res.json(plan)
  } catch (err) {
    next(err)
  }
})

export default router
