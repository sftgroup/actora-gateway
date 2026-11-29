// ---------------------------------------------------------------------------
// Actora Gateway — 开发者 Webhook（迁移 065）
// ---------------------------------------------------------------------------
// 平台只做「回执 / 声誉」的供给方：开发者订阅自己 agent 的事件，平台按
// `X-Actora-Signature: t=<ts>,v1=<hmac-sha256(secret, `${t}.${body}`)>` 签名投递。
//
// 约束：
//   * 订阅地址必须是 https（`http://localhost` 例外，便于本地联调），复用上架探活的
//     SSRF 检查（私网 / 回环一律拒绝）。
//   * secret 只在创建时返回一次，库里存明文（需要重签时要用；泄露即轮换 = 重建）。
//   * 投递失败按 30s → 2m → 10m 退避重试，4 次后置 failed；事件幂等靠
//     `uq_webhook_deliveries_event(endpoint_id, event, payload_hash)`。
// ---------------------------------------------------------------------------

import { createHash, createHmac, randomBytes, randomUUID } from 'crypto'
import { getPool } from '../lib/db'
import { log } from './chain-data-reader'
import { checkEndpointSafety } from '../shared/url-safety'
import { isPrimaryInstance } from '../lib/instance'
import type { WebhookDispatchPort } from '../shared/contracts'

/**
 * 支持的事件：
 *   receipt.created      回执签发（065）
 *   endpoint.down        端点探活失败（069 调度器识别，070 起对外投递）
 *   endpoint.recovered   端点由 failed 恢复 live
 *   order.grant_failed   订单已付款但额度/套餐发放失败（2026-11-16）
 *   x402.commit_failed   调用已放行但计次落账失败（2026-11-16）
 *   x402.loop_detected   同一调用方在窗口内异常高频结算（2026-11-16）
 * 默认只订阅 receipt.created —— 不擅自扩大开发者已同意的接收范围。
 */
export const WEBHOOK_EVENTS = [
  'receipt.created',
  'endpoint.down',
  'endpoint.recovered',
  'order.grant_failed',
  'x402.commit_failed',
  'x402.loop_detected',
] as const
export const DEFAULT_WEBHOOK_EVENTS = ['receipt.created'] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

const DELIVERY_TIMEOUT_MS = 5_000
const MAX_ATTEMPTS = 4
const RETRY_SCHEDULE_MS = [30_000, 120_000, 600_000]
const MAX_ENDPOINTS_PER_OWNER = 20
const FLUSH_INTERVAL_MS = 30_000

export interface WebhookEndpoint {
  id: string
  owner: string
  chain: string
  agentId: number | null
  url: string
  events: string[]
  active: boolean
  failureCount: number
  lastError: string
  lastSuccessAt: string | null
  createdAt: string
}

export interface CreateWebhookInput {
  owner: string
  url: string
  events?: string[]
  chain?: string
  agentId?: number | null
}

const ENDPOINT_COLUMNS = `id, owner, chain, agent_id, url, events, active,
  failure_count, last_error, last_success_at, created_at`

function mapEndpoint(row: Record<string, any>): WebhookEndpoint {
  return {
    id: row.id,
    owner: row.owner,
    chain: row.chain,
    agentId: row.agent_id === null || row.agent_id === undefined ? null : Number(row.agent_id),
    url: row.url,
    events: row.events ?? [],
    active: Boolean(row.active),
    failureCount: Number(row.failure_count ?? 0),
    lastError: row.last_error ?? '',
    lastSuccessAt: row.last_success_at ?? null,
    createdAt: row.created_at,
  }
}

/** HMAC-SHA256 事件签名（与 Stripe 同形的 `t=...,v1=...`）。 */
export function signPayload(secret: string, timestamp: number, body: string): string {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `t=${timestamp},v1=${v1}`
}

/** 载荷指纹：同一次事件对同一 endpoint 只投递一次。 */
export function payloadHashOf(payload: unknown): string {
  return '0x' + createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export async function listWebhookEndpoints(owner: string): Promise<WebhookEndpoint[]> {
  const { rows } = await getPool().query(
    `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints
      WHERE LOWER(owner) = LOWER($1)
      ORDER BY created_at DESC`,
    [owner],
  )
  return rows.map(mapEndpoint)
}

export type CreateWebhookResult =
  | { ok: true; endpoint: WebhookEndpoint; secret: string }
  | {
      ok: false
      code: 'INVALID_URL' | 'INVALID_EVENTS' | 'ENDPOINT_EXISTS' | 'TOO_MANY_ENDPOINTS'
      message: string
    }

export async function createWebhookEndpoint(input: CreateWebhookInput): Promise<CreateWebhookResult> {
  const owner = String(input.owner || '').trim()
  const url = String(input.url || '').trim()
  if (!owner) return { ok: false, code: 'INVALID_URL', message: 'owner is required' }

  const unsafe = checkEndpointSafety(url)
  if (unsafe) return { ok: false, code: 'INVALID_URL', message: unsafe }

  const requested = (input.events?.length ? input.events : [...DEFAULT_WEBHOOK_EVENTS]).map(String)
  const unknown = requested.filter((e) => !(WEBHOOK_EVENTS as readonly string[]).includes(e))
  if (unknown.length > 0) {
    return {
      ok: false,
      code: 'INVALID_EVENTS',
      message: `unknown event(s): ${unknown.join(', ')} (supported: ${WEBHOOK_EVENTS.join(', ')})`,
    }
  }

  const { rows: countRows } = await getPool().query(
    `SELECT COUNT(*)::int AS total FROM webhook_endpoints WHERE LOWER(owner) = LOWER($1) AND active`,
    [owner],
  )
  if (Number(countRows[0]?.total ?? 0) >= MAX_ENDPOINTS_PER_OWNER) {
    return { ok: false, code: 'TOO_MANY_ENDPOINTS', message: `at most ${MAX_ENDPOINTS_PER_OWNER} active endpoints` }
  }

  const secret = `whsec_${randomBytes(24).toString('hex')}`
  const { rows } = await getPool().query(
    `INSERT INTO webhook_endpoints (id, owner, chain, agent_id, url, secret, events)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (LOWER(owner), url) DO NOTHING
     RETURNING ${ENDPOINT_COLUMNS}`,
    [randomUUID(), owner, input.chain || '*', input.agentId ?? null, url, secret, requested],
  )
  if (!rows[0]) {
    return { ok: false, code: 'ENDPOINT_EXISTS', message: 'this url is already subscribed' }
  }
  return { ok: true, endpoint: mapEndpoint(rows[0]), secret }
}

export async function revokeWebhookEndpoint(owner: string, id: string): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE webhook_endpoints SET active = false, updated_at = NOW()
      WHERE id = $1 AND LOWER(owner) = LOWER($2) AND active`,
    [id, owner],
  )
  return (rowCount ?? 0) > 0
}

interface DueDelivery {
  id: string
  endpoint_id: string
  event: string
  payload: Record<string, unknown>
  attempts: number
  url: string
  secret: string
}

async function attemptDelivery(delivery: DueDelivery): Promise<void> {
  const body = JSON.stringify(delivery.payload)
  const timestamp = Math.floor(Date.now() / 1000)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Actora-Webhook/1',
    'X-Actora-Event': delivery.event,
    'X-Actora-Delivery': String(delivery.id),
    'X-Actora-Signature': signPayload(delivery.secret, timestamp, body),
  }

  let statusCode: number | null = null
  let error = ''
  try {
    const res = await fetch(delivery.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    })
    statusCode = res.status
    if (!res.ok) error = `HTTP ${res.status}`
    // 不关心响应体，但需要读完以释放连接。
    await res.text().catch(() => '')
  } catch (err) {
    error = (err as Error).message || 'delivery failed'
  }

  const pool = getPool()
  if (!error) {
    await pool.query(
      `UPDATE webhook_deliveries
          SET status = 'delivered', attempts = attempts + 1, last_status_code = $2,
              last_error = '', delivered_at = NOW(), next_retry_at = NULL, updated_at = NOW()
        WHERE id = $1`,
      [delivery.id, statusCode],
    )
    await pool.query(
      `UPDATE webhook_endpoints
          SET failure_count = 0, last_error = '', last_success_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [delivery.endpoint_id],
    )
    return
  }

  const attempts = delivery.attempts + 1
  const exhausted = attempts >= MAX_ATTEMPTS
  const nextRetry = exhausted ? null : new Date(Date.now() + RETRY_SCHEDULE_MS[attempts - 1])
  await pool.query(
    `UPDATE webhook_deliveries
        SET status = $2, attempts = $3, last_status_code = $4, last_error = $5,
            next_retry_at = $6, updated_at = NOW()
      WHERE id = $1`,
    [delivery.id, exhausted ? 'failed' : 'pending', attempts, statusCode, error, nextRetry],
  )
  await pool.query(
    `UPDATE webhook_endpoints
        SET failure_count = failure_count + 1, last_error = $2, updated_at = NOW()
      WHERE id = $1`,
    [delivery.endpoint_id, error.slice(0, 500)],
  )
}

export interface DispatchOptions {
  /** 只投递给该 owner 的订阅；为空则按事件 / 链 / agent 规则全局匹配。 */
  owner?: string
}

/**
 * 事件分发：按订阅规则（event / chain / agentId / owner）入队并立即尝试投递一次。
 * 幂等：同一 endpoint 收到同一载荷只会产生一条投递记录。
 */
export async function dispatchEvent(
  event: WebhookEvent | string,
  payload: Record<string, unknown>,
  options: DispatchOptions = {},
): Promise<number> {
  try {
    const chain = typeof payload.chain === 'string' ? payload.chain : ''
    const agentId = typeof payload.agentId === 'number' ? payload.agentId : null
    const owner = String(options.owner ?? '').trim()
    const { rows: endpoints } = await getPool().query(
      `SELECT id, owner, url, secret FROM webhook_endpoints
        WHERE active
          AND ($1 = ANY(events) OR '*' = ANY(events))
          AND (chain = '*' OR chain = $2)
          AND (agent_id IS NULL OR agent_id = $3)
          AND ($4 = '' OR LOWER(owner) = LOWER($4))`,
      [event, chain, agentId, owner],
    )
    if (endpoints.length === 0) return 0

    const hash = payloadHashOf(payload)
    let queued = 0
    for (const ep of endpoints) {
      const { rows } = await getPool().query(
        `INSERT INTO webhook_deliveries (endpoint_id, event, payload_hash, payload)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (endpoint_id, event, payload_hash) DO NOTHING
         RETURNING id`,
        [ep.id, event, hash, JSON.stringify(payload)],
      )
      const id = rows[0]?.id
      if (!id) continue
      queued += 1
      await attemptDelivery({
        id,
        endpoint_id: ep.id,
        event,
        payload,
        attempts: 0,
        url: ep.url,
        secret: ep.secret,
      })
    }
    return queued
  } catch (err) {
    log.warn(`dispatchEvent failed (${event}): ${(err as Error).message}`)
    return 0
  }
}

/** 重试到期的投递（由守护进程每 30s 调用一次）。 */
export async function flushDueDeliveries(limit = 20): Promise<number> {
  try {
    const { rows } = await getPool().query(
      `SELECT d.id, d.endpoint_id, d.event, d.payload, d.attempts, e.url, e.secret
         FROM webhook_deliveries d
         JOIN webhook_endpoints e ON e.id = d.endpoint_id
        WHERE d.status = 'pending' AND e.active
          AND (d.next_retry_at IS NULL OR d.next_retry_at <= NOW())
        ORDER BY d.id
        LIMIT $1`,
      [limit],
    )
    for (const row of rows as DueDelivery[]) await attemptDelivery(row)
    return rows.length
  } catch (err) {
    log.warn(`flushDueDeliveries failed: ${(err as Error).message}`)
    return 0
  }
}

let flushTimer: NodeJS.Timeout | null = null

export function startWebhookDispatcher(): void {
  if (flushTimer) return
  if (!isPrimaryInstance()) return
  flushTimer = setInterval(() => {
    void flushDueDeliveries()
  }, FLUSH_INTERVAL_MS)
  flushTimer.unref?.()
}

export function stopWebhookDispatcher(): void {
  if (flushTimer) clearInterval(flushTimer)
  flushTimer = null
}

// ── P3-3a A 段：端口实现对象（仅供组合根装配） ─────────────────────────────
// 签名已对齐契约（event: string / options?: { owner?: string } → Promise<number>），直引。
export const webhooksPort: WebhookDispatchPort = { dispatchEvent }
