// ---------------------------------------------------------------------------
// AgentX Gateway — Agent Payer Routes（agent MPC 钱包管理）
// ---------------------------------------------------------------------------
// GET    /agent-payers                — 列表（admin 全量；tenant 仅自有 agent）
// GET    /agent-payers/:agentId       — 详情 + 链上余额
// POST   /agent-payers                — 绑定 { agentId, email, walletAddress, chain? }
// POST   /agent-payers/:agentId/unlock— 解锁 MPC 会话 { code }
// DELETE /agent-payers/:agentId       — 解绑
//
// 鉴权：agentPayerAuth（平台 ADMIN_KEY → scope 'admin'；租户 API Key → scope
// 'tenant'）。tenant scope 下所有操作收窄到「该租户自有 agent」（agents.owner =
// tenant.wallet_address），越权返回 403。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { agentPayerAuth } from '../middleware/agentPayerAuth'
import { bindAgentPayerWallet, resolveAgentPayer, unlockAgentPayerSession, agentPayerChainBalance } from '../services/agent-payer'

const router = Router()

router.use(agentPayerAuth)

/** agent 是否属于某租户（agents.owner = 租户钱包地址）。 */
async function agentOwnedByTenant(agentId: number, walletAddress: string): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM agents WHERE id = $1 AND LOWER(owner) = LOWER($2)`,
    [agentId, walletAddress]
  )
  return rows.length > 0
}

/**
 * tenant scope 下的归属门卫：非自有 agent → 403。
 * admin scope 恒放行。返回 false 时已写响应，调用方应直接 return。
 */
async function ensureTenantAgentAccess(req: Request, res: Response, agentId: number): Promise<boolean> {
  const auth = req.agentPayerAuth
  if (!auth) {
    res.status(401).json({ error: 'Unauthorized' })
    return false
  }
  if (auth.scope === 'admin') return true
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'Tenant not resolved' })
    return false
  }
  const owned = await agentOwnedByTenant(agentId, tenant.walletAddress)
  if (!owned) {
    res.status(403).json({ error: 'Tenant does not own this agent' })
    return false
  }
  return true
}

/** tenant scope：SQL 追加归属过滤；admin scope：全量。 */
function ownershipWhere(req: Request): string {
  const auth = req.agentPayerAuth
  const tenant = req.tenant
  if (auth?.scope === 'tenant' && tenant) {
    return ` JOIN agents a ON a.id = ap.agent_id AND LOWER(a.owner) = LOWER('${tenant.walletAddress.replace(/'/g, "''")}')`
  }
  return ''
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const join = ownershipWhere(req)
    const { rows } = await getPool().query(
      `SELECT ap.agent_id, ap.email, ap.wallet_address, ap.chain,
              (ap.session_token_enc IS NOT NULL AND ap.session_expires_at > NOW()) AS session_unlocked,
              ap.session_expires_at, ap.created_at, ap.updated_at
       FROM agent_payer_wallets ap${join}
       ORDER BY ap.agent_id`
    )
    res.json({ wallets: rows })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

router.get('/:agentId', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.agentId)
    if (!(await ensureTenantAgentAccess(req, res, agentId))) return
    const wallet = await resolveAgentPayer(agentId)
    if (!wallet) { res.status(404).json({ error: 'No agent payer wallet bound' }); return }
    const balance = await agentPayerChainBalance(wallet.walletAddress)
    res.json({ wallet, chainBalanceWei: balance })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/', async (req: Request, res: Response) => {
  try {
    const { agentId, email, walletAddress, chain } = req.body || {}
    if (!agentId || !email || !walletAddress) {
      res.status(400).json({ error: 'agentId, email, and walletAddress are required' })
      return
    }
    if (!(await ensureTenantAgentAccess(req, res, Number(agentId)))) return
    await bindAgentPayerWallet({ agentId: Number(agentId), email, walletAddress, chain })
    res.status(201).json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/:agentId/unlock', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.agentId)
    const { code } = req.body || {}
    if (!code) { res.status(400).json({ error: 'code is required' }); return }
    if (!(await ensureTenantAgentAccess(req, res, agentId))) return
    const result = await unlockAgentPayerSession(agentId, String(code))
    res.json({ success: true, address: result.address, expiresAt: result.expiresAt })
  } catch (err: any) {
    res.status(400).json({ error: err.message })
  }
})

router.delete('/:agentId', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.agentId)
    if (!(await ensureTenantAgentAccess(req, res, agentId))) return
    const result = await getPool().query(
      `DELETE FROM agent_payer_wallets WHERE agent_id = $1 RETURNING agent_id`,
      [agentId]
    )
    if (result.rows.length === 0) { res.status(404).json({ error: 'Not found' }); return }
    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
