// ---------------------------------------------------------------------------
// Actora Gateway — Agent Claim API (P2.2)
// ---------------------------------------------------------------------------
// POST /challenge           生成一次性签名挑战（10 分钟有效）
// POST /claim               验签 + 链上复核 owner，写入 agent_claims / platform_agents
// GET  /:chain/:agentId     查询认领状态
//
// 前置：agent 必须已进入候选池（agent_candidates，由发现器写入），
// 或已被平台引入（platform_agents 有对应行）。
// 链上 owner 以 ownerOf 为准，owner 变更后旧挑战失效（claim 时二次复核）。
// ---------------------------------------------------------------------------

import crypto from 'crypto'
import { Router, Request, Response } from 'express'
import { verifyMessage } from 'viem'
import { getPool } from '../lib/db'
import { parseAgentChain, parseAgentId, readAgentOwner } from '../services/agent-chain'
import { syncAgentSpecFromAgent } from '../services/agent-spec'

const router = Router()

const CHALLENGE_TTL_MS = 10 * 60 * 1000
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const NONCE_RE = /^[0-9a-f]{64}$/

function fail(res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>): void {
  res.status(status).json({ error: code, message, ...(extra ?? {}) })
}

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_RE.test(value.trim())
}

/** 固定挑战消息模板 —— 客户端必须原样签名（不信任前端自行拼接）。 */
function buildClaimMessage(params: {
  chain: string
  agentId: number
  ownerAddress: string
  nonce: string
  expiresAt: string
}): string {
  return [
    'Actora Agent Claim',
    `chain: ${params.chain}`,
    `agentId: ${params.agentId}`,
    `owner: ${params.ownerAddress}`,
    `nonce: ${params.nonce}`,
    `expiresAt: ${params.expiresAt}`,
  ].join('\n')
}

/** 认证上下文：优先 req.user（若上游注入了），否则用 authMiddleware 的 req.tenant。 */
function requester(req: Request): { address: string | null; tenantId: string | null } {
  const user = (req as any).user
  const tenant = (req as any).tenant
  const rawAddress = user?.address ?? user?.walletAddress ?? tenant?.walletAddress ?? ''
  return {
    address: rawAddress ? String(rawAddress).toLowerCase() : null,
    tenantId: user?.tenantId ?? tenant?.id ?? null,
  }
}

// ── POST /challenge ─────────────────────────────────────────────────────────

router.post('/challenge', async (req: Request, res: Response) => {
  try {
    const body = req.body ?? {}
    const chain = parseAgentChain(body.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 bsc / ethereum / base')

    const agentId = parseAgentId(body.agentId)
    if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是正整数')

    const ownerAddress = typeof body.ownerAddress === 'string' ? body.ownerAddress.trim() : ''
    if (!isAddress(ownerAddress)) return fail(res, 400, 'INVALID_ADDRESS', 'ownerAddress 不是合法地址')

    const pool = getPool()
    // 候选池只是发现器的产物。平台自己引入（source='platform'）的 agent 不会经过
    // 发现器，若只认 candidate 会让这批 agent 永远无法被 owner 认领上架，
    // 因此 platform_agents 里已有的行同样视为可认领。
    const eligible = await pool.query(
      `SELECT 1 FROM agent_candidates WHERE chain = $1 AND agent_id = $2
       UNION ALL
       SELECT 1 FROM platform_agents WHERE chain = $1 AND agent_id = $2
       LIMIT 1`,
      [chain, agentId],
    )
    if (eligible.rows.length === 0) {
      return fail(res, 404, 'NOT_CANDIDATE', '该 agent 不在候选池，无法认领')
    }

    const onchainOwner = await readAgentOwner(chain, BigInt(agentId))
    if (!onchainOwner || onchainOwner.toLowerCase() !== ownerAddress.toLowerCase()) {
      return fail(res, 403, 'NOT_OWNER', '链上 owner 与 ownerAddress 不一致')
    }

    const nonce = crypto.randomBytes(32).toString('hex')
    const expiresAtDate = new Date(Date.now() + CHALLENGE_TTL_MS)
    const expiresAt = expiresAtDate.toISOString()
    const message = buildClaimMessage({ chain, agentId, ownerAddress, nonce, expiresAt })

    await pool.query(
      `INSERT INTO agent_claim_challenges (nonce, chain, agent_id, owner_address, message, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [nonce, chain, agentId, ownerAddress, message, expiresAtDate],
    )

    res.json({ nonce, message, expiresAt })
  } catch (err: any) {
    console.error('[agent-claims] challenge error:', err?.message)
    fail(res, 500, 'INTERNAL', '生成认领挑战失败')
  }
})

// ── POST /claim ─────────────────────────────────────────────────────────────

router.post('/claim', async (req: Request, res: Response) => {
  const body = req.body ?? {}
  const chain = parseAgentChain(body.chain)
  if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 bsc / ethereum / base')

  const agentId = parseAgentId(body.agentId)
  if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是正整数')

  const nonce = typeof body.nonce === 'string' ? body.nonce.trim().toLowerCase() : ''
  if (!NONCE_RE.test(nonce)) return fail(res, 400, 'INVALID_NONCE', 'nonce 格式非法')

  const signature = typeof body.signature === 'string' ? body.signature.trim() : ''
  if (!/^0x[0-9a-fA-F]+$/.test(signature)) {
    return fail(res, 400, 'INVALID_SIGNATURE_FORMAT', 'signature 格式非法')
  }

  const pool = getPool()
  let client: any = null

  try {
    const { rows } = await pool.query(
      `SELECT nonce, chain, agent_id, owner_address, message, expires_at, used_at
         FROM agent_claim_challenges
        WHERE nonce = $1
        LIMIT 1`,
      [nonce],
    )
    const challenge = rows[0]
    if (!challenge) return fail(res, 400, 'CHALLENGE_INVALID', '挑战不存在')

    if (challenge.used_at) return fail(res, 400, 'CHALLENGE_INVALID', '挑战已被使用')
    if (new Date(challenge.expires_at).getTime() <= Date.now()) {
      return fail(res, 400, 'CHALLENGE_INVALID', '挑战已过期')
    }
    if (challenge.chain !== chain || Number(challenge.agent_id) !== agentId) {
      return fail(res, 400, 'CHALLENGE_INVALID', '挑战与 chain / agentId 不匹配')
    }

    const ownerAddress = String(challenge.owner_address)

    let validSignature = false
    try {
      validSignature = await verifyMessage({
        address: ownerAddress as `0x${string}`,
        message: String(challenge.message),
        signature: signature as `0x${string}`,
      })
    } catch {
      validSignature = false
    }
    if (!validSignature) return fail(res, 401, 'BAD_SIGNATURE', '签名校验失败')

    // 防转移：签名后 owner 变化则拒绝（挑战只在当时 owner 有效）。
    const onchainOwner = await readAgentOwner(chain, BigInt(agentId))
    if (!onchainOwner || onchainOwner.toLowerCase() !== ownerAddress.toLowerCase()) {
      return fail(res, 403, 'NOT_OWNER', '链上 owner 已变化')
    }

    const { tenantId } = requester(req)

    client = await (pool as any).connect()
    await client.query('BEGIN')

    const claimed = await client.query(
      `INSERT INTO agent_claims (chain, agent_id, owner_address, nonce, signature)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (chain, agent_id) DO NOTHING`,
      [chain, agentId, ownerAddress, nonce, signature],
    )
    if (claimed.rowCount === 0) {
      await client.query('ROLLBACK')
      return fail(res, 409, 'ALREADY_CLAIMED', '该 agent 已被认领')
    }

    await client.query(
      `INSERT INTO platform_agents (chain, agent_id, tenant_id, source)
       VALUES ($1, $2, $3, 'claimed')
       ON CONFLICT (chain, agent_id) DO UPDATE
         SET tenant_id = EXCLUDED.tenant_id, source = 'claimed'`,
      [chain, agentId, tenantId],
    )

    await client.query(
      `UPDATE agent_claim_challenges SET used_at = NOW() WHERE nonce = $1`,
      [nonce],
    )

    await client.query('COMMIT')
    client.release()
    client = null

    // 064：认领后补一份 AgentSpec（该 agent 从此进入市场描述集）。
    await syncAgentSpecFromAgent(chain, agentId, ownerAddress)

    res.json({ ok: true })
  } catch (err: any) {
    if (client) {
      try {
        await client.query('ROLLBACK')
      } catch {
        // 忽略回滚失败，保留原始错误
      }
    }
    console.error('[agent-claims] claim error:', err?.message)
    fail(res, 500, 'INTERNAL', '认领失败')
  } finally {
    if (client) {
      try {
        client.release()
      } catch {
        // ignore
      }
    }
  }
})

// ── GET /:chain/:agentId ────────────────────────────────────────────────────

router.get('/:chain/:agentId', async (req: Request, res: Response) => {
  try {
    const chain = parseAgentChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 bsc / ethereum / base')

    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是正整数')

    const pool = getPool()
    const [claimRes, platformRes] = await Promise.all([
      pool.query(
        `SELECT owner_address, claimed_at FROM agent_claims WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
        [chain, agentId],
      ),
      pool.query(
        `SELECT source FROM platform_agents WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
        [chain, agentId],
      ),
    ])
    const claim = claimRes.rows[0]

    res.json({
      chain,
      agentId,
      claimed: Boolean(claim),
      ownerAddress: claim?.owner_address ?? null,
      claimedAt: claim?.claimed_at ?? null,
      source: platformRes.rows[0]?.source ?? null,
    })
  } catch (err: any) {
    console.error('[agent-claims] status error:', err?.message)
    fail(res, 500, 'INTERNAL', '查询认领状态失败')
  }
})

export default router
