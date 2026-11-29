// ---------------------------------------------------------------------------
// Actora Gateway — x402 v2 challenge quote
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { decodeHeader } from '@keelcodes/payments'
import type { X402PaymentRequired } from '@keelcodes/payments'
import { log } from '../../services/chain-data-reader'

const router = Router()

// GET /api/v1/payments/quote?url=… — fetch the x402 v2 challenge for a
// protected resource (SSRF-guarded: same origin or loopback only).
router.get('/quote', async (req: Request, res: Response, next) => {
  try {
    const target = String(req.query.url ?? '')
    if (!target) {
      res.status(400).json({ error: 'url is required' })
      return
    }
    let parsed: URL
    try {
      parsed = new URL(target)
    } catch {
      res.status(400).json({ error: 'url must be an absolute URL' })
      return
    }
    const host = req.get('host')
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)
    if (!loopback && parsed.host !== host) {
      res.status(400).json({ error: 'url must target this gateway (same origin)' })
      return
    }
    const resp = await fetch(target)
    if (resp.status === 402 && resp.headers.get('payment-required')) {
      const challenge = decodeHeader<X402PaymentRequired>(resp.headers.get('payment-required')!)
      res.json({ free: false, challenge })
      return
    }
    res.json({ free: true, status: resp.status })
  } catch (err) {
    log.error(`payments quote failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
