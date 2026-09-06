// ---------------------------------------------------------------------------
// Actora Gateway — 用户侧 Agent MPC 钱包管理（C-4）
// ---------------------------------------------------------------------------
// 挂载于 /api/v1/billing/agent-wallets（走 api 路由：apiKeyAuth + authMiddleware，
// 接受注册用户 access_token JWT 或租户 X-Api-Key）。所有操作收窄到「该租户自有
// agent」（agents.owner = tenant.wallet_address），越权返回 403。
//
//   GET    /                    — 列表（自有 agent 的 MPC 钱包绑定 + 会话状态）
//   GET    /payments            — 代付流水（自有 agent 的 MPC 自动代付记录）
//   POST   /                    — 绑定 { agentId, email, walletAddress, chain?, code? }
//                                  code 提供时绑定即解锁（同时校验邮箱归属）
//   POST   /:agentId/unlock     — 解锁 MPC 会话 { code }
//   DELETE /:agentId            — 解绑
//
// 定位：纯 Agent 支付管理。页面只关心「哪些自有 agent 配了支付钱包、付款会话是否
// 解锁、自动代付花了多少」，不展示链上余额/转账等传统 Web3 功能。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { bindAgentPayerWallet, unlockAgentPayerSession } from '../services/agent-payer'
import { agentOwnedBy } from '../services/agent-ownership'

const router = Router()

/** 受支持的链（仅 OxaChain）。非法值直接拒绝，避免任意 chain 落库影响代付链路。 */
const SUPPORTED_CHAINS = ['oxachain']

/** 系统/上游状态错误（非客户端输入错误）的消息特征。 */
const SYSTEM_ERROR_HINTS = ['not configured', 'not installed', 'empty session token']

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

// GET /api/v1/billing/agent-wallets/payments — 代付流水（自有 agent 的 MPC 自动代付记录）
router.get('/payments', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const { rows } = await getPool().query(
      `SELECT p.agent_id, a.name AS agent_name, p.amount_wei, p.ref_id, p.rail, p.created_at
       FROM a2a_pay_log p
       JOIN agent_payer_wallets ap ON LOWER(ap.wallet_address) = LOWER(p.payer)
       JOIN agents a ON a.id = ap.agent_id AND LOWER(a.owner) = LOWER($1)
       ORDER BY p.created_at DESC
       LIMIT 200`,
      [tenant.walletAddress]
    )
    res.json({ payments: rows })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/v1/billing/agent-wallets — 绑定 MPC 钱包到自有 agent
// code 可选：提供时绑定即解锁（以该邮箱 + 验证码换取付款会话），
// 同时天然校验邮箱归属——验证码错误则拒绝解锁（绑定元数据已落库，可稍后单独解锁）。
router.post('/', async (req: Request, res: Response) => {
  try {
    const { agentId, email, walletAddress, chain, code } = req.body || {}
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
    if (code) {
      try {
        await unlockAgentPayerSession(Number(agentId), String(code))
      } catch (unlockErr: any) {
        const msg = unlockErr?.message ?? ''
        const isSystemError = SYSTEM_ERROR_HINTS.some(h => msg.includes(h))
        if (isSystemError) {
          res.status(500).json({ error: msg })
        } else {
          // 验证码错误/过期：绑定已生效（元数据），付款会话待解锁。
          res.status(400).json({ error: msg, bound: true, unlockRequired: true })
        }
        return
      }
    }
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
    const isSystemError = SYSTEM_ERROR_HINTS.some(h => msg.includes(h))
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
