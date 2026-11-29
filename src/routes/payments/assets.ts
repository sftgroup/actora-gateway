// ---------------------------------------------------------------------------
// Actora Gateway — Settlement asset discovery route
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { isSettlementChain } from '../../lib/stablecoins'
import { listSettlementAssets } from '../../services/settlement-assets'

const router = Router()

// GET /api/v1/payments/assets?chain= — 该链可用的结算资产（符号 / 地址 / 精度 / 角色）
router.get('/assets', async (req: Request, res: Response, next) => {
  try {
    const raw = String(req.query.chain ?? '').trim()
    if (!isSettlementChain(raw)) {
      res.status(400).json({ error: 'chain must be bsc | ethereum | base' })
      return
    }
    const assets = await listSettlementAssets(raw)
    res.json({
      chain: raw,
      assets: assets.map((asset) => ({
        symbol: asset.symbol,
        address: asset.address,
        decimals: asset.decimals,
        minUnits: asset.minUnits.toString(),
        roles: asset.roles,
      })),
    })
  } catch (err) {
    next(err)
  }
})

export default router
