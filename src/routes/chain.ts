// ---------------------------------------------------------------------------
// Actora Gateway — Real-time Chain Data API
// ---------------------------------------------------------------------------
// Public read-only endpoints backed by the SDK-based ChainDataReader service.
// These query the chain directly (no DB cache) — complementary to the indexed
// /api/v1/agents endpoints. All support ?chain=sepolia|内部测试链|bsc (default: 内部测试链).
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import type { PlanDetail } from '@actora/sdk'
import { chainDataReader, log } from '../services/chain-data-reader'
import type { ChainKey } from '../services/chain-data-reader'
import { hasSubscriptionAccess } from '../entries/u3-http-clients/payments'
import { normalizeChain } from '../services/chain-config'
import { BadRequestError } from '../middleware/error-handler'

const router = Router()

/**
 * 链归一化（#12）：省略 → BSC（生产默认）；非空但未注册 → 400。
 * 此前未识别的链会被静默当成默认链查询，调用方拿到错链数据而不自知。
 *
 * `offchainAgentChain`：中心化 Agent（负 ID）没有链上合约，前端会按 URL 带
 * `chain=central`。把它当作「省略」处理（落到默认链），实际判定由
 * resolveAccess 的链下 fiat/x402 分支完成 —— 该分支不按 chain 过滤。
 */
function resolveChain(req: Request, offchainAgentChain?: string): ChainKey {
  const raw = offchainAgentChain && req.query.chain === offchainAgentChain ? undefined : req.query.chain
  const chain = normalizeChain(raw, 'bsc')
  if (!chain) {
    throw new BadRequestError(`Unsupported chain "${String(req.query.chain)}" (use sepolia | bsc | ethereum | base)`)
  }
  return chain
}

/** 未部署链（预留）→ 503，避免对 0x0 合约发起查询。 */
function assertChainConfigured(chain: ChainKey): boolean {
  return chainDataReader.isChainConfigured(chain)
}

/** JSON 化：PlanDetail 的 5 个 bigint 字段全部转字符串（漏一个就 500）。 */
function serializePlan(plan: PlanDetail) {
  return {
    ...plan,
    price: plan.price.toString(),
    subscriptionPrice: plan.subscriptionPrice.toString(),
    usagePrice: plan.usagePrice.toString(),
    maxUsage: plan.maxUsage.toString(),
    totalUsageLimit: plan.totalUsageLimit.toString(),
  }
}

// GET /api/v1/chain/health?chain= → live chain status (block number + totals)
router.get('/health', async (req: Request, res: Response, next) => {
  const t0 = Date.now()
  try {
    const chain = resolveChain(req)
    if (!assertChainConfigured(chain)) {
      log.info(`GET /chain/health (chain=${chain}) → pending (contracts not deployed)`)
      res.json({ status: 'pending', chain, blockNumber: null, totalAgents: 0, time: new Date().toISOString() })
      return
    }
    const [blockNumber, totalAgents] = await Promise.all([
      chainDataReader.getBlockNumber(chain),
      chainDataReader.totalAgents(chain),
    ])
    log.info(`GET /chain/health (chain=${chain}) → block=${blockNumber} total=${totalAgents} in ${Date.now() - t0}ms`)
    res.json({ status: 'ok', chain, blockNumber, totalAgents, time: new Date().toISOString() })
  } catch (err) {
    log.error(`GET /chain/health failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/chain/total?chain= → total agent count
router.get('/total', async (req: Request, res: Response, next) => {
  const t0 = Date.now()
  try {
    const chain = resolveChain(req)
    if (!assertChainConfigured(chain)) {
      res.status(503).json({ error: `chain "${chain}" not deployed yet` })
      return
    }
    const totalAgents = await chainDataReader.totalAgents(chain)
    log.info(`GET /chain/total (chain=${chain}) → ${totalAgents} in ${Date.now() - t0}ms`)
    res.json({ chain, totalAgents })
  } catch (err) {
    log.error(`GET /chain/total failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/chain/agents?chain=&fromId=&toId=&activeOnly=&capabilities=
router.get('/agents', async (req: Request, res: Response, next) => {
  const t0 = Date.now()
  try {
    const chain = resolveChain(req)
    if (!assertChainConfigured(chain)) {
      res.status(503).json({ error: `chain "${chain}" not deployed yet` })
      return
    }
    const fromId = req.query.fromId ? Number(req.query.fromId) : undefined
    const toId = req.query.toId ? Number(req.query.toId) : undefined
    const activeOnly = req.query.activeOnly === 'true' || req.query.activeOnly === '1'
    const capabilities = String(req.query.capabilities ?? '')
      .split(',').map(s => s.trim()).filter(Boolean)
    const agents = await chainDataReader.listAgents(chain, { fromId, toId, activeOnly, capabilities })
    log.info(`GET /chain/agents (chain=${chain}, fromId=${fromId ?? '-'}, toId=${toId ?? '-'}, activeOnly=${activeOnly}, capabilities=[${capabilities.join(',')}]) → ${agents.length} agents in ${Date.now() - t0}ms`)
    res.json({ chain, agents, total: agents.length })
  } catch (err) {
    log.error(`GET /chain/agents failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/chain/agents/:agentId?chain=
router.get('/agents/:agentId', async (req: Request, res: Response, next) => {
  const t0 = Date.now()
  try {
    const chain = resolveChain(req)
    if (!assertChainConfigured(chain)) {
      res.status(503).json({ error: `chain "${chain}" not deployed yet` })
      return
    }
    const agentId = Number(req.params.agentId)
    if (!Number.isInteger(agentId) || agentId <= 0) {
      res.status(400).json({ error: 'Invalid agent id' })
      return
    }
    const [exists, metadata] = await Promise.all([
      chainDataReader.agentExists(chain, agentId),
      chainDataReader.getAgentMetadata(chain, agentId),
    ])
    log.info(`GET /chain/agents/${agentId} (chain=${chain}) → exists=${exists} name="${metadata.name}" in ${Date.now() - t0}ms`)
    res.json({ chain, agentId, exists, metadata })
  } catch (err) {
    log.error(`GET /chain/agents/:id failed (agentId=${req.params.agentId}): ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/chain/plans/:planId?chain=
router.get('/plans/:planId', async (req: Request, res: Response, next) => {
  const t0 = Date.now()
  try {
    const chain = resolveChain(req)
    if (!assertChainConfigured(chain)) {
      res.status(503).json({ error: `chain "${chain}" not deployed yet` })
      return
    }
    const planId = Number(req.params.planId)
    if (!Number.isInteger(planId) || planId <= 0) {
      res.status(400).json({ error: 'Invalid plan id' })
      return
    }
    const plan = await chainDataReader.getPlan(chain, planId)
    log.info(`GET /chain/plans/${planId} (chain=${chain}) → agentId=${plan.agentId} period="${plan.period}" active=${plan.active} in ${Date.now() - t0}ms`)
    res.json({ chain, plan: serializePlan(plan) })
  } catch (err) {
    log.error(`GET /chain/plans/:id failed (planId=${req.params.planId}): ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/chain/check-subscription?chain=&subscriber=&agentId=
router.get('/check-subscription', async (req: Request, res: Response, next) => {
  const t0 = Date.now()
  try {
    const chain = resolveChain(req, 'central')
    if (!assertChainConfigured(chain)) {
      res.status(503).json({ error: `chain "${chain}" not deployed yet` })
      return
    }
    const subscriber = String(req.query.subscriber ?? '')
    const agentId = Number(req.query.agentId)
    if (!subscriber || !agentId) {
      log.warn(`GET /chain/check-subscription missing params (subscriber="${subscriber}", agentId=${req.query.agentId})`)
      res.status(400).json({ error: 'subscriber and agentId are required' })
      return
    }
    const active = await hasSubscriptionAccess(subscriber, agentId, chain)
    log.info(`GET /chain/check-subscription (chain=${chain}, subscriber=${subscriber}, agentId=${agentId}) → active=${active} in ${Date.now() - t0}ms`)
    res.json({ chain, subscriber, agentId, active })
  } catch (err) {
    log.error(`GET /chain/check-subscription failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
