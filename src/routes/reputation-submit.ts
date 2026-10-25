// ---------------------------------------------------------------------------
// Actora Gateway — P4.2 信誉结算提交路由
// ---------------------------------------------------------------------------
// POST /api/v1/reputation/submit-settlement
//   body: { chain, agentId, reference, payer, payerSignature, deadline,
//           amountWei?, metadata? }
//
// POST /api/v1/reputation/submit-subscription-settlement   （P4.4，免签名）
//   body: { chain, agentId, subscriber }
//   证据 = SubscriptionManager 链上订阅状态，任何人可提交（第三方可独立复核）。
//
// GET /api/v1/reputation/settlement-domain/:chain
//   EIP-712 域与结构体类型，供付款方/SDK 离线构造签名对象。
//
// 响应：200（幂等命中）/ 201（首次提交成功）；错误统一 { error, code, detail? }。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import {
  ReputationSubmitError,
  SETTLEMENT_PROOF_DOMAIN_NAME,
  SETTLEMENT_PROOF_DOMAIN_VERSION,
  SETTLEMENT_PROOF_TYPES,
  submitSettlement,
} from '../services/reputation-submit'
import { CHAINS, normalizeChain } from '../services/chain-config'
import { oracleAddressFor } from '../services/reputation-chain'
import { recordSubscriptionSettlement } from '../services/reputation-subscription'

const router = Router()

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

router.post('/submit-settlement', async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await submitSettlement(req.body)
    res.status(result.idempotent ? 200 : 201).json(result)
  } catch (err) {
    if (err instanceof ReputationSubmitError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.detail ? { detail: err.detail } : {}),
      })
      return
    }
    console.error('[reputation-submit] unexpected error:', (err as Error).message)
    res.status(500).json({ error: 'Failed to submit settlement', code: 'INTERNAL_ERROR' })
  }
})

router.post('/submit-subscription-settlement', async (req: Request, res: Response): Promise<void> => {
  const body = (req.body ?? {}) as Record<string, unknown>

  const chainRaw = String(body.chain ?? '').trim()
  const chain = chainRaw ? normalizeChain(chainRaw) : null
  if (!chain) {
    res.status(400).json({ error: `invalid chain "${chainRaw}"`, code: 'INVALID_CHAIN' })
    return
  }

  const agentIdRaw = String(body.agentId ?? '').trim()
  const agentId = /^\d+$/.test(agentIdRaw) ? Number(agentIdRaw) : NaN
  if (!Number.isSafeInteger(agentId) || agentId < 0) {
    res.status(400).json({ error: 'agentId must be a non-negative integer', code: 'INVALID_BODY' })
    return
  }

  const subscriber = String(body.subscriber ?? '').trim()
  if (!ADDRESS_RE.test(subscriber)) {
    res.status(400).json({ error: 'subscriber must be a 20-byte hex address', code: 'INVALID_BODY' })
    return
  }

  try {
    const result = await recordSubscriptionSettlement({ chain, agentId, subscriber })
    const failStatus = {
      not_configured: 409,
      writer_not_configured: 503,
      no_subscription: 404,
      cancelled: 409,
      failed: 502,
    } as const

    if (result.ok) {
      res.status(result.status === 'recorded' ? 201 : 200).json(result)
      return
    }

    const code = {
      not_configured: 'ORACLE_NOT_CONFIGURED',
      writer_not_configured: 'WRITER_NOT_CONFIGURED',
      no_subscription: 'NO_SUBSCRIPTION',
      cancelled: 'SUBSCRIPTION_CANCELLED',
      failed: 'SUBMIT_FAILED',
    }[result.status as keyof typeof failStatus]

    res.status(failStatus[result.status as keyof typeof failStatus]).json({
      error: result.reason ?? result.status,
      code,
      status: result.status,
      ...(result.subscriptionId !== undefined ? { subscriptionId: result.subscriptionId } : {}),
    })
  } catch (err) {
    console.error('[reputation-submit] subscription unexpected error:', (err as Error).message)
    res.status(500).json({ error: 'Failed to submit subscription settlement', code: 'INTERNAL_ERROR' })
  }
})

router.get('/settlement-domain/:chain', (req: Request, res: Response): void => {
  const chain = normalizeChain(String(req.params.chain ?? '').trim())
  if (!chain) {
    res.status(400).json({ error: `invalid chain "${req.params.chain}"`, code: 'INVALID_CHAIN' })
    return
  }

  const oracle = oracleAddressFor(chain)
  if (!ADDRESS_RE.test(oracle)) {
    res.status(409).json({
      error: `PaymentReputationOracle is not configured for ${chain}`,
      code: 'ORACLE_NOT_CONFIGURED',
    })
    return
  }

  res.json({
    chain,
    chainId: CHAINS[chain].chainId,
    domain: {
      name: SETTLEMENT_PROOF_DOMAIN_NAME,
      version: SETTLEMENT_PROOF_DOMAIN_VERSION,
      chainId: CHAINS[chain].chainId,
      verifyingContract: oracle,
    },
    types: SETTLEMENT_PROOF_TYPES,
    primaryType: 'SettlementProof',
  })
})

export default router
