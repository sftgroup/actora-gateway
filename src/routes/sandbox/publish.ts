import { Router, Request, Response } from 'express'
import { getPool } from '../../lib/db'
import { markSandboxAgentPublished } from '../../domains/identity-market/services/agent-store'
import { PUBLISH_CHAINS } from './limits'
import { computePreflight, requireSandbox } from './preflight'

const router = Router()

router.post('/agents/:id/publish', async (req: Request, res: Response) => {
  const tenant = req.tenant
  const agent = await requireSandbox(req, res)
  if (!agent || !tenant) return

  const chain = String(req.body?.chain ?? '').trim().toLowerCase()
  if (!PUBLISH_CHAINS.has(chain)) {
    res.status(400).json({ error: 'INVALID_CHAIN', message: `chain must be one of ${[...PUBLISH_CHAINS].join(', ')}` })
    return
  }
  const agentId = Number(req.body?.agentId)
  if (!Number.isSafeInteger(agentId) || agentId <= 0) {
    res.status(400).json({ error: 'INVALID_AGENT_ID', message: 'agentId must be a positive on-chain id' })
    return
  }

  const preflight = await computePreflight(agent)
  if (!preflight.ready) {
    res.status(409).json({ error: 'PREFLIGHT_INCOMPLETE', checks: preflight.checks })
    return
  }

  const { rows } = await getPool().query(
    `SELECT id, owner FROM agents
      WHERE chain = $1 AND id = $2 AND is_active = true`,
    [chain, agentId]
  )
  const target = rows[0]
  if (!target) {
    res.status(404).json({ error: 'TARGET_AGENT_NOT_FOUND', message: `agent ${agentId} not found on ${chain}` })
    return
  }
  if (String(target.owner).toLowerCase() !== tenant.walletAddress.toLowerCase()) {
    res.status(403).json({ error: 'TARGET_NOT_OWNED', message: 'Target agent is owned by another wallet' })
    return
  }

  // 只标记归属：沙盒行保留（is_active=false），sandbox_test_runs 也不删，
  // 这样「上线后日志不丢」，M5 的流水页继续按沙盒 ID 查得到。
  await markSandboxAgentPublished(agent.id, agentId)

  res.json({
    sandboxId: agent.id,
    published: { chain, agentId },
    logsKept: true,
  })
})

export default router
