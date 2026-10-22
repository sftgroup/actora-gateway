// ---------------------------------------------------------------------------
// Actora Gateway — Billing Routes
// ---------------------------------------------------------------------------
// 预充值余额轨道已下线（GET /balance 移除）：按次付费由 session key 直付收款方，
// 资金始终留在用户智能账户。本路由只保留超额 token 包目录与已购记录。
// Auth is enforced by the api router mount (X-Api-Key via apiKeyAuth or Bearer
// JWT via authMiddleware).
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getActiveTokenPackBalance, listTokenPacks, TOKEN_PACK_SPECS, resolveTokenPackAmountWei } from '../services/token-packs'
import { log } from '../services/chain-data-reader'

const router = Router()

// GET /api/v1/billing/token-packs
// 超额 token 包（ACTORA_CHARGING_PLAN §7.1）：返回规格目录 + 租户已购列表 +
// 活跃包剩余总量（前端 Billing 页购买与余额展示）。
router.get('/token-packs', async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const [balance, packs] = await Promise.all([
      getActiveTokenPackBalance(req.tenant.id),
      listTokenPacks(req.tenant.id),
    ])
    // 规格带 priceWei（前端转账精确金额）
    const catalog = await Promise.all(
      TOKEN_PACK_SPECS.map(async (s) => ({
        ...s,
        priceWei: (await resolveTokenPackAmountWei(s.id))?.toString() ?? '0',
      }))
    )
    res.json({ catalog, balance, packs })
  } catch (err) {
    log.error(`billing/token-packs failed: ${(err as Error).message}`)
    res.status(500).json({ error: (err as Error).message })
  }
})

export default router
