// ---------------------------------------------------------------------------
// AgentX Gateway — 用户侧 Agent MPC 钱包管理（C-4）
// ---------------------------------------------------------------------------
// 挂载于 /api/v1/billing/agent-wallets（走 api 路由：apiKeyAuth + authMiddleware，
// 接受注册用户 access_token JWT 或租户 X-Api-Key）。所有操作收窄到「该租户自有
// agent」（agents.owner = tenant.wallet_address），越权返回 403。
//
//   GET    /                     — 列表（自有 agent 的 MPC 钱包绑定 + 会话状态）
//   POST   /                     — 绑定 { agentId, email, walletAddress, chain? }
//   POST   /:agentId/unlock      — 解锁 MPC 会话 { code }
//   DELETE /:agentId             — 解绑
//
// 定位：纯 Agent 支付管理。页面只关心「哪些自有 agent 配了支付钱包、付款会话是否
// 解锁」，不展示链上余额/转账等传统 Web3 功能。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { bindAgentPayerWallet, unlockAgentPayerSession } from '../services/agent-payer'
import { agentOwnedBy } from '../services/agent-ownership'

const router = Router()

/** 受支持的链（仅 OxaChain）。非法值直接拒绝，避免任意 chain 落库影响代付链路。 */
const SUPPORTED_CHAINS = ['oxachain']

/**
 * 用户归属门卫：未认证 → 401；非自有 agent → 403。
 * 返回 false 时已写响应，调用方应直接 return。
 */
async function ensureUserAgentAccess(req: Request, res: Response, agentId: number): Promise<boolean> {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'Authentication required' })
    return false
  }
  const owned = await agentOwnedBy(agentId, tenant.walletAddress)
  if (!owned) {
    res.status(403).json({ error: 'You do not own this agent' })
    return false
  }
  return true
}

// GET /api/v1/billing/agent-wallets — 列表（仅自有 agent 的绑定，含 agent 名称）
router.get('/', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const { rows } = await getPool().query(
      `SELECT ap.agent_id, ap.email, ap.wallet_address, ap.chain,
              (ap.session_token_enc IS NOT NULL AND ap.session_expires_at > NOW()) AS session_unlocked,
              ap.session_expires_at, ap.created_at, ap.updated_at,
              a.name, a.description
       FROM agent_payer_wallets ap
       JOIN agents a ON a.id = ap.agent_id AND LOWER(a.owner) = LOWER($1)
       ORDER BY ap.agent_id`,
      [tenant.walletAddress]
    )
    res.json({ wallets: rows })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/v1/billing/agent-wallets — 绑定 MPC 钱包到自有 agent
router.post('/', async (req: Request, res: Response) => {
  try {
    const { agentId, email, walletAddress, chain } = req.body || {}
    if (!agentId || !email || !walletAddress) {
      res.status(400).json({ error: 'agentId, email, and walletAddress are required' })
      return
    }
    if (chain !== undefined && chain !== null && !SUPPORTED_CHAINS.includes(String(chain))) {
      res.status(400).json({ error: `Unsupported chain: ${chain}` })
      return
    }
    if (!(await ensureUserAgentAccess(req, res, Number(agentId)))) return
    await bindAgentPayerWallet({ agentId: Number(agentId), email, walletAddress, chain })
    res.status(201).json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/v1/billing/agent-wallets/:agentId/unlock — 解锁 MPC 付款会话（邮箱验证码）
router.post('/:agentId/unlock', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.agentId)
    const { code } = req.body || {}
    if (!code) {
      res.status(400).json({ error: 'code is required' })
      return
    }
    if (!(await ensureUserAgentAccess(req, res, agentId))) return
    const result = await unlockAgentPayerSession(agentId, String(code))
    res.json({ success: true, address: result.address, expiresAt: result.expiresAt })
  } catch (err: any) {
    // 系统/上游状态错误（未配置、SDK 缺失、会话令牌为空）→ 500；验证码等业务错误 → 400
    const msg = err?.message ?? ''
    const isSystemError = msg.includes('not configured') || msg.includes('not installed') || msg.includes('empty session token')
    res.status(isSystemError ? 500 : 400).json({ error: msg })
  }
})

// DELETE /api/v1/billing/agent-wallets/:agentId — 解绑
router.delete('/:agentId', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.agentId)
    if (!(await ensureUserAgentAccess(req, res, agentId))) return
    const result = await getPool().query(
      `DELETE FROM agent_payer_wallets WHERE agent_id = $1 RETURNING agent_id`,
      [agentId]
    )
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
