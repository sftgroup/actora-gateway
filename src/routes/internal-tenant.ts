// ---------------------------------------------------------------------------
// Actora U1 — /internal/v1/tenant 内部契约（G4 支付与计费）
// ---------------------------------------------------------------------------
// P4-1：tenant 侧 4 组 G4 读/写随 U1 迁移后，U0 壳层不再直接 import G4 服务，
// 改为经本组内部端点跨单元取权威结果（契约登记见 shared/contracts/
// internal-endpoints.ts 与 docs/INTERNAL_API.md §6）：
//
//   GET    /x402-settlement-quota   本月 x402 代播结算额度与最近结算
//   GET    /credits                 包额度余额（结算次数 / token）
//   GET    /x402-payee              当前收款地址与登记状态
//   POST   /x402-payee/challenge    取 EIP-712 所有权挑战
//   POST   /x402-payee              登记收款地址（默认免签名）
//   DELETE /x402-payee              撤回收款地址
//
// 鉴权由挂载处的 internalGuard 负责（X-Internal-Token + X-Request-Id）；
// 本 router 不内置门禁，便于单测直接注入 req.tenant。
//
// 入参 tenantId 取值顺序：req.tenant?.id → ?tenantId → body.tenantId。
// 返回体与状态码与迁移前 /api/v1/tenant/* 逐字一致，U0 侧原样透传。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { getTenantSettlementQuota } from '../services/x402-settlement-quota'
import { getCreditBalance } from '../services/tenant-credits'
import {
  clearTenantPayee,
  getTenantListingAmountWei,
  getTenantPayee,
  saveTenantPayee,
} from '../services/x402-payee'
import {
  KEEL_LISTING_ASSET,
  KEEL_LISTING_NETWORK,
  KeelListingError,
  createListingChallenge,
  defaultListingMeta,
  deleteListing,
  findMyListing,
  registerListing,
  registerListingUnsigned,
  updateListing,
  type ListingTypedData,
} from '../services/keel-listings'
import { isEvmAddress } from '../lib/address'
import { config } from '../config'

const router = Router()

/** 跨单元调用方以 tenantId 传入主体；同进程测试可直接注入 req.tenant。 */
function tenantIdOf(req: Request): string {
  const fromTenant = req.tenant?.id
  if (fromTenant) return fromTenant
  const fromQuery = typeof req.query.tenantId === 'string' ? req.query.tenantId : ''
  if (fromQuery) return fromQuery
  const body = (req.body ?? {}) as Record<string, unknown>
  return typeof body.tenantId === 'string' ? body.tenantId : ''
}

/** Keel 业务错误 → HTTP 状态（status∈[400,600) 原样透出，含 4xx/5xx；越界→502；非 KeelListingError→500）。 */
function sendKeelError(res: Response, err: unknown) {
  if (err instanceof KeelListingError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 502
    return res.status(status).json({ error: err.code, message: err.message })
  }
  return res.status(500).json({ error: 'INTERNAL', message: (err as Error).message })
}

function payeePayload(payee: Awaited<ReturnType<typeof getTenantPayee>>) {
  // 免签名登记同样可以收款：只看 Keel listing 是否 approved。
  const ready = payee.listingStatus === 'approved'
  return {
    payee,
    ready,
    network: KEEL_LISTING_NETWORK,
    asset: KEEL_LISTING_ASSET,
    // 未配置收款地址时 x402 不可用（不会回落到平台地址）；仅作参考展示。
    platform: {
      basePayTo: config.keelX402PayTo,
      solanaPayTo: config.keelX402SolanaPayTo || null,
    },
  }
}

/**
 * Keel 的目录产品键叫 `service`（不是 serviceName，传错会被静默忽略）。
 * 优先用本次请求指定值，其次沿用该租户已登记的值，最后回落到平台默认。
 */
async function resolveListingService(tenantId: string, body: Record<string, unknown>): Promise<string> {
  const fromBody = String(body.serviceName ?? '').trim()
  if (fromBody) return fromBody
  const payee = await getTenantPayee(tenantId)
  return payee.serviceName || config.keelX402ServiceName
}

/**
 * 重复登记兜底：Keel 对已存在的 `(payTo, service)` 返回 409 ALREADY_LISTED，
 * 且没有 DELETE。此时在平台名下找回同一 payTo 的 approved 条目直接接管，
 * 避免开发者「撤回 → 重新登记」被永久卡住。
 */
async function adoptExistingListing(
  tenantId: string,
  payTo: string,
  serviceName: string,
  verified: boolean,
): Promise<Record<string, unknown> | null> {
  const existing = await findMyListing(payTo, serviceName)
  if (!existing) return null

  await saveTenantPayee(tenantId, {
    payTo,
    listingId: existing.id,
    listingStatus: existing.status,
    serviceName: existing.service || serviceName,
    verified,
  })
  // 目录价可能停在历史值：接管后按当前最低价补一次 PATCH（失败不影响接管）。
  const amount = await getTenantListingAmountWei(tenantId)
  void updateListing(existing.id, { amount }).catch((err) => {
    console.warn('[x402] 接管 listing 后同步目录价失败:', (err as Error).message)
  })

  const payee = await getTenantPayee(tenantId)
  return { listing: existing, adopted: true, ...payeePayload(payee) }
}

// GET /internal/v1/tenant/x402-settlement-quota — 本月 x402 代播结算额度与最近结算
router.get('/x402-settlement-quota', async (req: Request, res: Response) => {
  const tenantId = tenantIdOf(req)
  if (!tenantId) {
    return res.status(400).json({ error: 'MISSING_TENANT_ID', message: 'tenantId is required' })
  }
  try {
    const [quota, events] = await Promise.all([
      getTenantSettlementQuota(tenantId),
      getPool().query(
        `SELECT agent_id, chain, tx_hash, payer, pay_to, amount_wei, kind, created_at
           FROM x402_settlement_events
          WHERE tenant_id = $1
          ORDER BY created_at DESC
          LIMIT 20`,
        [tenantId],
      ),
    ])
    res.json({
      metered: Boolean(quota),
      period_start: quota?.periodStart ?? null,
      included: quota?.included ?? 0,
      used: quota?.used ?? 0,
      reserved: quota?.reserved ?? 0,
      // remaining 已含包额度；credits 单列包额度余量，便于面板分开展示。
      credits: quota?.credits ?? 0,
      remaining: quota?.remaining ?? 0,
      usage_percent:
        quota && quota.included > 0
          ? Math.min(100, Math.round((quota.used / quota.included) * 100))
          : 0,
      source: quota?.source ?? 'none',
      recent: events.rows,
    })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

// GET /internal/v1/tenant/credits — 包额度余额（结算次数 / token 分开）
router.get('/credits', async (req: Request, res: Response) => {
  const tenantId = tenantIdOf(req)
  if (!tenantId) {
    return res.status(400).json({ error: 'MISSING_TENANT_ID', message: 'tenantId is required' })
  }
  try {
    const [settle, tokens] = await Promise.all([
      getCreditBalance(tenantId, 'x402_settle'),
      getCreditBalance(tenantId, 'tokens'),
    ])
    res.json({
      x402_settle: settle.toString(),
      tokens: tokens.toString(),
    })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

// GET /internal/v1/tenant/x402-payee — 当前收款地址与登记状态
router.get('/x402-payee', async (req: Request, res: Response) => {
  const tenantId = tenantIdOf(req)
  if (!tenantId) {
    return res.status(400).json({ error: 'MISSING_TENANT_ID', message: 'tenantId is required' })
  }
  try {
    const payee = await getTenantPayee(tenantId)
    // priceWei：该租户名下 Base 按次 Agent 的最低目录价（USDC 6 位，'0' = 未标价）。
    res.json({
      ...payeePayload(payee),
      priceWei: await getTenantListingAmountWei(tenantId),
    })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

// POST /internal/v1/tenant/x402-payee/challenge — 取 EIP-712 所有权挑战（10 分钟有效）
router.post('/x402-payee/challenge', async (req: Request, res: Response) => {
  const tenantId = tenantIdOf(req)
  if (!tenantId) {
    return res.status(400).json({ error: 'MISSING_TENANT_ID', message: 'tenantId is required' })
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  const payTo = String(body.payTo ?? '').trim().toLowerCase()
  if (!isEvmAddress(payTo)) {
    return res.status(400).json({ error: 'INVALID_PAYEE_ADDRESS', message: 'payTo must be a valid EVM address' })
  }
  try {
    // 目录元数据必须随挑战提交（Keel 以 challenge 请求体作为登记输入），
    // amount 与 agent_listings 最低价同源；后续调价走 PATCH 同步。
    const service = await resolveListingService(tenantId, body)
    const amount = await getTenantListingAmountWei(tenantId)
    const challenge = await createListingChallenge(payTo, defaultListingMeta(service, amount))
    res.json({
      payTo,
      network: KEEL_LISTING_NETWORK,
      asset: KEEL_LISTING_ASSET,
      amount,
      service,
      nonce: challenge.nonce,
      expiresAt: challenge.expiresAt,
      typedData: challenge.typedData,
    })
  } catch (err) {
    sendKeelError(res, err)
  }
})

// POST /internal/v1/tenant/x402-payee — 登记收款地址
//   默认免签名：body `{payTo, serviceName?}` → 直接调 Keel 登记。
//   可选带签名（锁定槽位 / 接管他人占用）：`{payTo, signature, typedData}`。
router.post('/x402-payee', async (req: Request, res: Response) => {
  const tenantId = tenantIdOf(req)
  if (!tenantId) {
    return res.status(400).json({ error: 'MISSING_TENANT_ID', message: 'tenantId is required' })
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  const payTo = String(body.payTo ?? '').trim().toLowerCase()
  const signature = String(body.signature ?? '').trim()
  const typedData = body.typedData as ListingTypedData | undefined
  const signed = Boolean(signature)

  if (!isEvmAddress(payTo)) {
    return res.status(400).json({ error: 'INVALID_PAYEE_ADDRESS', message: 'payTo must be a valid EVM address' })
  }
  if (signed && (!typedData || typeof typedData !== 'object' || typeof typedData.message !== 'object')) {
    return res.status(400).json({ error: 'INVALID_CHALLENGE', message: 'typedData from the challenge endpoint is required' })
  }

  try {
    const serviceName = await resolveListingService(tenantId, body)
    const listing = signed
      ? await registerListing({ payTo, signature, typedData: typedData! })
      : await registerListingUnsigned({
          payTo,
          meta: defaultListingMeta(serviceName, await getTenantListingAmountWei(tenantId)),
        })
    await saveTenantPayee(tenantId, {
      payTo,
      listingId: listing.id,
      listingStatus: listing.status,
      serviceName,
      verified: signed,
    })
    const payee = await getTenantPayee(tenantId)
    res.json({ listing, ...payeePayload(payee) })
  } catch (err) {
    // 已登记过（Keel 无 DELETE）：找回已有条目直接接管，而不是把 409 抛给开发者。
    if (err instanceof KeelListingError && (err.code === 'ALREADY_LISTED' || err.status === 409)) {
      const serviceName = await resolveListingService(tenantId, body)
      const adopted = await adoptExistingListing(tenantId, payTo, serviceName, signed).catch(() => null)
      if (adopted) return res.json(adopted)
    }
    sendKeelError(res, err)
  }
})

// DELETE /internal/v1/tenant/x402-payee — 撤回收款地址（该 agent 的 x402 停用）
router.delete('/x402-payee', async (req: Request, res: Response) => {
  const tenantId = tenantIdOf(req)
  if (!tenantId) {
    return res.status(400).json({ error: 'MISSING_TENANT_ID', message: 'tenantId is required' })
  }
  try {
    const before = await getTenantPayee(tenantId)
    await clearTenantPayee(tenantId)
    // 撤回收款地址 = 彻底下架：DELETE 会释放产品槽；若这是该 payTo 的最后一条，
    // 该地址同时退出结算白名单（未配置收款地址时 gate 直接 409，不再向它下发挑战）。
    if (before.listingId) {
      void deleteListing(before.listingId).catch(async (err) => {
        console.warn('[x402] 撤回后下架 Keel 条目失败:', (err as Error).message)
        // 删除失败时退化为隐藏，避免条目继续暴露在目录里。
        await updateListing(before.listingId!, { amount: '0' }).catch(() => {})
      })
    }
    const payee = await getTenantPayee(tenantId)
    res.json(payeePayload(payee))
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

export default router
