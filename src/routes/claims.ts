// ---------------------------------------------------------------------------
// Actora Gateway — 一次性领取（Stripe 支付 → MCP API Key）
// ---------------------------------------------------------------------------
// 公开接口（支付凭证本身即权限）：
//   POST /api/v1/claims/stripe  { sessionId }  — 平台 Stripe 成功页
//   POST /api/v1/claims/code    { code }       — 发布者 BYO Stripe 成功页
//
// 安全要点：
//   - sessionId 必须经 Stripe 校验为已支付，归属与 purpose 以 metadata 为准；
//   - code 只存 hash，192-bit 随机，领取一次即失效；
//   - 明文 API Key 只在本次响应出现，服务端只落 hash。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { retrieveCheckoutSession, stripeConfigured } from '../services/stripe'
import { claimCodesPort, type ConsumedClaimLike } from '../shared/contracts'
import { log } from '../services/chain-data-reader'

const router = Router()

const CLAIM_RPM = 10
const WINDOW_MS = 60_000
const hits = new Map<string, number[]>()

function rateLimited(ip: string | undefined): boolean {
  const key = ip || 'unknown'
  const now = Date.now()
  const recent = (hits.get(key) ?? []).filter(t => now - t < WINDOW_MS)
  if (recent.length >= CLAIM_RPM) {
    hits.set(key, recent)
    return true
  }
  recent.push(now)
  hits.set(key, recent)
  return false
}

function sendClaim(res: Response, claim: ConsumedClaimLike | null): void {
  if (!claim) {
    res.status(404).json({ error: 'Claim code is invalid, expired, or already used' })
    return
  }
  // 明文 Key 只出现一次，禁止任何缓存。
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    apiKey: claim.apiKey,
    email: claim.email,
    tenantId: claim.tenantId,
    address: claim.address,
    purpose: claim.purpose,
    agentId: claim.agentId,
    chain: claim.chain,
  })
}

// POST /api/v1/claims/stripe — 平台套餐成功页用 session_id 领取
router.post('/stripe', async (req: Request, res: Response) => {
  if (rateLimited(req.ip)) {
    res.status(429).json({ error: 'Too many attempts, retry later' })
    return
  }
  const sessionId = String(req.body?.sessionId ?? '').trim()
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId is required' })
    return
  }
  if (!stripeConfigured()) {
    res.status(503).json({ error: 'Stripe is not configured' })
    return
  }

  const session = await retrieveCheckoutSession(sessionId)
  if (!session) {
    res.status(400).json({ error: 'Unknown checkout session' })
    return
  }
  const meta = (session.metadata ?? {}) as Record<string, string>
  const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required'
  if (!paid || String(meta.purpose ?? '') !== 'tenant-plan') {
    res.status(409).json({ error: 'This checkout session is not a completed tenant-plan purchase' })
    return
  }

  try {
    sendClaim(res, await claimCodesPort().consumeBySession(sessionId))
  } catch (err) {
    log.error(`claim by session failed: ${(err as Error).message}`)
    res.status(500).json({ error: 'Failed to issue API key' })
  }
})

// POST /api/v1/claims/code — 发布者 BYO Stripe 成功页用一次性 code 领取
router.post('/code', async (req: Request, res: Response) => {
  if (rateLimited(req.ip)) {
    res.status(429).json({ error: 'Too many attempts, retry later' })
    return
  }
  const code = String(req.body?.code ?? '').trim()
  if (!/^claim_[a-f0-9]{48}$/.test(code)) {
    res.status(400).json({ error: 'Invalid claim code format' })
    return
  }

  try {
    sendClaim(res, await claimCodesPort().consumeByCode(code))
  } catch (err) {
    log.error(`claim by code failed: ${(err as Error).message}`)
    res.status(500).json({ error: 'Failed to issue API key' })
  }
})

export default router
