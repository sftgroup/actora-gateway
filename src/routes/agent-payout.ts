// ---------------------------------------------------------------------------
// Actora Gateway — Agent 收款地址（payout_address）自助管理
// ---------------------------------------------------------------------------
// GET /api/v1/agents/:chain/:agentId/payout   公开读（护照页 / 订阅页展示用）
// PUT /api/v1/agents/:chain/:agentId/payout   仅 owner 可写（链上 agent 校验
//                                             ownerOf；中心化 agent 校验 agents.owner）
//
// 语义：按次付费与订阅 x402 的收款方。设为 null/'' 表示**撤回收款意图** ——
// 此后该 agent 不再生成 402（直接 409 PAYOUT_NOT_CONFIGURED），而不是回落到平台。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { authMiddleware } from '../middleware/auth'
import { parseAgentChain, readAgentOwner } from '../services/agent-chain'
import { clearAgentPayoutCache, resolveAgentPayee } from '../services/agent-payout'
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

/** GET — 公开读取当前收款地址（未配置返回 null）。 */
router.get('/:chain/:agentId/payout', async (req: Request, res: Response, next) => {
  try {
    const chain = parseAgentChain(String(req.params.chain))
    const agentId = Number(req.params.agentId)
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
    const chain = parseAgentChain(String(req.params.chain))
    const agentId = Number(req.params.agentId)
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
    if (agentId < 0) {
      const { rows } = await getPool().query(
        `SELECT 1 FROM agents WHERE id = $1 AND source = 'central' AND LOWER(owner) = LOWER($2)`,
        [agentId, wallet],
      )
      if (rows.length === 0) {
        fail(res, 403, 'NOT_OWNER', '只有该 agent 的 owner 可以设置收款地址')
        return
      }
    } else {
      const owner = await readAgentOwner(chain, BigInt(agentId))
      if (!owner || owner.toLowerCase() !== wallet) {
        fail(res, 403, 'NOT_OWNER', '只有该 agent 的 owner 可以设置收款地址')
        return
      }
    }

    const raw = req.body?.payoutAddress
    const payoutAddress = raw === null || raw === undefined || raw === '' ? null : String(raw).trim().toLowerCase()
    if (payoutAddress !== null && !isEvmAddress(payoutAddress)) {
      fail(res, 400, 'INVALID_PAYOUT_ADDRESS', 'payoutAddress 必须是合法的 EVM 地址，或显式传 null 清除')
      return
    }

    const chainForUpdate = agentId < 0 ? 'central' : chain
    const { rows } = await getPool().query(
      `UPDATE agents SET payout_address = $3, updated_at = NOW()
        WHERE chain = $1 AND id = $2
        RETURNING chain, id, payout_address`,
      [chainForUpdate, agentId, payoutAddress],
    )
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

export default router
