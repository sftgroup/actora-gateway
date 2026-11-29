// ---------------------------------------------------------------------------
// Actora Gateway — a2a-pay rail (R17.6)
// ---------------------------------------------------------------------------
// @0xinfrax/payments@0.1.2 removed the a2a rail (create → settle), so Actora
// self-hosted it (R17.5). Since @0xinfrax/payments@0.1.3 restored the rail
// inside the generic engine, this service delegates to the module:
//   - a2a → PaymentsService.createPayment({ method: 'a2a' }) + a2aSettle()
// The public HTTP contract and the SDK client signatures are unchanged, so
// B-side callers see zero change.
//
// period 预付授权轨（/payments/period/*、payment_authorizations 扣款）已于
// 2026-11-10 随「订阅直付 + 按次直付」口径收敛下线。
// ---------------------------------------------------------------------------
import { PaymentError } from '@keelcodes/payments'
import type { ChainKey } from '@keelcodes/payments'
import { getPool } from '../lib/db'
import { paymentsService } from './payments'

export interface A2ACreateInput {
  payer: string
  amountWei: string
  payee?: string
  asset?: string
  chain?: ChainKey
  metadata?: Record<string, unknown>
}

export interface A2ACreateResult {
  paymentId: string
  amountWei: string
  payee: string
}

export interface A2ASettleInput {
  paymentId: string
  txHash: string
  chain?: ChainKey
}

export interface A2ASettleResult {
  verified: boolean
  paymentId: string
  payer: string
  creditedWei: string
}

export class A2AService {
  /** Phase 1: create an a2a intent → paymentId + amount + payee (module rail). */
  async createA2AIntent(input: A2ACreateInput): Promise<A2ACreateResult> {
    const payer = String(input.payer ?? '').toLowerCase()
    const payee = String(input.payee ?? paymentsService.x402?.payTo() ?? '').toLowerCase()
    const amountWei = String(input.amountWei ?? '')
    if (!payer || !amountWei) {
      throw new PaymentError('INVALID_INPUT', 'a2a: payer and amountWei are required', 400)
    }
    if (!payee) {
      throw new PaymentError('NOT_CONFIGURED', 'a2a rail is not configured (x402 payTo is empty and no payee was supplied)', 503)
    }
    const result = await paymentsService.createPayment({
      method: 'a2a',
      subscriber: payer,
      valueWei: amountWei,
      payee,
      asset: input.asset,
      chain: input.chain,
      metadata: input.metadata,
    })
    if (result.method !== 'a2a') throw new Error('Unexpected a2a payment result')
    // The module's recordIntent (PaymentIntentInput) carries no payee column,
    // but the Actora payment_intents audit table (migration 021) has one —
    // backfill it so the a2a receiving wallet is recorded like the self-hosted
    // rail did.
    await getPool().query(
      `UPDATE payment_intents SET payee = $2, updated_at = NOW() WHERE intent_id = $1 AND payee IS NULL`,
      [result.paymentId, payee]
    )
    return { paymentId: result.paymentId, amountWei: result.amountWei, payee: result.payee }
  }

  /**
   * Phase 2: verify the payer's on-chain payment tx (receipt only — the
   * prepaid balance ledger was retired 2026-10-23). Delegates to the module's
   * a2aSettle (idempotent per tx hash).
   */
  async a2aSettle(input: A2ASettleInput): Promise<A2ASettleResult> {
    const verified = await paymentsService.a2aSettle({
      paymentId: input.paymentId,
      txHash: input.txHash,
      chain: input.chain,
    })
    if (!verified) {
      return { verified: false, paymentId: input.paymentId, payer: '', creditedWei: '0' }
    }
    return {
      verified: true,
      paymentId: input.paymentId,
      payer: verified.payer,
      creditedWei: verified.creditedWei,
    }
  }
}

export const a2aService = new A2AService()
