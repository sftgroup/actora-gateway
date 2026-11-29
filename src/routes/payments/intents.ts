// ---------------------------------------------------------------------------
// Actora Gateway — Authenticated platform order intents (pack | plan)
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { apiKeyAuth, authMiddleware } from '../../middleware/auth'
import {
  confirmPackOrder,
  createPackOrder,
  type ConfirmPackOrderResult,
} from '../../services/pack-orders'
import { confirmPlanOrder, createPlanOrder } from '../../services/plan-orders'
import { getPlatformOrderView } from '../../services/platform-orders'
import { log } from '../../services/chain-data-reader'
import { resolvePlatformChain, sendPlatformError, sendPaymentError } from './errors'
import { purposeOfIntent } from './helpers'

const router = Router()

// POST /api/v1/payments/intents — 创建平台订单（登录态）
// body: { purpose: 'pack' | 'plan', sku?, planId?, chain?, symbol? }
router.post('/intents', apiKeyAuth, authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const purpose = String(req.body?.purpose ?? 'pack')
    const chain = resolvePlatformChain(req.body?.chain)
    const symbol = req.body?.symbol !== undefined ? String(req.body.symbol) : undefined

    if (purpose === 'pack') {
      const sku = String(req.body?.sku ?? '').trim()
      if (!sku) {
        res.status(400).json({ error: 'sku is required' })
        return
      }
      const order = await createPackOrder({ tenantId: req.tenant!.id, sku, chain, symbol })
      res.status(201).json(order)
      return
    }

    if (purpose === 'plan') {
      const planId = String(req.body?.planId ?? '').trim()
      if (!planId) {
        res.status(400).json({ error: 'planId is required' })
        return
      }
      const order = await createPlanOrder({ tenantId: req.tenant!.id, planId, chain, symbol })
      res.status(201).json(order)
      return
    }

    res.status(400).json({ error: `unsupported purpose "${purpose}" (use pack | plan)` })
  } catch (err) {
    if (sendPlatformError(res, err)) return
    if (sendPaymentError(res, err)) return
    log.error(`platform order create failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/payments/intents/:id — 订单状态（pack | plan 通用）
router.get('/intents/:id', apiKeyAuth, authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const order = await getPlatformOrderView(String(req.params.id), req.tenant!.id)
    if (!order) {
      res.status(404).json({ error: 'platform order not found' })
      return
    }
    res.json(order)
  } catch (err) {
    log.error(`platform order read failed: ${(err as Error).message}`)
    next(err)
  }
})

// POST /api/v1/payments/intents/:id/confirm — txHash 核销并授予额度 / 绑定套餐
// body: { txHash, chain? }
router.post('/intents/:id/confirm', apiKeyAuth, authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const txHash = String(req.body?.txHash ?? '').trim()
    if (!txHash) {
      res.status(400).json({ error: 'txHash is required' })
      return
    }
    const chain = req.body?.chain !== undefined && req.body?.chain !== ''
      ? resolvePlatformChain(req.body.chain)
      : undefined
    const intentId = String(req.params.id)
    const result: ConfirmPackOrderResult | Awaited<ReturnType<typeof confirmPlanOrder>> =
      purposeOfIntent(intentId) === 'plan'
        ? await confirmPlanOrder({ intentId, txHash, chain, tenantId: req.tenant!.id })
        : await confirmPackOrder({ tenantId: req.tenant!.id, intentId, txHash, chain })
    res.json(result)
  } catch (err) {
    if (sendPlatformError(res, err)) return
    if (sendPaymentError(res, err)) return
    log.error(`platform order confirm failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
