// ---------------------------------------------------------------------------
// Actora Gateway — 用户级告警投递（2026-11-16）
// ---------------------------------------------------------------------------
// 平台运维告警统一走 services/alert-channel.ts（飞书 / 平台 Webhook）；
// 用户需要自己知道的告警走这里：按 tenantId 找到该租户在「Webhook 订阅」里
// 配置的回调地址，用与回执同一套签名 / 重试 / 幂等机制投递。
//
//   · 只投递给该 tenant 自己的订阅（dispatchEvent 的 owner 过滤），不广播；
//   · 与平台告警一样「尽力而为」，任何失败只写日志；
//   · 5 分钟去重窗口按 `owner + dedupeKey` 计算，避免同一异常刷屏。
//
// 当前用户级事件：order.grant_failed / x402.commit_failed / x402.loop_detected。
// 事件白名单见 services/webhooks.ts 的 WEBHOOK_EVENTS。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { createPgReadPorts, type ReadPorts } from '../shared/contracts/adapters'
import { log } from './chain-data-reader'
import type { TenantAlertsPort } from '../shared/contracts'
import { dispatchEvent, type WebhookEvent } from './webhooks'

export const USER_ALERT_EVENTS = [
  'order.grant_failed',
  'x402.commit_failed',
  'x402.loop_detected',
] as const
export type UserAlertEvent = (typeof USER_ALERT_EVENTS)[number]

const DEDUPE_MS = 5 * 60_000
const lastSent = new Map<string, number>()

// 租户信息经 G1 的 TenantReadPort 只读访问，不直接查 tenants 表（ownership R2）。
let tenantRead: ReadPorts['tenants'] | null = null
function tenants(): ReadPorts['tenants'] {
  if (!tenantRead) tenantRead = createPgReadPorts(getPool()).tenants
  return tenantRead
}

/** 测试用：清空去重窗口。 */
export function resetUserAlertDedupe(): void {
  lastSent.clear()
}

function shouldSend(key: string): boolean {
  const now = Date.now()
  const prev = lastSent.get(key) ?? 0
  if (now - prev < DEDUPE_MS) return false
  lastSent.set(key, now)
  return true
}

async function deliver(
  owner: string,
  event: UserAlertEvent,
  payload: Record<string, unknown>,
  dedupeKey: string,
): Promise<void> {
  const key = `${owner.toLowerCase()}:${dedupeKey}`
  if (!shouldSend(key)) return
  await dispatchEvent(event as WebhookEvent, payload, { owner })
}

/**
 * 按 tenantId 投递用户级事件；找不到租户 / 未配置订阅时静默跳过。
 * @param dedupeKey 去重键（默认事件名）；同一 owner 同一键 5 分钟内只推一次。
 */
export async function notifyTenant(
  tenantId: string | null | undefined,
  event: UserAlertEvent,
  payload: Record<string, unknown>,
  dedupeKey: string = event,
): Promise<void> {
  const id = String(tenantId ?? '').trim()
  if (!id) return
  try {
    const tenant = await tenants().findById(id)
    const owner = String(tenant?.walletAddress ?? '').trim()
    if (!owner) return
    await deliver(owner, event, { ...payload, tenantId: id }, dedupeKey)
  } catch (err) {
    log.warn(`user alert failed (${event}, tenant=${id}): ${(err as Error).message}`)
  }
}

// ── P3-3a A 段：端口实现对象（仅供组合根装配） ─────────────────────────────
// dedupeKey 原样透传；调用方不传时由 notifyTenant 默认值（= 事件名）生效，
// 不自造去重键、不新增 try/catch（内部已有）。
export const tenantAlertsPort: TenantAlertsPort = {
  notifyTenant: (tenantId, event, payload, dedupeKey) =>
    notifyTenant(tenantId, event, payload, dedupeKey),
}
