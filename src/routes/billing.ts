// ---------------------------------------------------------------------------
// Actora Gateway — Billing Routes
// ---------------------------------------------------------------------------
// Balance query API for B-end (partner) callers and their end users:
//   GET /api/v1/billing/balance
// Read-only, idempotent, no side effects. Auth is enforced by the api router
// mount (X-Api-Key via apiKeyAuth or Bearer JWT via authMiddleware).
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { config } from '../config'
import { paymentsService } from '../services/payments'
import { x402Available } from '../services/x402'
import { resolveAccessSubject } from '../services/agent-access'
import { isUserSessionPayerEnabled, resolveUserX402PaySession } from '../services/user-session-payer'
import { getActiveTokenPackBalance, listTokenPacks, TOKEN_PACK_SPECS, resolveTokenPackAmountWei } from '../services/token-packs'
import { log } from '../services/chain-data-reader'
import { TOKEN_DECIMALS, WEI_PER_TOKEN } from '../lib/money'

const router = Router()

/** wei string → 内部测试币 decimal string (high precision, never float). '0' → "0". */
function formatWeiToToken(wei: string): string {
  const n = BigInt(wei || '0')
  if (n === 0n) return '0'
  const whole = n / WEI_PER_TOKEN
  const frac = (n % WEI_PER_TOKEN).toString().padStart(TOKEN_DECIMALS, '0')
  return `${whole}.${frac}`
}

// GET /api/v1/billing/balance
// Returns the x402 ledger balance for the tenant (default) or a proxied
// end-user wallet (`X-End-User-Id: 0x…`, same subject resolution as R19.7
// access checks). Zero / never-funded → balance "0" (normal response).
router.get('/balance', async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const endUserId = String(req.headers['x-end-user-id'] ?? '') || undefined
    const subject = resolveAccessSubject(req.tenant.walletAddress, req.tenant.kind, endUserId)

    const balanceWei = (await paymentsService.balanceOf(subject)).toString()
    const { rows } = await getPool().query(
      'SELECT updated_at FROM x402_balances WHERE address = $1',
      [subject.toLowerCase()]
    )
    const updatedAt = rows[0]?.updated_at ?? null

    const body: Record<string, unknown> = {
      balance: formatWeiToToken(balanceWei), // 内部测试币 decimal string (high precision)
      balanceWei,                            // raw wei string for exact comparison
      currency: 'OXA',
      updatedAt,
      subject,
    }
    // Optional enhancement: top-up address + per-request price so callers can
    // build a funding prompt directly when the balance is short.
    if (x402Available()) {
      body.payTo = config.x402PayTo
      body.priceWei = (paymentsService.x402?.priceWei() ?? 0n).toString()
    }
    // AItrader REQ-3：Session Key 授权状态（端用户自动扣费路径）。未启用（未配置引擎/
    // 配置了 escrow）时返回 enabled=false；启用后返回该 subject 当前 active 的 x402-pay
    // 会话（限额/已花/有效期），供前端渲染「已授权/未授权」与引导重新授权。
    if (isUserSessionPayerEnabled()) {
      const session = await resolveUserX402PaySession(subject)
      body.sessionKey = {
        enabled: true,
        authorized: Boolean(session),
        ...(session
          ? {
              sessionAddress: session.sessionAddress,
              maxPerTx: session.maxPerTx,
              maxTotal: session.maxTotal,
              totalSpent: session.totalSpent,
              validUntil: session.validUntil,
            }
          : {}),
      }
    } else {
      body.sessionKey = { enabled: false, authorized: false }
    }
    res.json(body)
  } catch (err) {
    log.error(`billing/balance failed: ${(err as Error).message}`)
    res.status(500).json({ error: (err as Error).message })
  }
})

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
