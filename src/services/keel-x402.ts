// ---------------------------------------------------------------------------
// Actora Gateway — Keel 托管 x402 gate（标准 exact / EIP-3009）
// ---------------------------------------------------------------------------
// 与 `agent-x402.ts` 的自研「先转账、带 txHash」轨并存：
//   · 本文件只负责把请求交给 @keelcodes/x402-gate：
//       未付款 → 402 + PAYMENT-REQUIRED（v2 头 + v1 body）
//       已付款 → 调 Keel `/x402/settle`（EIP-3009，facilitator 代付 gas）
//                或 `/x402/verify`（客户端已转账、载荷带 txHash）
//   · 资金直达 `KEEL_X402_PAY_TO`（必须在 Keel 侧登记 approved）；平台不经手。
//   · 收款方式：Base USDC（eip3009）+ Solana USDC（svm exact，配置
//     `KEEL_X402_SOLANA_PAY_TO` 后启用）；BSC / Ethereum 尚未覆盖。
//
// 安全边界：REST `/agents/:id/call` 是 L0 匿名入口，绝不能让平台凭证
// （Authorization / X-Api-Key / X-Service-Key）触发 gate 的「已有凭证直接放行」，
// 否则任意伪造头都能免费调用。因此下面显式屏蔽这三个头。
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto'
import type { Request } from 'express'
import {
  authorizeX402,
  decodeBase64Json,
  encodeBase64Json,
  type GateRequest,
  type GateResult,
  type X402GateAccept,
  type X402GateOptions,
} from '@keelcodes/x402-gate'
import { config } from '../config'
import { log } from './chain-data-reader'
import type { Actora402Quote } from './agent-x402'
import { tenantAlertsPort, type KeelGatePort } from '../shared/contracts'
import {
  normalizeKeelReceipt,
  recordKeelSettlement,
  type KeelX402Receipt,
} from './keel-x402-ledger'
import {
  commitSettlement,
  loadSettlementQuota,
  releaseSettlement,
  reserveSettlement,
} from './x402-settlement-quota'
import { resolveKeelPayee } from './x402-payee'
import { checkAgentRpm, checkTenantDailyLimit, countRecentSettlesByPayer } from './x402-limits'
import { sendX402Alert } from './x402-alerts'

/**
 * gate 结果：`quota_exhausted` / `payee_not_ready` / `payee_not_configured`
 * 为本平台新增语义。
 *   · quota_exhausted：月度结算次数用尽，直接 503，不再下发 402（避免付款后无法调用）；
 *   · payee_not_configured：开发者尚未登记收款地址 → 直接 409，x402 不可用，
 *     **不回落平台地址代收**；
 *   · payee_not_ready：租户已配置自有收款地址但 listing 未 approved，直接 409
 *     （既不能收进未登记地址，也不改走平台）。
 * 挑战结果额外带 `payee`，供 MCP 正文的 `paymentRequired.accepts` 复用同一份 accept。
 * 放行结果额外带 `settled`，供上层签发 `rail='per_call'` 回执（付款后执行失败
 * 只进入声誉统计降权，不补偿）。
 */
export interface KeelSettledInfo {
  chain: string
  txHash: string
  payer: string
  amountWei: string
  payTo: string
}

export type KeelGateOutcome =
  | (GateResult & { payee?: KeelAcceptContext; settled?: KeelSettledInfo })
  | { action: 'quota_exhausted'; remaining: number }
  | { action: 'daily_limit'; used: number; limit: number }
  | { action: 'rate_limited'; retryAfter: number }
  | { action: 'payee_not_configured' }
  | { action: 'payee_not_ready'; payTo: string; status: string | null }
  | { action: 'payee_unavailable' }

/** Base 主网 USDC（6 位）。 */
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const BASE_CHAIN_ID = 8453

/** EIP-3009 域；缺了它客户端会按错误 domain 签名（Keel 联调文档特别标注）。 */
const USD_COIN_DOMAIN = { name: 'USD Coin', version: '2' }

/** 平台凭证头：在 L0 入口屏蔽，避免被 gate 当成「已付费」直接放行。 */
const PLATFORM_CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key', 'x-service-key'])

/** 该报价是否走 Keel 托管轨（当前仅 Base USDC）。 */
export function keelGateSupports(quote: Actora402Quote): boolean {
  return (
    config.keelX402Enabled &&
    quote.chainId === BASE_CHAIN_ID &&
    quote.asset.toLowerCase() === BASE_USDC
  )
}

/**
 * 402 挑战实际使用的 accept 上下文：
 *   · `payTo` 恒为开发者登记的地址，资金直达开发者；
 *   · Solana accept 只挂在平台自己的收款地址上（平台全局 Solana 地址）：
 *     开发者自有地址没有对应 Solana listing，不能出现在它的挑战里。
 */
export interface KeelAcceptContext {
  payTo: string
  includeSolana: boolean
}

/** 该 payTo 是否就是平台自己的收款地址（决定 Solana accept 与 collector 归属）。 */
function isPlatformPayTo(payTo: string): boolean {
  const platform = (config.keelX402PayTo || '').toLowerCase()
  return Boolean(platform) && payTo.toLowerCase() === platform
}

/**
 * 402 挑战下发的收款方式：Base USDC（EIP-3009）+ Solana USDC（SVM exact）。
 * 未传上下文时按平台全局配置下发（自营 Agent / 非租户场景）。
 */
export function keelX402Accepts(amount: string, ctx?: KeelAcceptContext): X402GateAccept[] {
  const payTo = ctx?.payTo ?? config.keelX402PayTo
  const includeSolana = ctx?.includeSolana ?? Boolean(config.keelX402SolanaPayTo)
  const accepts: X402GateAccept[] = [
    {
      network: `eip155:${BASE_CHAIN_ID}`,
      asset: BASE_USDC,
      amount,
      payTo,
      eip3009: USD_COIN_DOMAIN,
      maxTimeoutSeconds: 300,
    },
  ]
  if (includeSolana && config.keelX402SolanaPayTo) {
    accepts.push({
      network: config.keelX402SolanaNetwork,
      asset: config.keelX402SolanaUsdcMint,
      amount,
      payTo: config.keelX402SolanaPayTo,
      maxTimeoutSeconds: 300,
      // facilitator 垫 gas：客户端按此公钥组半签交易，无需自备 SOL。
      ...(config.keelX402SolanaFeePayer
        ? { svm: { feePayer: config.keelX402SolanaFeePayer } }
        : {}),
    })
  }
  return accepts
}

function headerValue(req: Request, name: string): string | null {
  const key = name.toLowerCase()
  if (PLATFORM_CREDENTIAL_HEADERS.has(key)) return null
  const raw = req.headers[key]
  if (Array.isArray(raw)) return raw[0] ?? null
  return raw ?? null
}

/**
 * v1 客户端会直接发 `X-PAYMENT: 0x<txHash>`；gate 的 legacy 轨要求
 * base64 JSON（`payload.txHash`），这里补一层包装，避免被误当成 EIP-3009 载荷。
 */
function paymentSignatureForGate(req: Request): string | null {
  const signature = headerValue(req, 'payment-signature')
  if (signature) return signature
  const legacy = headerValue(req, 'x-payment')
  if (!legacy) return null
  if (/^0x[0-9a-fA-F]{64}$/.test(legacy.trim())) {
    return encodeBase64Json({ x402Version: 2, payload: { txHash: legacy.trim() } })
  }
  return legacy
}

function gateRequest(req: Request, resourceUrl: string): GateRequest {
  const queryIndex = resourceUrl.indexOf('?')
  return {
    path: req.path,
    url: resourceUrl,
    header: (name) => {
      if (name.toLowerCase() === 'payment-signature') return paymentSignatureForGate(req)
      return headerValue(req, name)
    },
    query: new URLSearchParams(queryIndex >= 0 ? resourceUrl.slice(queryIndex + 1) : ''),
    ip: req.ip,
  }
}

/** 日志里只暴露短标识，避免把完整付款凭据写进日志。 */
function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

/**
 * 对一次 Agent 调用执行 Keel gate。
 * @returns null 表示该链/资产不支持，调用方应回退到自研 txHash 轨。
 */
export async function authorizeKeelAgentCall(
  req: Request,
  quote: Actora402Quote,
  resourceUrl: string,
): Promise<KeelGateOutcome | null> {
  if (!keelGateSupports(quote)) return null

  // 收款方：必须是开发者自己登记的地址（approved）。
  // 未配置 → 直接拒绝，x402 不可用，绝不回落到平台地址代收。
  const payee = await resolveKeelPayee(quote.agentId, quote.chain)
  if (payee.source === 'not_configured') {
    log.warn(`keel x402: 收款地址未配置，拒绝生成挑战 (agent=${quote.agentId})`)
    return { action: 'payee_not_configured' }
  }
  if (payee.source === 'not_ready') {
    log.warn(
      `keel x402: 收款地址尚未 approved (agent=${quote.agentId} payTo=${payee.payTo} ` +
        `status=${payee.status ?? 'unknown'})`,
    )
    return { action: 'payee_not_ready', payTo: payee.payTo, status: payee.status }
  }
  if (payee.source === 'unavailable') {
    log.warn(`keel x402: 收款方解析不可用，拒绝生成挑战 (agent=${quote.agentId})`)
    return { action: 'payee_unavailable' }
  }
  const platformAddress = isPlatformPayTo(payee.payTo)
  const acceptCtx: KeelAcceptContext = {
    payTo: payee.payTo,
    includeSolana: platformAddress && Boolean(config.keelX402SolanaPayTo),
  }

  // 单 Agent RPM：挑战阶段也计数，避免反复刷挑战绕过 Keel 的全局限流。
  const rpm = await checkAgentRpm(quote.agentId).catch((err) => {
    log.warn(`keel x402: RPM 检查失败，本次跳过 (agent=${quote.agentId}): ${(err as Error).message}`)
    return null
  })
  if (rpm?.limited) {
    log.warn(`keel x402: 单 Agent RPM 超限 (agent=${quote.agentId} ${rpm.count}/${rpm.limit})`)
    return { action: 'rate_limited', retryAfter: rpm.retryAfter }
  }

  // 月度结算额度：先看余量；挑战阶段不预占，带着付款凭据才预占 1 次。
  // 查询失败按不限量处理（Keel 侧仍有 403 兜底），避免因配额表故障整站 503。
  const quota = await loadSettlementQuota(quote.agentId, quote.chain).catch((err) => {
    log.warn(`keel x402: 配额查询失败，本次跳过配额检查 (agent=${quote.agentId}): ${(err as Error).message}`)
    return null
  })
  if (quota && quota.remaining <= 0) {
    log.warn(
      `keel x402: 月度结算额度已用尽 (agent=${quote.agentId} tenant=${quota.tenantId} ` +
        `used=${quota.used}/${quota.included} reserved=${quota.reserved})`,
    )
    return { action: 'quota_exhausted', remaining: 0 }
  }

  if (quota) {
    const daily = await checkTenantDailyLimit(quota.tenantId).catch((err) => {
      log.warn(
        `keel x402: 日上限检查失败，本次跳过 (tenant=${quota.tenantId}): ${(err as Error).message}`,
      )
      return null
    })
    if (daily?.limited) {
      log.warn(
        `keel x402: 单租户日结算超限 (tenant=${quota.tenantId} ${daily.used}/${daily.limit})`,
      )
      return { action: 'daily_limit', used: daily.used, limit: daily.limit }
    }
  }

  let reservationId: string | null = null
  if (quota && paymentSignatureForGate(req)) {
    reservationId = await reserveSettlement(quota, quote.agentId)
    if (!reservationId) {
      log.warn(
        `keel x402: 并发预占失败，额度已用尽 (agent=${quote.agentId} tenant=${quota.tenantId})`,
      )
      return { action: 'quota_exhausted', remaining: 0 }
    }
  }

  const amount = quote.amount.toString()
  const opts: X402GateOptions = {
    paymentsUrl: config.keelX402PaymentsUrl,
    ...(config.keelX402PaymentsKey ? { paymentsKey: config.keelX402PaymentsKey } : {}),
    payTo: acceptCtx.payTo,
    amount,
    accepts: keelX402Accepts(amount, acceptCtx),
    resource: {
      serviceName: config.keelX402ServiceName,
      description: 'Actora agent call — pay-per-call via x402 (Base USDC / Solana USDC)',
      mimeType: 'application/json',
      tags: ['agent', 'ai'],
    },
    // 首次 Solana 结算要由 facilitator 代建收款 ATA（多一笔交易），实测可达 20s+；
    // 15s 会在「链上已转账」之后超时，导致返回 402 但用户已扣款。放宽到 60s。
    timeoutMs: 60_000,
    log: (msg) => log.warn(`keel x402: ${msg} (credential=${fingerprint(String(paymentSignatureForGate(req) ?? 'none'))})`),
  }

  let result: GateResult
  try {
    result = await authorizeX402(opts, gateRequest(req, resourceUrl))
  } catch (err) {
    await releaseQuietly(reservationId)
    throw err
  }

  if (result.action !== 'pass') {
    // 402 挑战（未付款 / 验签失败 / 结算失败）都不消耗额度。
    await releaseQuietly(reservationId)
    return { ...result, payee: acceptCtx }
  }

  const header = result.headers?.['PAYMENT-RESPONSE']
  const receipt = header ? (decodeBase64Json(header) as KeelX402Receipt) : null
  const normalized = receipt ? normalizeKeelReceipt(quote, receipt) : null

  if (!receipt || !normalized) {
    // 放行但没有可核对的回执：不能计次（否则无法对账），释放预占兜底。
    await releaseQuietly(reservationId)
    log.warn(`keel x402: 放行但回执缺少有效 tx，跳过记账与计次 (agent=${quote.agentId})`)
    return result
  }

  // 回执的 network 决定实际结算链（Solana 支付时 chain 记为 solana，而非报价链）。
  const paidOnSolana = normalized.chain === 'solana'

  if (reservationId) {
    try {
      await commitSettlement(reservationId, {
        chain: normalized.chain,
        txHash: normalized.txHash,
        payer: normalized.payer,
        payTo: paidOnSolana ? config.keelX402SolanaPayTo : payee.payTo,
        amountWei: String(receipt.amount ?? quote.amount.toString()),
      })
    } catch (err) {
      // 结算已完成（用户已拿到结果），计次失败只能告警对账。
      log.warn(`keel x402: 计次失败（调用已完成）: ${(err as Error).message}`)
      const payload = {
        agentId: quote.agentId,
        tenantId: quota?.tenantId ?? null,
        txHash: normalized.txHash,
        error: (err as Error).message,
      }
      void sendX402Alert('x402.commit_failed', payload, `commit:${normalized.txHash}`)
      // 额度 / 计次没落上会影响该租户后续可用量，属于用户需要知道的事件。
      if (quota?.tenantId) {
        const alerts = tenantAlertsPort()
        void alerts.notifyTenant(
          quota.tenantId,
          'x402.commit_failed',
          payload,
          `commit:${normalized.txHash}`,
        )
      }
    }
  }

  try {
    // 资金落在开发者登记的地址上才算直收；平台自己的地址记为平台收入。
    const collector = !paidOnSolana && !platformAddress ? 'developer' : 'platform'
    await recordKeelSettlement(quote, receipt, collector)
  } catch (err) {
    // 结算已完成，记账失败不能影响本次调用
    log.warn(`keel x402: 记账失败（调用已完成）: ${(err as Error).message}`)
  }

  // 异常监控（只告警，不改变调用结果）。
  const paidAmount = String(receipt.amount ?? quote.amount.toString())
  if (paidAmount !== quote.amount.toString()) {
    void sendX402Alert(
      'x402.amount_mismatch',
      {
        agentId: quote.agentId,
        expected: quote.amount.toString(),
        paid: paidAmount,
        payer: normalized.payer,
        txHash: normalized.txHash,
      },
      `amount:${normalized.txHash}`,
    )
  }
  if (!paidOnSolana && !platformAddress && normalized.payer.toLowerCase() === payee.payTo.toLowerCase()) {
    void sendX402Alert(
      'x402.self_dealing',
      {
        agentId: quote.agentId,
        payer: normalized.payer,
        payTo: payee.payTo,
        amountWei: paidAmount,
        txHash: normalized.txHash,
      },
      `self:${normalized.payer.toLowerCase()}`,
    )
  }
  if (quota) {
    const recent = await countRecentSettlesByPayer(
      quota.tenantId,
      quote.agentId,
      normalized.payer,
    ).catch(() => 0)
    if (recent > config.x402LoopMaxSettles) {
      const loopKey = `loop:${quota.tenantId}:${quote.agentId}`
      const payload = {
        tenantId: quota.tenantId,
        agentId: quote.agentId,
        payer: normalized.payer,
        settlesInWindow: recent,
        windowMinutes: config.x402LoopWindowMinutes,
        threshold: config.x402LoopMaxSettles,
      }
      const alerts = tenantAlertsPort()
      void sendX402Alert('x402.loop_detected', payload, loopKey)
      void alerts.notifyTenant(quota.tenantId, 'x402.loop_detected', payload, loopKey)
    }
  }

  const settledInfo: KeelSettledInfo = {
    chain: normalized.chain,
    txHash: normalized.txHash,
    payer: normalized.payer,
    amountWei: paidAmount,
    payTo: paidOnSolana ? config.keelX402SolanaPayTo : payee.payTo,
  }

  return { ...result, payee: acceptCtx, settled: settledInfo }
}

/** 释放预占（尽力而为）：失败只告警，预占行 60s 后自然过期。 */
async function releaseQuietly(reservationId: string | null): Promise<void> {
  if (!reservationId) return
  try {
    await releaseSettlement(reservationId)
  } catch (err) {
    log.warn(`keel x402: 释放预占失败 (${reservationId}): ${(err as Error).message}`)
  }
}

/**
 * P3-2c：G3 → G4 端口薄绑定。
 * req / quote 各单点断言（避免把 express / 内部 ChainKey 类型带进契约层），
 * 断言集中在本文件；返回直连 authorizeKeelAgentCall。
 */
export const keelGatePort: KeelGatePort = {
  authorize: (req, quote, resourceUrl) =>
    authorizeKeelAgentCall(req as Request, quote as Actora402Quote, resourceUrl),
}
