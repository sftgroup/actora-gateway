// ---------------------------------------------------------------------------
// Actora Gateway — 额度包目录（公开只读）
// ---------------------------------------------------------------------------
// GET /api/v1/packs?kind=x402_settle|tokens
// 价格来自 `pack_skus`（成本 × 3），买包走 POST /api/v1/payments/intents。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { listPackSkus, type PackKind } from '../services/pack-skus'

const router = Router()

router.get('/', async (req: Request, res: Response, next) => {
  try {
    const raw = String(req.query.kind ?? '').trim()
    if (raw && raw !== 'tokens' && raw !== 'x402_settle') {
      res.status(400).json({ error: 'kind must be tokens | x402_settle' })
      return
    }
    const skus = await listPackSkus(raw ? (raw as PackKind) : undefined)
    res.json({
      packs: skus.map((sku) => ({
        sku: sku.sku,
        kind: sku.kind,
        units: sku.units.toString(),
        priceUsdCents: sku.priceUsdCents,
        priceUsd: (sku.priceUsdCents / 100).toFixed(2),
        features: sku.features,
      })),
    })
  } catch (err) {
    next(err)
  }
})

export default router
