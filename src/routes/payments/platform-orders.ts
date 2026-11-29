// ---------------------------------------------------------------------------
// Actora Gateway — Unified payment create entry (dispatch by rail)
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { createPaymentIntent } from '../../services/payment-intents'
import { log } from '../../services/chain-data-reader'
import { resolveChain, sendPaymentError } from './errors'

const router = Router()

// POST /api/v1/payments — unified create (dispatch by rail)
// body: { method, subscriber, agentId, planId?, period?, amountCents?, currency?,
//         chain?, txHash?, valueWei?, successUrl?, cancelUrl?,
//         purpose?: 'agent-subscription' | 'tenant-plan', tenantPlanId? }
// 业务分支（purpose / method 分发）已下沉到 services/payment-intents.ts：
// 路由层只负责参数解析与 HTTP 响应映射。
router.post('/', async (req: Request, res: Response, next) => {
  try {
    const body = req.body ?? {}
    const method = String(body.method ?? '')
    const subscriber = String(body.subscriber ?? '')
    // Business params may arrive top-level (host-native callers) OR inside the
    // generic `metadata` / `pricing` bags (PaymentsClient / generic module
    // callers) — resolve both so the unified endpoint accepts either shape.
    const metadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : {}
    const purpose = String(body.purpose ?? metadata.purpose ?? 'agent-subscription')
    const tenantPlanId = body.tenantPlanId !== undefined ? String(body.tenantPlanId)
      : metadata.tenantPlanId !== undefined ? String(metadata.tenantPlanId)
      : ''
    const agentId = Number(body.agentId ?? metadata.agentId ?? 0)
    const planId =
      body.planId !== undefined ? Number(body.planId)
      : body.pricing?.planId !== undefined ? Number(body.pricing.planId)
      : metadata.planId !== undefined ? Number(metadata.planId)
      : undefined
    const chain = resolveChain(body.chain)
    // 复杂项目/里程碑预留：可选 job 归属，可放在顶层或 metadata 里。
    const rawJobId = body.jobId ?? metadata.jobId
    const jobId = rawJobId !== undefined && rawJobId !== null && String(rawJobId).trim()
      ? String(rawJobId).trim()
      : undefined
    const rawMilestoneId = body.milestoneId ?? metadata.milestoneId
    const milestoneId = rawMilestoneId !== undefined && rawMilestoneId !== null && rawMilestoneId !== ''
      ? Number(rawMilestoneId)
      : undefined

    const result = await createPaymentIntent({
      method,
      subscriber,
      purpose,
      agentId,
      planId,
      tenantPlanId,
      period: body.period,
      currency: body.currency,
      chain,
      amountCents: body.amountCents !== undefined ? Number(body.amountCents) : undefined,
      valueWei: body.valueWei,
      amountWei: body.amountWei,
      salt: body.salt,
      txHash: body.txHash ?? metadata.txHash,
      payee: body.payee !== undefined ? String(body.payee) : undefined,
      asset: body.asset !== undefined ? String(body.asset) : undefined,
      jobId,
      milestoneId,
      metadata,
      successUrl: body.successUrl,
      cancelUrl: body.cancelUrl,
    })

    switch (result.kind) {
      case 'fiat':
        // `url` is the host-native shape (kept for backward compat); `sessionUrl`
        // aligns with the generic client's CreatePaymentResult type.
        res.json({ method: 'fiat', purpose: result.purpose, paymentId: result.paymentId, url: result.sessionUrl, sessionUrl: result.sessionUrl, sessionId: result.sessionId, redirect: true })
        return
      case 'chain':
        res.json({ method: 'chain', paymentId: result.paymentId })
        return
      case 'x402':
        res.json({
          method: 'x402',
          subscriptionId: result.subscriptionId,
          subscriber: result.subscriber,
          agentId: result.agentId,
          period: result.period,
          expiresAt: result.expiresAt,
          creditedWei: result.creditedWei,
        })
        return
      case 'mpp':
        res.json({ method: 'mpp', channelId: result.channelId, depositWei: result.depositWei, payee: result.payee })
        return
      case 'a2a':
        res.json({ method: 'a2a', paymentId: result.paymentId, amountWei: result.amountWei, payee: result.payee })
        return
      case 'tenant-plan':
        res.json({
          method: result.method,
          purpose: result.purpose,
          paymentId: result.paymentId,
          tenantId: result.tenantId,
          planId: result.planId,
          planSlug: result.planSlug,
          quotaDaily: result.quotaDaily,
        })
        return
    }
  } catch (err) {
    if (sendPaymentError(res, err)) return
    log.error(`payments create failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
