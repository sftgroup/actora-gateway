// ---------------------------------------------------------------------------
// Actora Gateway — G4 内部契约：拆分后由 G2 远程消费的 5 个端口（/internal/v1）
// ---------------------------------------------------------------------------
// P6-1c（2026-11-29）：G2↔G4 拆分后，G2 进程不再同进程调用以下 G4 端口，
// 改走本组端点（HTTP 化 1:1，行为不变；缓存 / 幂等语义留在实现侧）。
//
//   POST /internal/v1/tenant-payee/sync-listing-amount  { ownerWallet }
//       → tenantPayeePort.syncListingAmount
//   POST /internal/v1/subscription-quote/accepts         { chain, cents }
//       → subscriptionQuotePort.accepts
//   POST /internal/v1/entitlements                        { fn, args }（hasActive | consume）
//       → entitlementPort.hasActive / entitlementPort.consume
//   POST /internal/v1/free-quota/grant                    { subject, agentId, chain }
//       → freeQuotaPort.tryAutoGrant
//   POST /internal/v1/payment-access/resolve              { subscriber, agentId, chain }
//       → paymentAccessPort.resolveAccess
//   POST /internal/v1/pay/entitlement-consume             { subject, agentId, chain?, refId }
//       → entitlementPort.consume（P6-2 G-7：整条幂等，键 = refId/runId）
//
// 成功统一回 G1 信封 `{ ok, data, error: null }`；失败用 internal-guard 错误体。
// 鉴权逐路由挂 internalGuard（本 router 挂在 /internal/v1 整前缀上，不能用
// router.use 抢在其它单元 router 之前 401）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { internalError, internalGuard } from './internal-guard'
import { tenantPayeePort } from '../services/x402-payee'
import { subscriptionQuotePort } from '../services/x402-subscription'
import { entitlementPort } from '../services/entitlements'
import { freeQuotaPort } from '../services/free-quota'
import { paymentAccessPort } from '../services/payments'

const router = Router()

class InvalidArgument extends Error {}

function sendOk(res: Response, data: unknown): void {
  res.setHeader('Cache-Control', 'no-store')
  res.status(200).json({ ok: true, data, error: null })
}

function handleFailure(res: Response, err: unknown): void {
  if (err instanceof InvalidArgument) {
    internalError(res, 400, 'INVALID_REQUEST', err.message, false)
    return
  }
  const message = err instanceof Error ? err.message : String(err)
  internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', message, true)
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidArgument('body must be an object')
  }
  return body as Record<string, unknown>
}

function reqStr(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || !value) throw new InvalidArgument(`${key} must be a non-empty string`)
  return value
}

function reqInt(body: Record<string, unknown>, key: string): number {
  const value = body[key]
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new InvalidArgument(`${key} must be an integer`)
  }
  return value
}

function optStr(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new InvalidArgument(`${key} must be a string`)
  return value
}

// ── POST /internal/v1/tenant-payee/sync-listing-amount ────────────────────

async function handleTenantPayeeSync(req: Request, res: Response): Promise<void> {
  try {
    const ownerWallet = reqStr(bodyOf(req), 'ownerWallet')
    await tenantPayeePort.syncListingAmount(ownerWallet)
    sendOk(res, null)
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── POST /internal/v1/subscription-quote/accepts ──────────────────────────

async function handleSubscriptionQuoteAccepts(req: Request, res: Response): Promise<void> {
  try {
    const body = bodyOf(req)
    const chain = reqStr(body, 'chain')
    const cents = body.cents
    if (cents !== null && (typeof cents !== 'number' || !Number.isInteger(cents))) {
      throw new InvalidArgument('cents must be an integer or null')
    }
    const accepts = await subscriptionQuotePort.accepts(chain, cents as number | null)
    sendOk(res, accepts)
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── POST /internal/v1/entitlements（{ fn, args } 分发）────────────────────

async function handleEntitlements(req: Request, res: Response): Promise<void> {
  try {
    const body = bodyOf(req)
    const fn = body.fn
    if (typeof fn !== 'string' || !fn) throw new InvalidArgument('fn is required')
    const args = body.args
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
      throw new InvalidArgument('args must be an object')
    }
    const a = (args ?? {}) as Record<string, unknown>

    switch (fn) {
      case 'hasActive': {
        const subject = reqStr(a, 'subject')
        const agentId = reqInt(a, 'agentId')
        const chain = optStr(a, 'chain')
        sendOk(res, await entitlementPort.hasActive(subject, agentId, chain))
        return
      }
      case 'consume': {
        const subject = reqStr(a, 'subject')
        const agentId = reqInt(a, 'agentId')
        const chain = optStr(a, 'chain')
        const refId = optStr(a, 'refId')
        sendOk(res, await entitlementPort.consume(subject, agentId, chain, refId))
        return
      }
      default:
        internalError(res, 400, 'INVALID_REQUEST', `unsupported fn: ${fn}`, false)
    }
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── POST /internal/v1/free-quota/grant ────────────────────────────────────

async function handleFreeQuotaGrant(req: Request, res: Response): Promise<void> {
  try {
    const body = bodyOf(req)
    const subject = reqStr(body, 'subject')
    const agentId = reqInt(body, 'agentId')
    const chain = reqStr(body, 'chain')
    sendOk(res, await freeQuotaPort.tryAutoGrant(subject, agentId, chain))
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── POST /internal/v1/payment-access/resolve ──────────────────────────────

async function handlePaymentAccessResolve(req: Request, res: Response): Promise<void> {
  try {
    const body = bodyOf(req)
    const subscriber = reqStr(body, 'subscriber')
    const agentId = reqInt(body, 'agentId')
    const chain = reqStr(body, 'chain')
    sendOk(res, await paymentAccessPort.resolveAccess(subscriber, agentId, chain))
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── POST /internal/v1/pay/entitlement-consume ─────────────────────────────

// P6-2 G-7：整条幂等（键 = refId，即 runId）。台账与 used+1 同事务；DB 错误 503。
async function handleEntitlementConsume(req: Request, res: Response): Promise<void> {
  try {
    const body = bodyOf(req)
    const subject = reqStr(body, 'subject')
    const agentId = reqInt(body, 'agentId')
    const chain = optStr(body, 'chain')
    const refId = reqStr(body, 'refId')
    const consumed = await entitlementPort.consume(subject, agentId, chain, refId)
    sendOk(res, { consumed })
  } catch (err) {
    handleFailure(res, err)
  }
}

router.post('/tenant-payee/sync-listing-amount', internalGuard, handleTenantPayeeSync)
router.post('/subscription-quote/accepts', internalGuard, handleSubscriptionQuoteAccepts)
router.post('/entitlements', internalGuard, handleEntitlements)
router.post('/free-quota/grant', internalGuard, handleFreeQuotaGrant)
router.post('/payment-access/resolve', internalGuard, handlePaymentAccessResolve)
router.post('/pay/entitlement-consume', internalGuard, handleEntitlementConsume)

export default router
