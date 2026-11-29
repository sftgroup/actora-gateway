// ---------------------------------------------------------------------------
// Actora Gateway — Rails discovery / pricing
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { paymentsService } from '../../services/payments'
import { stripeConfigured } from '../../services/stripe'
import { x402Available } from '../../services/x402'
import { CHAINS, x402ChainKey } from '../../services/chain-config'

const router = Router()

// GET /api/v1/payments/info — rails discovery / pricing
router.get('/info', (_req: Request, res: Response) => {
  // 发现端点不因单条配置写错而 500：配置级归一化（非法值告警 + 回退生产链）。
  const chain = x402ChainKey()
  const x402 = paymentsService.x402
  // payments 0.2.2（P3 形状变更）：单币 `stablecoinAsset()` → 多币 `stablecoinEntries()`。
  // 响应保留原 `asset`/`chain` 字段（取首币，向后兼容），并新增 `entries` 供多币消费方。
  const stablecoinEntries = x402?.stablecoinAvailable() ? x402.stablecoinEntries() : []
  res.json({
    rails: {
      // fiat 仅代表平台自营套餐（tenant-plan）的卡支付可用性；Agent 订阅的法币
      // 走发布者自备收款链接（payment_link_url），不经过本端点。
      fiat: { enabled: stripeConfigured() },
      chain: { enabled: true },
      x402: { enabled: x402Available() },
      stablecoin: x402?.stablecoinAvailable() ?? false,
      mpp: false,
    },
    x402: x402
      ? {
          enabled: x402.available(),
          priceWei: x402.priceWei().toString(),
          payTo: x402.payTo(),
          network: x402.network(),
          chain,
        }
      : { enabled: false },
    stablecoin: stablecoinEntries.length
      ? {
          enabled: true,
          asset: stablecoinEntries[0].asset,
          chain: stablecoinEntries[0].chain,
          entries: stablecoinEntries,
        }
      : { enabled: false },
    chains: { chain, chainId: CHAINS[chain].chainId },
  })
})

export default router
