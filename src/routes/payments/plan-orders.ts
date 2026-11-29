// ---------------------------------------------------------------------------
// Actora Gateway — Public plan orders (email + on-chain payment)
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { normalizeEmail, ensureWalletlessTenant } from '../../services/walletless-identity'
import { confirmPlanOrder, createPlanOrder, getPlanOrder } from '../../services/plan-orders'
import { log } from '../../services/chain-data-reader'
import { resolvePlatformChain, sendPlatformError, sendPaymentError } from './errors'
import { claimUrlForPaidOrder } from './helpers'

const router = Router()

// ── 公开套餐订单（无 API Key 的 MCP 用户：邮箱 + 链上付款）───────────────────
// 与 Stripe 的 /stripe/tenant-plan 对齐：下单时按邮箱创建/复用无钱包租户，
// 核销成功后发一次性领取码，返回 claimUrl 供用户换 API Key。

// POST /api/v1/payments/plan-orders — 创建套餐订单
// body: { email, planId, chain?, symbol? }
router.post('/plan-orders', async (req: Request, res: Response, next) => {
  try {
    const email = normalizeEmail(req.body?.email)
    if (!email) {
      res.status(400).json({ error: 'valid email is required' })
      return
    }
    const planId = String(req.body?.planId ?? '').trim()
    if (!planId) {
      res.status(400).json({ error: 'planId is required' })
      return
    }
    const { tenantId } = await ensureWalletlessTenant(email)
    const order = await createPlanOrder({
      tenantId,
      planId,
      chain: resolvePlatformChain(req.body?.chain),
      symbol: req.body?.symbol !== undefined ? String(req.body.symbol) : undefined,
      // 邮箱入口：分配订单专属地址 + 扫链自动到账（开关关闭时内部回落共享地址）。
      depositAddress: true,
    })
    res.status(201).json(order)
  } catch (err) {
    if (sendPlatformError(res, err)) return
    if (sendPaymentError(res, err)) return
    log.error(`plan order create failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/payments/plan-orders/:id — 订单状态（公开；intentId 即能力凭证）
router.get('/plan-orders/:id', async (req: Request, res: Response, next) => {
  try {
    const intentId = String(req.params.id)
    const order = await getPlanOrder(intentId)
    if (!order) {
      res.status(404).json({ error: 'plan order not found' })
      return
    }
    // 扫链自动核销后前端靠轮询拿结果：已付款时补发（幂等）领取链接。
    const claimUrl = order.status === 'paid'
      ? await claimUrlForPaidOrder(intentId, 'tenant-plan')
      : null
    res.json(claimUrl ? { ...order, claimUrl } : order)
  } catch (err) {
    log.error(`plan order read failed: ${(err as Error).message}`)
    next(err)
  }
})

// POST /api/v1/payments/plan-orders/:id/confirm — txHash 核销 + 一次性领取码
// body: { txHash, chain? }
router.post('/plan-orders/:id/confirm', async (req: Request, res: Response, next) => {
  try {
    const txHash = String(req.body?.txHash ?? '').trim()
    if (!txHash) {
      res.status(400).json({ error: 'txHash is required' })
      return
    }
    const chain = req.body?.chain !== undefined && req.body?.chain !== ''
      ? resolvePlatformChain(req.body.chain)
      : undefined
    const result = await confirmPlanOrder({ intentId: String(req.params.id), txHash, chain })

    // 仅首次核销时发码，避免重复提交产生多把可用 Key。
    const claimUrl = result.newlyPaid
      ? await claimUrlForPaidOrder(String(req.params.id), 'tenant-plan', result.tenantId)
      : null

    res.json({ ...result, claimUrl })
  } catch (err) {
    if (sendPlatformError(res, err)) return
    if (sendPaymentError(res, err)) return
    log.error(`plan order confirm failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
