// ---------------------------------------------------------------------------
// Actora Gateway — a2a-pay (paymentId two-phase, P4)
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { a2aService } from '../../services/payments-a2a'
import { log } from '../../services/chain-data-reader'
import { resolveChain, sendPaymentError } from './errors'

const router = Router()

// POST /api/v1/payments/a2a — phase 1: create a payment intent
// (self-hosted rail, R17.5 — see services/payments-a2a.ts)
router.post('/a2a', async (req: Request, res: Response, next) => {
  try {
    const { payer, amountWei, payee, asset, chain, metadata } = req.body ?? {}
    if (!payer || !amountWei) {
      res.status(400).json({ error: 'payer and amountWei are required' })
      return
    }
    const result = await a2aService.createA2AIntent({
      payer: String(payer),
      amountWei: String(amountWei),
      payee: payee ? String(payee) : undefined,
      asset: asset ? String(asset) : undefined,
      chain: chain ? resolveChain(chain) : resolveChain(),
      metadata,
    })
    res.json({ method: 'a2a', paymentId: result.paymentId, amountWei: result.amountWei, payee: result.payee })
  } catch (err) {
    if (sendPaymentError(res, err)) return
    log.error(`a2a create failed: ${(err as Error).message}`)
    next(err)
  }
})

// POST /api/v1/payments/a2a/settle — phase 2: verify the payer's on-chain payment
// (self-hosted rail, R17.5 — reuses the module's x402 verify path internally)
router.post('/a2a/settle', async (req: Request, res: Response, next) => {
  try {
    const { paymentId, txHash, chain } = req.body ?? {}
    if (!paymentId || !txHash) {
      res.status(400).json({ error: 'paymentId and txHash are required' })
      return
    }
    const result = await a2aService.a2aSettle({
      paymentId: String(paymentId),
      txHash: String(txHash),
      chain: chain ? resolveChain(chain) : resolveChain(),
    })
    if (!result.verified) {
      res.status(422).json({ error: 'Transaction is not a valid payment to the platform wallet' })
      return
    }
    res.json({ verified: true, paymentId: String(paymentId), payer: result.payer, creditedWei: result.creditedWei })
  } catch (err) {
    if (sendPaymentError(res, err)) return
    log.error(`a2a settle failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
