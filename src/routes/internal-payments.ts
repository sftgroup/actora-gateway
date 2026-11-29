// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1 G4 支付与计费内部契约（第一轮：HTTP 化）
// ---------------------------------------------------------------------------
// 目的：U3 不再复制支付 / 额度 / 计费判定逻辑，全部走本进程的权威实现。
// 本轮只做 HTTP 化，不改计费模型、不做额度预留与会话对账（第 3 轮）。
//
// 端点（全部 POST + JSON）：
//   /x402/quote            services/agent-x402.quoteActora402
//   /x402/challenge        services/agent-x402.actora402Challenge（纯函数）
//   /x402/payment-tx       services/agent-x402.paymentTxFromHeaders（纯函数）
//   /x402/settle           services/agent-x402.settleActora402（慢调用，≥30s）
//   /x402/keel-supports    services/keel-x402.keelGateSupports（纯函数）
//   /x402/keel-accepts     services/keel-x402.keelX402Accepts（纯函数）
//   /x402/keel-authorize   services/keel-x402.authorizeKeelAgentCall
//   /pay/access-or-pay     services/agent-access-pay.canAccessAgentOrPay
//   /pay/a2a-payment-log   services/a2a-pay-log.loadPayments（P6-2 G-2，fail-open）
//   /pay/a2a-delegation-access  services/delegation-payment（P6-2 G-3）
//   /pay/settlement-get    services/payment-settlements.getSettlement（P6-2 G-5）
//   /pay/bind-tenant-plan  services/payments-bridge.bindTenantPlan（P6-2 G-4，写，幂等）
//   /quota/check           services/tenant-quota.checkTenantQuota
//   /quota/usage           readQuotaUsage（Redis）/ readTenantUsage（DB 聚合）
//   /quota/limits          services/tenant-quota.readTenantQuotaLimits
//   /credits/bill          services/token-credits.billPlatformTokens（写，幂等）
//   /credits/consume-overflow  服务 token-credits.consumeTokenOverflow（写，幂等）
//   /credits/monthly-limit services/token-credits.resolveMonthlyLimit
//
// chain-config / chain-data-reader 不建端点：二者按 G1 约定进 shared/chain 共享内核
// （见 docs/GATEWAY_MODULE_MIGRATION.md §3 G1），U3 直接编译进产物。
//
// 幂等：写端点（settle / keel-authorize / credits/*）必须带 Idempotency-Key，
// 缺省回退 X-Request-Id；去重窗口 24h。同键同体返回首次结果并标记
// `X-Idempotent-Replay: true`；同键异体返回 409 IDEMPOTENCY_MISMATCH。
//
// 审计：每个请求结束输出一条结构化 JSON（调用方 / requestId / 幂等键 / 状态码 /
// 结果 / 耗时）。付款凭据与内部令牌绝不写入日志。
// ---------------------------------------------------------------------------

import { Router, Request, Response, type NextFunction } from 'express'
import { config } from '../config'
import { getRedis } from '../middleware/rate-limiter'
import { stableHash } from '../services/internal-idempotency'
import { internalError, internalGuard, requestIdOf } from './internal-guard'
import {
  actora402Challenge,
  paymentTxFromHeaders,
  quoteActora402,
  settleActora402,
  type Actora402Quote,
} from '../services/agent-x402'
import { canAccessAgentOrPay } from '../services/agent-access-pay'
import {
  authorizeKeelAgentCall,
  keelGateSupports,
  keelX402Accepts,
  type KeelAcceptContext,
} from '../services/keel-x402'
import {
  checkTenantQuota,
  readQuotaUsage,
  readTenantQuotaLimits,
  readTenantUsage,
} from '../services/tenant-quota'
import {
  billPlatformTokens,
  consumeTokenOverflow,
  resolveMonthlyLimit,
} from '../services/token-credits'
import { a2aPaymentLogPort } from '../services/a2a-pay-log'
import { delegationAccessPort } from '../services/delegation-payment'
import { paymentSettlementsPort } from '../services/payment-settlements'
import { paymentsBridgePort } from '../services/payments-bridge'
import { a2aTaskRef } from '../shared/a2a-ref'

// caseSensitive 必须显式开启：Express 默认大小写不敏感（路由能命中 /Credits/Bill），
// 而门禁的 OWNED_PREFIXES 前缀过滤是大小写敏感——两者不一致会让大写变体绕过门禁。
const router = Router({ caseSensitive: true })

// ── 审计日志 ──────────────────────────────────────────────────────────────
// 无论成功还是失败都落一条；不记录任何令牌 / 付款凭据原文。
// 只审计本 router 负责的路径：它挂在 /internal/v1 前缀上（必须早于其它单元的
// 整前缀 router，避免被它们的门禁提前 401），其它内部契约的请求直接放行。

const OWNED_PREFIXES = ['/x402/', '/pay/', '/quota/', '/credits/']

/** 审计只记幂等键的短哈希：回退的 X-Request-Id 可能是可预测值，不落原文。 */
function auditIdemKey(value: unknown): string | null {
  const key = typeof value === 'string' ? value.trim() : ''
  return key ? stableHash(key).slice(0, 12) : null
}

// 本 router 挂在 /internal/v1 前缀上，但门禁必须按 OWNED_PREFIXES 逐路径生效：
// 未限定的 router.use(internalGuard) 会抢在其它单元之前对 /internal/v1/* 返回 401，
// 使「未知路径 404 标准化」与其它单元自己的门禁失效。

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!OWNED_PREFIXES.some((prefix) => req.path.startsWith(prefix))) {
    next()
    return
  }
  const startedAt = Date.now()
  res.on('finish', () => {
    const caller = String(
      req.headers['x-u3-client'] || req.headers['user-agent'] || 'unknown',
    ).slice(0, 80)
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        audit: 'internal_g4',
        route: `${req.method} ${req.baseUrl}${req.path}`,
        caller,
        sourceIp: req.ip,
        requestId: requestIdOf(res),
        idempotencyKey: auditIdemKey(res.locals.idempotencyKey),
        status: res.statusCode,
        outcome: res.locals.outcome ?? null,
        errorCode: res.locals.errorCode ?? null,
        durationMs: Date.now() - startedAt,
      }),
    )
  })
  // 门禁（X-Internal-Token + X-Request-Id）只作用于本单元拥有的路径。
  internalGuard(req, res, next)
})

// ── 通用工具 ──────────────────────────────────────────────────────────────

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}
}

/** 统一失败出口：记录 errorCode 供审计，然后走契约错误体。 */
function fail(
  res: Response,
  status: number,
  code: string,
  message: string,
  retryable: boolean,
): void {
  res.locals.errorCode = code
  internalError(res, status, code, message, retryable)
}

function readString(body: Record<string, unknown>, key: string, maxLength = 4096): string | null {
  const raw = body[key]
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > maxLength) return null
  return value
}

function readInt(body: Record<string, unknown>, key: string, min = 0): number | null {
  const raw = body[key]
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min) return null
  return raw
}

function readPositiveInt(body: Record<string, unknown>, key: string): number | null {
  const value = readInt(body, key, 1)
  return value === null ? null : value
}

/** bigint 不能进 JSON：线上统一用十进制字符串。 */
interface WireQuote {
  agentId: number
  chain: string
  chainId: number
  payTo: string
  asset: string
  decimals: number
  amount: string
  priceUsdCents: number
}

function toWireQuote(quote: Actora402Quote): WireQuote {
  return { ...quote, amount: quote.amount.toString() }
}

function parseQuote(raw: unknown): Actora402Quote | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const q = raw as Record<string, unknown>
  const agentId = Number(q.agentId)
  const chainId = Number(q.chainId)
  const decimals = Number(q.decimals)
  const priceUsdCents = Number(q.priceUsdCents)
  if (
    !Number.isSafeInteger(agentId) ||
    agentId < 0 ||
    !Number.isSafeInteger(chainId) ||
    !Number.isSafeInteger(decimals) ||
    !Number.isSafeInteger(priceUsdCents) ||
    priceUsdCents < 0
  ) {
    return null
  }
  if (typeof q.chain !== 'string' || !q.chain) return null
  if (typeof q.payTo !== 'string' || !q.payTo) return null
  if (typeof q.asset !== 'string' || !q.asset) return null

  const rawAmount = q.amount
  let amount: bigint
  if (typeof rawAmount === 'string' && /^\d+$/.test(rawAmount)) {
    amount = BigInt(rawAmount)
  } else if (typeof rawAmount === 'number' && Number.isSafeInteger(rawAmount) && rawAmount >= 0) {
    amount = BigInt(rawAmount)
  } else {
    return null
  }

  return {
    agentId,
    chain: q.chain as Actora402Quote['chain'],
    chainId,
    payTo: q.payTo,
    asset: q.asset,
    decimals,
    amount,
    priceUsdCents,
  }
}

/** 供 keel gate 复用的最小 Request 形状（只用到 path / ip / headers）。 */
function syntheticRequest(raw: unknown): Request | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const headers: Record<string, string> = {}
  if (r.headers !== undefined && r.headers !== null) {
    if (typeof r.headers !== 'object' || Array.isArray(r.headers)) return null
    for (const [name, value] of Object.entries(r.headers as Record<string, unknown>)) {
      if (typeof value === 'string') headers[name.toLowerCase()] = value
    }
  }
  return {
    path: typeof r.path === 'string' && r.path ? r.path : '/mcp',
    ip: typeof r.ip === 'string' ? r.ip : undefined,
    headers,
  } as unknown as Request
}

// ── 幂等（Redis 优先，进程内存兜底；窗口 24h）────────────────────────────
// 不使用 services/internal-idempotency 的 DB 事务版：settle / keel-authorize
// 会持锁 30–90s（链上 RPC / Keel gate），不能跨外部调用占用 DB 事务与连接。
// Redis 不可用时写端点默认 fail-closed（503）：gateway 为 cluster 多 worker，
// 内存兜底只在单实例 / 测试环境启用（config.internalIdemAllowMemory）。
// 预占 TTL 取「最大外部调用预算 + 60s 余量」，且不低于 180s：预占先于调用到期
// 会让同键重试重新进入结算，造成二次授权/扣款。

const IDEM_TTL_MS = 24 * 60 * 60 * 1000
const IDEM_INFLIGHT_TTL_MS = Math.max(180_000, config.internalKeelAuthorizeTimeoutMs + 60_000)
// Redis 命令自带超时：ioredis 默认会在离线重试队列里挂到数十秒，而 credits/bill
// 的客户端预算只有 5s。幂等命令失败即按 fail-closed / 内存兜底处理。
const IDEM_REDIS_OP_TIMEOUT_MS = 2000
const MEMORY_IDEM_MAX = 5000
const MEMORY_SWEEP_INTERVAL_MS = 60_000

interface IdemRecord {
  hash: string
  state: 'inflight' | 'done'
  status?: number
  body?: unknown
  at: number
}

type IdemClaim =
  | { kind: 'new' }
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'inflight' }
  | { kind: 'mismatch' }
  | { kind: 'unavailable' }

const memoryIdem = new Map<string, IdemRecord>()
let lastMemorySweepAt = 0

// ── 幂等存储健康（/api/v1/health 的 idemStore 字段）──────────────────────
// redis = 跨 worker 去重正常；memory = 单实例降级；unavailable = 写端点会 503。

export type IdemStoreKind = 'redis' | 'memory' | 'unavailable'

const idemStoreHealth = {
  failures: 0,
  lastError: null as string | null,
  lastErrorAt: null as string | null,
}

function recordIdemFailure(scope: string, err: unknown): void {
  const e = err as (Error & { code?: string }) | null
  idemStoreHealth.failures += 1
  // lastError 经无令牌可读的 /api/v1/health 返回，只能暴露错误类别：
  // 原文可能含 redis://:pass@ 等连接串或内网地址，仅进服务端日志。
  idemStoreHealth.lastError = `${scope}: ${e?.name || 'Error'}`.slice(0, 200)
  idemStoreHealth.lastErrorAt = new Date().toISOString()
  console.error(`[internal-payments] idempotency store failed (${scope}): ${e?.message ?? String(err)}`)
}

export function idemStoreStatus(): {
  kind: IdemStoreKind
  failures: number
  lastError: string | null
  lastErrorAt: string | null
} {
  // getRedis() 是 lazyConnect 的同步返回，客户端存在不代表可用：
  // 必须以 status === 'ready' 判定，否则 Redis 全 down 时仍会报 'redis'（假通过）。
  const redis = getRedis()
  const kind: IdemStoreKind =
    redis && redis.status === 'ready'
      ? 'redis'
      : config.internalIdemAllowMemory
        ? 'memory'
        : 'unavailable'
  return { kind, ...idemStoreHealth }
}

/** 惰性清理：最多每 60s 扫一次；超过上限时按插入序淘汰最旧（仅内存兜底生效）。 */
function sweepMemoryIdem(now: number): void {
  if (now - lastMemorySweepAt < MEMORY_SWEEP_INTERVAL_MS && memoryIdem.size <= MEMORY_IDEM_MAX) {
    return
  }
  lastMemorySweepAt = now
  for (const [key, record] of memoryIdem) {
    const ttl = record.state === 'done' ? IDEM_TTL_MS : IDEM_INFLIGHT_TTL_MS
    if (now - record.at > ttl) memoryIdem.delete(key)
  }
  if (memoryIdem.size > MEMORY_IDEM_MAX) {
    let overflow = memoryIdem.size - MEMORY_IDEM_MAX
    for (const key of memoryIdem.keys()) {
      if (overflow <= 0) break
      memoryIdem.delete(key)
      overflow -= 1
    }
  }
}

function idemKeyOf(req: Request): string {
  const raw = req.headers['idempotency-key'] ?? req.headers['x-request-id']
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value.trim() : ''
}

function hashOf(body: unknown): string {
  return stableHash(body ?? {})
}

async function claimIdem(
  scope: string,
  key: string,
  hash: string,
  now: number,
): Promise<IdemClaim> {
  const memKey = `${scope}:${key}`

  const mem = memoryIdem.get(memKey)
  if (mem) {
    if (mem.hash !== hash) return { kind: 'mismatch' }
    if (mem.state === 'done') {
      return { kind: 'replay', status: mem.status ?? 200, body: mem.body }
    }
    return { kind: 'inflight' }
  }

  const allowMemory = config.internalIdemAllowMemory
  const redis = getRedis()
  // 未就绪（wait/connecting/reconnecting/close/end）时不发命令：直接 fail-closed
  // 或内存兜底，避免离线队列把请求挂到客户端超时之后。
  if (!redis || redis.status !== 'ready') {
    if (!allowMemory) return { kind: 'unavailable' }
    sweepMemoryIdem(now)
    memoryIdem.set(memKey, { hash, state: 'inflight', at: now })
    return { kind: 'new' }
  }

  try {
    const redisKey = `internal-idem:${memKey}`
    const created = await withTimeout(
      redis.set(
        redisKey,
        JSON.stringify({ hash, state: 'inflight', at: now } satisfies IdemRecord),
        'PX',
        IDEM_INFLIGHT_TTL_MS,
        'NX',
      ),
      IDEM_REDIS_OP_TIMEOUT_MS,
      'idem.set',
    )
    if (created !== 'OK') {
      const raw = await withTimeout(
        redis.get(redisKey),
        IDEM_REDIS_OP_TIMEOUT_MS,
        'idem.get',
      )
      if (raw) {
        const cur = JSON.parse(raw) as IdemRecord
        if (cur.hash !== hash) return { kind: 'mismatch' }
        if (cur.state === 'done') {
          return { kind: 'replay', status: cur.status ?? 200, body: cur.body }
        }
        return { kind: 'inflight' }
      }
      // 预占键在读取前过期：无法确认跨 worker 独占，宁可让调用方重试。
      return { kind: 'unavailable' }
    }
  } catch (err) {
    recordIdemFailure(scope, err)
    if (!allowMemory) return { kind: 'unavailable' }
    sweepMemoryIdem(now)
    memoryIdem.set(memKey, { hash, state: 'inflight', at: now })
    return { kind: 'new' }
  }

  return { kind: 'new' }
}

async function completeIdem(
  scope: string,
  key: string,
  hash: string,
  status: number,
  body: unknown,
): Promise<void> {
  const memKey = `${scope}:${key}`
  memoryIdem.set(memKey, { hash, state: 'done', status, body, at: Date.now() })

  const redis = getRedis()
  if (!redis || redis.status !== 'ready') return
  try {
    await withTimeout(
      redis.set(
        `internal-idem:${memKey}`,
        JSON.stringify({ hash, state: 'done', status, body, at: Date.now() } satisfies IdemRecord),
        'PX',
        IDEM_TTL_MS,
      ),
      IDEM_REDIS_OP_TIMEOUT_MS,
      'idem.complete',
    )
  } catch (err) {
    // 业务写入已完成，但 done 回执没落 Redis：预占会以 inflight 存活到 TTL，
    // 期间同键重试得到 409 STATE_CONFLICT；跨 worker 去重在此窗口内失效。
    // 必须可见：计数器与最后错误由 /api/v1/health 的 idemStore 暴露。
    recordIdemFailure(`complete:${scope}`, err)
  }
}

async function releaseIdem(scope: string, key: string): Promise<void> {
  const memKey = `${scope}:${key}`
  memoryIdem.delete(memKey)

  const redis = getRedis()
  if (!redis || redis.status !== 'ready') return
  try {
    await withTimeout(
      redis.del(`internal-idem:${memKey}`),
      IDEM_REDIS_OP_TIMEOUT_MS,
      'idem.release',
    )
  } catch (err) {
    // 预占行会在 TTL 后自然过期，但窗口内的重试会被 409 挡住，记录下来便于排查。
    recordIdemFailure(`release:${scope}`, err)
  }
}

/**
 * 写端点幂等闸门。
 * @returns null 表示已处理（重放 / 参数错误 / 冲突），调用方直接 return。
 */
async function beginWrite(
  req: Request,
  res: Response,
  scope: string,
): Promise<{ key: string; hash: string } | null> {
  const key = idemKeyOf(req)
  if (!key) {
    fail(
      res,
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Idempotency-Key (or X-Request-Id) is required for write endpoints',
      false,
    )
    return null
  }
  if (key.length > 200) {
    fail(res, 400, 'INVALID_REQUEST', 'idempotency key must be at most 200 chars', false)
    return null
  }

  res.locals.idempotencyKey = key
  const hash = hashOf(req.body)
  const claim = await claimIdem(scope, key, hash, Date.now())

  if (claim.kind === 'mismatch') {
    fail(
      res,
      409,
      'IDEMPOTENCY_MISMATCH',
      'the same idempotency key was used with a different request body',
      false,
    )
    return null
  }
  if (claim.kind === 'inflight') {
    fail(res, 409, 'STATE_CONFLICT', 'the same request is still in progress', true)
    return null
  }
  if (claim.kind === 'unavailable') {
    // fail-closed：无法跨 worker 独占时拒绝，宁可让调用方重试也不重复扣款。
    res.locals.outcome = 'idempotency_unavailable'
    fail(
      res,
      503,
      'DEPENDENCY_UNAVAILABLE',
      'idempotency store unavailable; retry later',
      true,
    )
    return null
  }
  if (claim.kind === 'replay') {
    res.setHeader('X-Idempotent-Replay', 'true')
    res.locals.outcome = 'replay'
    res.status(claim.status).json(claim.body)
    return null
  }
  return { key, hash }
}

/** 成功（含业务型 ok:false）落幂等记录，保证重复请求返回同一结果。 */
async function finishWrite(
  res: Response,
  scope: string,
  key: string,
  hash: string,
  status: number,
  body: unknown,
): Promise<void> {
  await completeIdem(scope, key, hash, status, body)
  res.status(status).json(body)
}

/** 超时保险：settle / keel 属慢调用，超时按 504 INTERNAL_TIMEOUT 返回。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`)
      ;(err as Error & { code?: string }).code = 'INTERNAL_TIMEOUT'
      reject(err)
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function isTimeout(err: unknown): boolean {
  return (err as Error & { code?: string })?.code === 'INTERNAL_TIMEOUT'
}

/**
 * 基础设施故障统一响应（F-3）：底层错误串可能含连接串 / 内部地址（Redis、RPC、DB），
 * 只写服务端日志，不回传给调用方；502/503/504 一律固定文案 + retryable。
 */
function failDependency(res: Response, err: unknown, scope: string): void {
  const detail = (err as Error)?.message ?? String(err)
  console.error(`[internal-payments] ${scope} failed: ${detail}`)
  if (isTimeout(err)) {
    fail(res, 504, 'INTERNAL_TIMEOUT', 'operation timed out; retry later', true)
    return
  }
  fail(res, 503, 'DEPENDENCY_UNAVAILABLE', 'dependency unavailable; retry later', true)
}

// ── POST /internal/v1/x402/quote ──────────────────────────────────────────
// 只读：报价缺失 / 链不支持等业务结论用 200 + { ok:false, code } 表达。

router.post('/x402/quote', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const agentId = readInt(body, 'agentId', 1)
  if (agentId === null) {
    fail(res, 400, 'INVALID_REQUEST', 'agentId must be a positive integer', false)
    return
  }
  const chain = readString(body, 'chain', 32)
  if (!chain) {
    fail(res, 400, 'INVALID_REQUEST', 'chain is required', false)
    return
  }

  try {
    const result = await quoteActora402(agentId, chain)
    if (result.ok) {
      res.locals.outcome = 'quoted'
      res.json({ ok: true, quote: toWireQuote(result.quote) })
      return
    }
    res.locals.outcome = result.code
    res.json({ ok: false, code: result.code, message: result.message, retryable: false })
  } catch (err) {
    failDependency(res, err, 'x402.quote')
  }
})

// ── POST /internal/v1/x402/challenge ──────────────────────────────────────

router.post('/x402/challenge', (req: Request, res: Response) => {
  const body = bodyOf(req)
  const quote = parseQuote(body.quote)
  if (!quote) {
    fail(res, 400, 'INVALID_REQUEST', 'quote is invalid', false)
    return
  }
  const resourceUrl = readString(body, 'resourceUrl', 2048)
  if (!resourceUrl) {
    fail(res, 400, 'INVALID_REQUEST', 'resourceUrl is required', false)
    return
  }

  res.locals.outcome = 'challenge'
  res.json({ challenge: actora402Challenge(quote, resourceUrl) })
})

// ── POST /internal/v1/x402/payment-tx ─────────────────────────────────────

router.post('/x402/payment-tx', (req: Request, res: Response) => {
  const body = bodyOf(req)
  if (!body.headers || typeof body.headers !== 'object' || Array.isArray(body.headers)) {
    fail(res, 400, 'INVALID_REQUEST', 'headers must be a JSON object', false)
    return
  }
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(body.headers as Record<string, unknown>)) {
    if (typeof value === 'string') headers[name.toLowerCase()] = value
  }

  res.locals.outcome = 'parsed'
  res.json({ txHash: paymentTxFromHeaders(headers) })
})

// ── POST /internal/v1/x402/keel-supports（纯函数）─────────────────────────

router.post('/x402/keel-supports', (req: Request, res: Response) => {
  const quote = parseQuote(bodyOf(req).quote)
  if (!quote) {
    fail(res, 400, 'INVALID_REQUEST', 'quote is invalid', false)
    return
  }
  res.locals.outcome = 'checked'
  res.json({ supported: keelGateSupports(quote) })
})

// ── POST /internal/v1/x402/keel-accepts（纯函数）──────────────────────────

router.post('/x402/keel-accepts', (req: Request, res: Response) => {
  const body = bodyOf(req)
  const amount = readString(body, 'amount', 80)
  if (!amount || !/^\d+$/.test(amount)) {
    fail(res, 400, 'INVALID_REQUEST', 'amount must be a decimal integer string', false)
    return
  }

  let ctx: Partial<KeelAcceptContext> | undefined
  if (body.ctx !== undefined && body.ctx !== null) {
    if (typeof body.ctx !== 'object' || Array.isArray(body.ctx)) {
      fail(res, 400, 'INVALID_REQUEST', 'ctx must be a JSON object', false)
      return
    }
    const raw = body.ctx as Record<string, unknown>
    const payTo = raw.payTo === undefined ? undefined : String(raw.payTo)
    const includeSolana =
      raw.includeSolana === undefined ? undefined : Boolean(raw.includeSolana)
    ctx = { ...(payTo ? { payTo } : {}), ...(includeSolana === undefined ? {} : { includeSolana }) }
  }

  res.locals.outcome = 'accepts'
  // 服务实现按 `ctx?.payTo ?? 平台默认` / `ctx?.includeSolana ?? 平台默认` 取值，
  // wire 层允许只传部分字段；此处断言以兼容较窄的 KeelAcceptContext 签名，
  // 运行时语义不变（缺省字段仍走平台配置）。
  res.json({ accepts: keelX402Accepts(amount, ctx as KeelAcceptContext | undefined) })
})

// ── POST /internal/v1/x402/settle（写，慢调用）────────────────────────────

router.post('/x402/settle', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const txHash = readString(body, 'txHash', 80)
  if (!txHash) {
    fail(res, 400, 'INVALID_REQUEST', 'txHash is required', false)
    return
  }
  const quote = parseQuote(body.quote)
  if (!quote) {
    fail(res, 400, 'INVALID_REQUEST', 'quote is invalid', false)
    return
  }

  const claim = await beginWrite(req, res, 'x402.settle')
  if (!claim) return

  try {
    const result = await withTimeout(
      settleActora402(txHash, quote),
      config.internalX402SettleTimeoutMs,
      'settleActora402',
    )
    if (result.ok) {
      res.locals.outcome = 'settled'
      await finishWrite(res, 'x402.settle', claim.key, claim.hash, 200, {
        ok: true,
        payer: result.payer,
        amount: result.amount.toString(),
        refId: result.refId,
      })
      return
    }
    // 业务失败（交易已用 / 金额不符 / 收款方未配置）不是基础设施故障：显式回码。
    res.locals.outcome = result.code
    await finishWrite(res, 'x402.settle', claim.key, claim.hash, 200, {
      ok: false,
      code: result.code,
      message: result.message,
      retryable: false,
    })
  } catch (err) {
    await releaseIdem('x402.settle', claim.key)
    failDependency(res, err, 'x402.settle')
  }
})

// ── POST /internal/v1/x402/keel-authorize（写，慢调用）────────────────────

router.post('/x402/keel-authorize', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const quote = parseQuote(body.quote)
  if (!quote) {
    fail(res, 400, 'INVALID_REQUEST', 'quote is invalid', false)
    return
  }
  const resourceUrl = readString(body, 'resourceUrl', 2048)
  if (!resourceUrl) {
    fail(res, 400, 'INVALID_REQUEST', 'resourceUrl is required', false)
    return
  }
  const synthetic = syntheticRequest(body.request)
  if (!synthetic) {
    fail(res, 400, 'INVALID_REQUEST', 'request must be { ip?, path?, headers? }', false)
    return
  }

  const claim = await beginWrite(req, res, 'x402.keel-authorize')
  if (!claim) return

  try {
    const outcome = await withTimeout(
      authorizeKeelAgentCall(synthetic, quote, resourceUrl),
      config.internalKeelAuthorizeTimeoutMs,
      'authorizeKeelAgentCall',
    )
    const action = outcome === null ? 'unsupported' : outcome.action
    res.locals.outcome = action
    // 只有真实放行（可能已结算记账）才落幂等：402 挑战 / 拒绝必须可重试，
    // 且付款后的重试 body 会变（多出付款凭据），不能触发 IDEMPOTENCY_MISMATCH。
    if (action !== 'pass') {
      await releaseIdem('x402.keel-authorize', claim.key)
      res.status(200).json(outcome)
      return
    }
    await finishWrite(res, 'x402.keel-authorize', claim.key, claim.hash, 200, outcome)
  } catch (err) {
    await releaseIdem('x402.keel-authorize', claim.key)
    failDependency(res, err, 'x402.keel-authorize')
  }
})

// ── POST /internal/v1/pay/access-or-pay（只读判定）────────────────────────

router.post('/pay/access-or-pay', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const subscriber = readString(body, 'subscriber', 128)
  if (!subscriber) {
    fail(res, 400, 'INVALID_REQUEST', 'subscriber is required', false)
    return
  }
  const agentId = readInt(body, 'agentId', 1)
  if (agentId === null) {
    fail(res, 400, 'INVALID_REQUEST', 'agentId must be a positive integer', false)
    return
  }

  let opts: { refId?: string; chain?: string } | undefined
  if (body.opts !== undefined && body.opts !== null) {
    if (typeof body.opts !== 'object' || Array.isArray(body.opts)) {
      fail(res, 400, 'INVALID_REQUEST', 'opts must be a JSON object', false)
      return
    }
    const raw = body.opts as Record<string, unknown>
    const refId = raw.refId === undefined ? undefined : String(raw.refId)
    const chain = raw.chain === undefined ? undefined : String(raw.chain)
    opts = { ...(refId ? { refId } : {}), ...(chain ? { chain } : {}) }
  }

  try {
    const result = await canAccessAgentOrPay(subscriber, agentId, opts)
    res.locals.outcome = result.allowed ? 'allowed' : (result.spendCode ?? 'denied')
    res.json(result)
  } catch (err) {
    failDependency(res, err, 'pay.access-or-pay')
  }
})

// ── POST /internal/v1/pay/a2a-payment-log（只读，fail-open）───────────────
// P6-2 G-2：按 taskId 回读 A2A 按次扣费明细。DB / 传输异常降级为 200 空数组
// （+ warn），避免审计日志读取拖垮 A2A 任务主流程。

router.post('/pay/a2a-payment-log', async (req: Request, res: Response) => {
  const taskId = readPositiveInt(bodyOf(req), 'taskId')
  if (taskId === null) {
    fail(res, 400, 'INVALID_REQUEST', 'taskId must be a positive integer', false)
    return
  }

  try {
    const payments = await a2aPaymentLogPort.loadPayments(taskId)
    res.locals.outcome = 'payments'
    res.json({ payments })
  } catch (err) {
    console.warn(
      `[internal-payments] pay.a2a-payment-log failed (task=${taskId}): ${(err as Error)?.message ?? String(err)}`,
    )
    res.locals.outcome = 'fail_open'
    res.json({ payments: [] })
  }
})

// ── POST /internal/v1/pay/a2a-delegation-access（只读）────────────────────
// P6-2 G-3：op=resolve-payer 返回 { payer, allowed, reason? }；
// op=assert-top-level 复用 resolvePayer + a2aTaskRef(taskId) 复现判定，
// 拒绝回 403 AGENT_ACCESS_DENIED，基础设施故障仍走 503（可区分）。

router.post('/pay/a2a-delegation-access', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const op = readString(body, 'op', 32)
  if (op !== 'resolve-payer' && op !== 'assert-top-level') {
    fail(res, 400, 'INVALID_REQUEST', "op must be 'resolve-payer' or 'assert-top-level'", false)
    return
  }
  const client = readString(body, 'client', 128)
  if (!client) {
    fail(res, 400, 'INVALID_REQUEST', 'client is required', false)
    return
  }
  const agentId = readInt(body, 'agentId', 1)
  if (agentId === null) {
    fail(res, 400, 'INVALID_REQUEST', 'agentId must be a positive integer', false)
    return
  }

  try {
    if (op === 'resolve-payer') {
      const refId = readString(body, 'refId', 200)
      if (!refId) {
        fail(res, 400, 'INVALID_REQUEST', 'refId is required for resolve-payer', false)
        return
      }
      const result = await delegationAccessPort.resolvePayer(client, agentId, refId)
      res.locals.outcome = result.allowed ? 'allowed' : 'denied'
      res.json(result)
      return
    }

    const taskId = readPositiveInt(body, 'taskId')
    if (taskId === null) {
      fail(res, 400, 'INVALID_REQUEST', 'taskId must be a positive integer', false)
      return
    }
    const result = await delegationAccessPort.resolvePayer(client, agentId, a2aTaskRef(taskId))
    if (result.allowed) {
      res.locals.outcome = 'allowed'
      res.json({ ok: true })
      return
    }
    res.locals.outcome = 'denied'
    fail(res, 403, 'AGENT_ACCESS_DENIED', result.reason ?? `No access to Agent #${agentId}`, false)
  } catch (err) {
    failDependency(res, err, 'pay.a2a-delegation-access')
  }
})

// ── POST /internal/v1/pay/settlement-get（只读）───────────────────────────
// P6-2 G-5：按 reference 读取结算单；未命中返回 200 + null。

router.post('/pay/settlement-get', async (req: Request, res: Response) => {
  const reference = readString(bodyOf(req), 'reference', 100)
  if (!reference) {
    fail(res, 400, 'INVALID_REQUEST', 'reference is required (max 100 chars)', false)
    return
  }

  try {
    const settlement = await paymentSettlementsPort.getSettlement(reference)
    res.locals.outcome = settlement ? 'found' : 'not_found'
    res.json({ settlement })
  } catch (err) {
    failDependency(res, err, 'pay.settlement-get')
  }
})

// ── POST /internal/v1/pay/bind-tenant-plan（写，幂等）────────────────────
// P6-2 G-4：按支付 ref 绑定租户套餐。resetQuota:true 会清零 quota_used，重复投递
// = 白送当日配额，故整条 required，键由 G5 显式以 `bind-plan:<reference>` 传入。
// tenant/plan 缺失 → 404；同键异体 → 409（beginWrite 已处理）。

router.post('/pay/bind-tenant-plan', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const subscriber = readString(body, 'subscriber', 128)
  if (!subscriber) {
    fail(res, 400, 'INVALID_REQUEST', 'subscriber is required', false)
    return
  }
  const planId = readString(body, 'planId', 128)
  if (!planId) {
    fail(res, 400, 'INVALID_REQUEST', 'planId is required', false)
    return
  }
  const reference = readString(body, 'reference', 200)
  if (!reference) {
    fail(res, 400, 'INVALID_REQUEST', 'reference is required', false)
    return
  }

  const claim = await beginWrite(req, res, 'pay.bind-tenant-plan')
  if (!claim) return

  try {
    const result = await paymentsBridgePort.bindTenantPlan({ subscriber, planId, reference })
    res.locals.outcome = 'bound'
    await finishWrite(res, 'pay.bind-tenant-plan', claim.key, claim.hash, 200, result)
  } catch (err) {
    await releaseIdem('pay.bind-tenant-plan', claim.key)
    const message = (err as Error)?.message ?? String(err)
    if (/not found|inactive/i.test(message)) {
      fail(res, 404, 'NOT_FOUND', message, false)
      return
    }
    failDependency(res, err, 'pay.bind-tenant-plan')
  }
})

// ── POST /internal/v1/quota/check（只读）──────────────────────────────────

router.post('/quota/check', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const tenantId = readString(body, 'tenantId', 64)
  if (!tenantId) {
    fail(res, 400, 'INVALID_REQUEST', 'tenantId is required', false)
    return
  }
  if (!body.limits || typeof body.limits !== 'object' || Array.isArray(body.limits)) {
    fail(res, 400, 'INVALID_REQUEST', 'limits must be { quotaDaily, quotaMonthly }', false)
    return
  }
  const limits = body.limits as Record<string, unknown>
  const quotaDaily = Number(limits.quotaDaily)
  const quotaMonthly = Number(limits.quotaMonthly)
  if (
    !Number.isFinite(quotaDaily) ||
    quotaDaily < 0 ||
    !Number.isFinite(quotaMonthly) ||
    quotaMonthly < 0
  ) {
    fail(res, 400, 'INVALID_REQUEST', 'quotaDaily/quotaMonthly must be non-negative numbers', false)
    return
  }

  try {
    const exceeded = await checkTenantQuota(tenantId, { quotaDaily, quotaMonthly })
    res.locals.outcome = exceeded ? exceeded.limitType : 'within_quota'
    res.json({ exceeded })
  } catch (err) {
    failDependency(res, err, 'quota.check')
  }
})

// ── POST /internal/v1/quota/usage（只读）──────────────────────────────────

router.post('/quota/usage', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const tenantId = readString(body, 'tenantId', 64)
  if (!tenantId) {
    fail(res, 400, 'INVALID_REQUEST', 'tenantId is required', false)
    return
  }
  const source = body.source === undefined ? 'redis' : body.source
  if (source !== 'redis' && source !== 'logs') {
    fail(res, 400, 'INVALID_REQUEST', "source must be 'redis' or 'logs'", false)
    return
  }

  try {
    const usage = source === 'logs' ? await readTenantUsage(tenantId) : await readQuotaUsage(tenantId)
    res.locals.outcome = 'usage'
    res.json({ daily: usage.daily, monthly: usage.monthly, source })
  } catch (err) {
    failDependency(res, err, 'quota.usage')
  }
})

// ── POST /internal/v1/quota/limits（只读）─────────────────────────────────

router.post('/quota/limits', async (req: Request, res: Response) => {
  const tenantId = readString(bodyOf(req), 'tenantId', 64)
  if (!tenantId) {
    fail(res, 400, 'INVALID_REQUEST', 'tenantId is required', false)
    return
  }

  try {
    const limits = await readTenantQuotaLimits(tenantId)
    res.locals.outcome = 'limits'
    res.json(limits)
  } catch (err) {
    failDependency(res, err, 'quota.limits')
  }
})

// ── POST /internal/v1/credits/bill（写，幂等）─────────────────────────────

router.post('/credits/bill', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const tenantId = readString(body, 'tenantId', 64)
  if (!tenantId) {
    fail(res, 400, 'INVALID_REQUEST', 'tenantId is required', false)
    return
  }
  const tokens = readPositiveInt(body, 'tokens')
  if (tokens === null) {
    fail(res, 400, 'INVALID_REQUEST', 'tokens must be a positive integer', false)
    return
  }

  const claim = await beginWrite(req, res, 'credits.bill')
  if (!claim) return

  try {
    await billPlatformTokens(tenantId, tokens)
    res.locals.outcome = 'billed'
    await finishWrite(res, 'credits.bill', claim.key, claim.hash, 200, { ok: true })
  } catch (err) {
    await releaseIdem('credits.bill', claim.key)
    failDependency(res, err, 'credits.bill')
  }
})

// ── POST /internal/v1/credits/consume-overflow（写，幂等）─────────────────

router.post('/credits/consume-overflow', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const tenantId = readString(body, 'tenantId', 64)
  if (!tenantId) {
    fail(res, 400, 'INVALID_REQUEST', 'tenantId is required', false)
    return
  }
  const overflow = readPositiveInt(body, 'overflow')
  if (overflow === null) {
    fail(res, 400, 'INVALID_REQUEST', 'overflow must be a positive integer', false)
    return
  }

  const claim = await beginWrite(req, res, 'credits.consume-overflow')
  if (!claim) return

  try {
    const consumed = await consumeTokenOverflow(tenantId, overflow)
    res.locals.outcome = 'consumed'
    await finishWrite(res, 'credits.consume-overflow', claim.key, claim.hash, 200, {
      consumed,
      requested: overflow,
    })
  } catch (err) {
    await releaseIdem('credits.consume-overflow', claim.key)
    failDependency(res, err, 'credits.consume-overflow')
  }
})

// ── POST /internal/v1/credits/monthly-limit（只读）────────────────────────

router.post('/credits/monthly-limit', async (req: Request, res: Response) => {
  const tenantId = readString(bodyOf(req), 'tenantId', 64)
  if (!tenantId) {
    fail(res, 400, 'INVALID_REQUEST', 'tenantId is required', false)
    return
  }

  try {
    const limit = await resolveMonthlyLimit(tenantId)
    res.locals.outcome = 'monthly_limit'
    res.json({ limit })
  } catch (err) {
    failDependency(res, err, 'credits.monthly-limit')
  }
})

export default router
