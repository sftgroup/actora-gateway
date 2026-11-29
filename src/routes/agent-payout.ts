// ---------------------------------------------------------------------------
// Actora Gateway — Agent 自助设置（收款地址 / 平台 LLM 兜底）
// ---------------------------------------------------------------------------
// GET /api/v1/agents/:chain/:agentId/payout   公开读（护照页 / 订阅页展示用）
// PUT /api/v1/agents/:chain/:agentId/payout   仅 owner 可写（链上 agent 校验
//                                             ownerOf；中心化 agent 校验 agents.owner）
//
// 语义：按次付费与订阅 x402 的收款方。设为 null/'' 表示**撤回收款意图** ——
// 此后该 agent 不再生成 402（直接 409 PAYOUT_NOT_CONFIGURED），而不是回落到平台。
//
// GET /api/v1/agents/:chain/:agentId/platform-llm  公开读 P6 开关
// PUT /api/v1/agents/:chain/:agentId/platform-llm  仅 owner 可写
//   开发者未配置默认 BYOK 时，是否允许平台 LLM 兜底（token 计入 owner 租户）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { authMiddleware } from '../middleware/auth'
import { AGENT_CHAIN_KEYS, parseAgentChain, type AgentChainKey } from '../platform/lib/agent-chain-key'
import { readAgentOwner } from '../services/agent-chain'
import { clearAgentPayoutCache, resolveAgentPayee } from '../services/agent-payout'
import { setAgentPayoutAddress, updateAgentPlatformLlm, type PlatformLlmPatch } from '../domains/identity-market/services/agent-store'
import { log } from '../services/chain-data-reader'

const router = Router()

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: code, message })
}

function requesterWallet(req: Request): string {
  const tenant = (req as any).tenant
  const user = (req as any).user
  const raw = user?.walletAddress ?? user?.address ?? tenant?.walletAddress ?? ''
  return String(raw).toLowerCase()
}

/**
 * 解析 `:chain`。中心化 Agent（负 ID）允许把 `central` 作为占位——所有读写最终都
 * 按 `agentId < 0` 落到 `chain='central'` 行；此前这里只认三条链，控制台传 central
 * 会直接 400，导致中心化 Agent 无法配置收款地址 / 平台兜底。
 */
function resolveRouteChain(rawChain: unknown, agentId: number): AgentChainKey | null {
  const parsed = parseAgentChain(rawChain)
  if (parsed) return parsed
  if (agentId < 0 && String(rawChain ?? '').trim().toLowerCase() === 'central') {
    return AGENT_CHAIN_KEYS[0]
  }
  return null
}

/** 归属校验：中心化 agent 看 agents.owner；链上 agent 看 chain 上 ownerOf。 */
async function isAgentOwner(agentId: number, chain: AgentChainKey, wallet: string): Promise<boolean> {
  if (agentId < 0) {
    const { rows } = await getPool().query(
      `SELECT 1 FROM agents WHERE id = $1 AND source = 'central' AND LOWER(owner) = LOWER($2)`,
      [agentId, wallet],
    )
    return rows.length > 0
  }
  const owner = await readAgentOwner(chain, BigInt(agentId))
  return Boolean(owner && owner.toLowerCase() === wallet)
}


/** GET — 公开读取当前收款地址（未配置返回 null）。 */
router.get('/:chain/:agentId/payout', async (req: Request, res: Response, next) => {
  try {
    const agentId = Number(req.params.agentId)
    const chain = Number.isFinite(agentId) ? resolveRouteChain(req.params.chain, agentId) : null
    if (!chain || !Number.isFinite(agentId)) {
      fail(res, 400, 'INVALID_PARAMS', 'chain / agentId 不合法')
      return
    }
    const payee = await resolveAgentPayee(agentId, chain)
    res.json({
      chain: agentId < 0 ? 'central' : chain,
      agentId,
      payoutAddress: payee && payee.source !== 'platform' ? payee.payTo : null,
      payTo: payee?.payTo ?? null,
      source: payee?.source ?? null,
    })
  } catch (err) {
    next(err)
  }
})

/** PUT — owner 设置 / 清除收款地址。body: { payoutAddress: string | null } */
router.put('/:chain/:agentId/payout', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const agentId = Number(req.params.agentId)
    const chain = Number.isFinite(agentId) ? resolveRouteChain(req.params.chain, agentId) : null
    if (!chain || !Number.isFinite(agentId)) {
      fail(res, 400, 'INVALID_PARAMS', 'chain / agentId 不合法')
      return
    }
    const wallet = requesterWallet(req)
    if (!wallet) {
      fail(res, 401, 'UNAUTHORIZED', '需要登录钱包')
      return
    }

    // 归属校验：中心化 agent 看 agents.owner；链上 agent 看 chain 上 ownerOf。
    if (!(await isAgentOwner(agentId, chain, wallet))) {
      fail(res, 403, 'NOT_OWNER', '只有该 agent 的 owner 可以设置收款地址')
      return
    }

    const raw = req.body?.payoutAddress
    const payoutAddress = raw === null || raw === undefined || raw === '' ? null : String(raw).trim().toLowerCase()
    if (payoutAddress !== null && !isEvmAddress(payoutAddress)) {
      fail(res, 400, 'INVALID_PAYOUT_ADDRESS', 'payoutAddress 必须是合法的 EVM 地址，或显式传 null 清除')
      return
    }

    const chainForUpdate = agentId < 0 ? 'central' : chain
    const rows = await setAgentPayoutAddress(chainForUpdate, agentId, payoutAddress)
    clearAgentPayoutCache(agentId, chainForUpdate)
    if (rows.length === 0) {
      fail(res, 404, 'AGENT_NOT_FOUND', 'agent 不存在')
      return
    }
    log.info(`payout_address updated: agent=${agentId} chain=${rows[0].chain} → ${payoutAddress ?? '(cleared)'}`)
    res.json({ chain: rows[0].chain, agentId, payoutAddress: rows[0].payout_address })
  } catch (err) {
    next(err)
  }
})

/** GET — 公开读取平台 LLM 兜底开关（P6）。 */
router.get('/:chain/:agentId/platform-llm', async (req: Request, res: Response, next) => {
  try {
    const agentId = Number(req.params.agentId)
    const chain = Number.isFinite(agentId) ? resolveRouteChain(req.params.chain, agentId) : null
    if (!chain || !Number.isFinite(agentId)) {
      fail(res, 400, 'INVALID_PARAMS', 'chain / agentId 不合法')
      return
    }
    const chainKey = agentId < 0 ? 'central' : chain
    const { rows } = await getPool().query(
      `SELECT use_platform_llm, platform_llm_model, platform_llm_daily_limit
         FROM agents WHERE chain = $1 AND id = $2 LIMIT 1`,
      [chainKey, agentId],
    )
    if (rows.length === 0) {
      fail(res, 404, 'AGENT_NOT_FOUND', 'agent 不存在')
      return
    }
    res.json({
      chain: chainKey,
      agentId,
      enabled: rows[0].use_platform_llm,
      model: rows[0].platform_llm_model,
      dailyLimit: Number(rows[0].platform_llm_daily_limit),
    })
  } catch (err) {
    next(err)
  }
})

/**
 * PUT — owner 设置平台 LLM 兜底。body 支持部分更新：
 *   { enabled?: boolean, model?: string | null, dailyLimit?: number }
 * dailyLimit 为 UTC 自然日的调用次数上限，0 表示不设日上限。
 */
router.put('/:chain/:agentId/platform-llm', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const agentId = Number(req.params.agentId)
    const chain = Number.isFinite(agentId) ? resolveRouteChain(req.params.chain, agentId) : null
    if (!chain || !Number.isFinite(agentId)) {
      fail(res, 400, 'INVALID_PARAMS', 'chain / agentId 不合法')
      return
    }
    const wallet = requesterWallet(req)
    if (!wallet) {
      fail(res, 401, 'UNAUTHORIZED', '需要登录钱包')
      return
    }
    if (!(await isAgentOwner(agentId, chain, wallet))) {
      fail(res, 403, 'NOT_OWNER', '只有该 agent 的 owner 可以修改平台 LLM 设置')
      return
    }

    const body = (req.body ?? {}) as Record<string, unknown>
    const patch: PlatformLlmPatch = {}

    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        fail(res, 400, 'INVALID_ENABLED', 'enabled 必须是布尔值')
        return
      }
      patch.enabled = body.enabled
    }
    if (body.model !== undefined) {
      const raw = body.model
      if (raw !== null && typeof raw !== 'string') {
        fail(res, 400, 'INVALID_MODEL', 'model 必须是字符串或 null')
        return
      }
      const model = typeof raw === 'string' && raw.trim() ? raw.trim() : null
      if (model && model.length > 120) {
        fail(res, 400, 'INVALID_MODEL', 'model 长度不能超过 120')
        return
      }
      patch.model = model
    }
    if (body.dailyLimit !== undefined) {
      const limit = Number(body.dailyLimit)
      if (!Number.isInteger(limit) || limit < 0 || limit > 100_000) {
        fail(res, 400, 'INVALID_DAILY_LIMIT', 'dailyLimit 必须是 0–100000 的整数（0 = 不设上限）')
        return
      }
      patch.dailyLimit = limit
    }
    if (Object.keys(patch).length === 0) {
      fail(res, 400, 'NO_UPDATES', '至少传入 enabled / model / dailyLimit 之一')
      return
    }

    const chainForUpdate = agentId < 0 ? 'central' : chain
    const row = await updateAgentPlatformLlm(chainForUpdate, agentId, patch)
    if (!row) {
      fail(res, 404, 'AGENT_NOT_FOUND', 'agent 不存在')
      return
    }
    log.info(
      `platform_llm updated: agent=${agentId} chain=${row.chain} enabled=${row.use_platform_llm} ` +
        `model=${row.platform_llm_model ?? '(default)'} dailyLimit=${row.platform_llm_daily_limit}`,
    )
    res.json({
      chain: row.chain,
      agentId,
      enabled: row.use_platform_llm,
      model: row.platform_llm_model,
      dailyLimit: Number(row.platform_llm_daily_limit),
    })
  } catch (err) {
    next(err)
  }
})

export default router
