// ---------------------------------------------------------------------------
// Actora Gateway — Agent 单次调用的标准 HTTP 402 入口（外部 x402 客户端）
// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/call
//   · 免费 Agent（开发者已配置默认 BYOK Key）→ 200，可匿名调用；
//   · 付费 Agent 无凭证 → 402 + `PAYMENT-REQUIRED`（x402 v2 challenge，USDC
//     直付开发者 `payout_address`）；客户端转账后携 `PAYMENT-SIGNATURE`
//     （v2，取其中的 funding tx）或 `X-PAYMENT`（v1 txHash）重试；
//   · 付款成功 → 200 + `PAYMENT-RESPONSE` 回执；一笔交易只换一次调用。
//
// 业务判定直接复用 MCP 的 `actora_agent_call`（免费口径 / BYOK / 报价 / 结算），
// 避免 REST 与 MCP 两套逻辑漂移。本入口只服务 L0 匿名调用；登录用户请走
// `/agent/runs`（未订阅返回 402 直付载荷，需订阅或按次直付后调用）。
// ---------------------------------------------------------------------------

import { Router, type Request, type Response } from 'express'
import { decodeHeader, encodeHeader } from '@keelcodes/payments'
import { config } from '../config'
import { executeToolCall } from '../domains/dev-ecosystem/services/mcp-executor'
import { paymentTxFromHeaders } from '../shared/x402-headers'
import type { Actora402Quote } from '../services/agent-x402'
import { keelGatePort } from '../shared/contracts'

const router = Router()

/** 工具错误码 → HTTP 状态（未列出的按 400）。 */
const ERROR_STATUS: Record<string, number> = {
  agent_not_found: 404,
  x402_chain_unsupported: 409,
  per_call_price_not_configured: 409,
  payout_not_configured: 409,
  usdc_not_configured: 409,
  payment_invalid: 422,
  payment_tx_used: 409,
  developer_llm_key_required: 409,
  subscription_required: 409,
  rate_limited: 429,
  x402_settlement_quota_exhausted: 503,
  x402_daily_limit_exceeded: 503,
  x402_payee_unavailable: 503,
  x402_payee_not_configured: 409,
  x402_payee_not_ready: 409,
  agent_platform_quota_exhausted: 503,
  agent_platform_daily_limit_exceeded: 503,
}

router.post('/:id/call', async (req: Request, res: Response) => {
  const agentId = Number(req.params.id)
  if (!Number.isInteger(agentId) || agentId <= 0) {
    return res.status(400).json({ error: 'agentId must be a positive integer' })
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  const input = String(body.message ?? body.input ?? '').trim()
  if (!input) return res.status(400).json({ error: 'message is required' })

  const paymentTx = paymentTxFromHeaders(req.headers) ?? undefined
  // Keel 托管轨：只对 Base USDC 报价生效；其它链返回 null，executor 回退 txHash 轨。
  const paymentGate = config.keelX402Enabled
    ? (quote: Actora402Quote, resourceUrl: string) =>
        keelGatePort().authorize(req, quote, resourceUrl)
    : undefined
  const result = await executeToolCall(
    'actora_agent_call',
    { agentId, input },
    {
      clientIp: req.ip,
      paymentTx,
      resourceUrl: `${config.oauthIssuer}${req.originalUrl}`,
      paymentGate,
    },
  )
  const payload = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
  const errorCode = typeof payload.error === 'string' ? payload.error : null

  // Keel gate 的 402：头里是 v2 挑战，body 是 v1 结构（老客户端可读）。
  const keelGate = payload.keelGate as
    | { action: 'challenge'; status: number; headers: Record<string, string>; body: unknown }
    | undefined
  if (errorCode === 'payment_required' && keelGate?.action === 'challenge') {
    for (const [key, value] of Object.entries(keelGate.headers)) res.set(key, value)
    res.set('Cache-Control', 'no-store')
    const gateBody =
      keelGate.body && typeof keelGate.body === 'object'
        ? (keelGate.body as Record<string, unknown>)
        : {}
    return res.status(keelGate.status || 402).json({
      ...gateBody,
      error: 'payment_required',
      gateError: typeof gateBody.error === 'string' ? gateBody.error : undefined,
      agentId,
      chain: payload.chain,
      paymentRequired: payload.paymentRequired,
      instructions: payload.instructions,
    })
  }

  // 402：挑战既进响应头（标准 x402 v2），也保留在 body 里方便人读。
  if (errorCode === 'payment_required' && payload.x402) {
    res.set('PAYMENT-REQUIRED', encodeHeader(payload.x402))
    res.set('Cache-Control', 'no-store')
    return res.status(402).json(payload)
  }

  if (errorCode) {
    if (errorCode === 'rate_limited' && typeof payload.retryAfter === 'number') {
      res.set('Retry-After', String(payload.retryAfter))
    }
    return res.status(ERROR_STATUS[errorCode] ?? 400).json(payload)
  }

  // Keel 已结算：原样透传 PAYMENT-RESPONSE / X-PAYMENT-RESPONSE。
  const keelHeaders = payload.keelReceiptHeaders as Record<string, string> | undefined
  if (keelHeaders) {
    for (const [key, value] of Object.entries(keelHeaders)) res.set(key, value)
    if (keelHeaders['PAYMENT-RESPONSE']) {
      try {
        payload.paymentReceipt = decodeHeader(keelHeaders['PAYMENT-RESPONSE'])
      } catch {
        // 回执解析失败不影响已完成的调用。
      }
    }
  }

  if (payload.payment === 'x402' && !keelHeaders) {
    res.set('PAYMENT-RESPONSE', encodeHeader({
      success: true,
      payer: payload.payer,
      transaction: payload.txHash,
      network: payload.network,
      amount: payload.amountWei,
    }))
  }
  return res.json(payload)
})

export default router
