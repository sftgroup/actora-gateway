// ---------------------------------------------------------------------------
// Actora Gateway — 统一告警出口（飞书自定义机器人 / 通用 Webhook）
// ---------------------------------------------------------------------------
// 所有平台预警都从这里发出：x402 结算、入金指标、Keel RPC 水位等。
// 通道可同时配置；任一通道失败只写日志，绝不影响主流程。
//
//   · 飞书：ALERT_FEISHU_WEBHOOK_URL（自定义机器人）；开启「签名校验」时
//     需要 ALERT_FEISHU_SECRET。
//   · 通用：ALERT_WEBHOOK_URL（兼容旧 X402_ALERT_WEBHOOK_URL），
//     POST { type, service, at, payload }。
//
// 同一 dedupeKey 在窗口内只推送一次（默认 5 分钟）。
// ---------------------------------------------------------------------------

import { createHmac } from 'node:crypto'
import { config } from '../config'
import { log } from './chain-data-reader'

export interface AlertOptions {
  dedupeKey?: string
  dedupeMs?: number
}

const DEFAULT_DEDUPE_MS = 5 * 60_000
const lastSent = new Map<string, number>()

function shouldSend(key: string, windowMs: number): boolean {
  const now = Date.now()
  const prev = lastSent.get(key) ?? 0
  if (now - prev < windowMs) return false
  lastSent.set(key, now)
  return true
}

/** 测试用：清空去重窗口。 */
export function resetAlertDedupe(): void {
  lastSent.clear()
}

/**
 * 飞书自定义机器人签名：
 * `base64(HMAC-SHA256(key = `${timestamp}\n${secret}`, data = ""))`。
 */
export function feishuSign(timestamp: number, secret: string): string {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
}

/** 构造飞书文本消息体；secret 非空时附带 timestamp + sign。 */
export function buildFeishuBody(
  type: string,
  payload: Record<string, unknown>,
  secret: string,
  at: Date = new Date(),
): Record<string, unknown> {
  const text = `[Actora 告警] ${type}\n${at.toISOString()}\n${JSON.stringify(payload, null, 2)}`
  const body: Record<string, unknown> = {
    msg_type: 'text',
    content: { text },
  }
  if (secret) {
    const timestamp = Math.floor(at.getTime() / 1000)
    body.timestamp = String(timestamp)
    body.sign = feishuSign(timestamp, secret)
  }
  return body
}

async function postJson(url: string, body: unknown, checkFeishuCode = false): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    // 飞书自定义机器人签名错误等业务失败仍返回 200，需要看响应体 code。
    if (!checkFeishuCode || typeof res.text !== 'function') return
    const text = await res.text().catch(() => '')
    if (!text) return
    try {
      const parsed = JSON.parse(text) as {
        code?: number
        msg?: string
        StatusCode?: number
        StatusMessage?: string
      }
      const code = typeof parsed.code === 'number' ? parsed.code : parsed.StatusCode
      if (typeof code === 'number' && code !== 0) {
        throw new Error(`code ${code}: ${parsed.msg ?? parsed.StatusMessage ?? ''}`)
      }
    } catch (err) {
      if (err instanceof SyntaxError) return
      throw err
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 发送一条平台告警；永不抛错。
 * 未配置任何通道时只写结构化日志（`alert: <type> ...`）。
 */
export async function sendAlert(
  type: string,
  payload: Record<string, unknown>,
  options: AlertOptions = {},
): Promise<void> {
  const key = options.dedupeKey ?? type
  const configured = options.dedupeMs ?? config.alertDedupeMs
  const windowMs =
    Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_DEDUPE_MS
  if (!shouldSend(key, windowMs)) return

  log.warn(`alert: ${type} ${JSON.stringify(payload)}`)

  const feishuUrl = config.alertFeishuWebhookUrl
  const genericUrl = config.alertWebhookUrl || config.x402AlertWebhookUrl
  if (!feishuUrl && !genericUrl) return

  const at = new Date()
  const tasks: Promise<void>[] = []

  if (feishuUrl) {
    tasks.push(
      postJson(
        feishuUrl,
        buildFeishuBody(type, payload, config.alertFeishuSecret, at),
        true,
      ).catch((err) => {
        log.warn(`alert: 飞书推送失败 (${type}): ${(err as Error).message}`)
      }),
    )
  }

  if (genericUrl) {
    tasks.push(
      postJson(genericUrl, {
        type,
        service: 'actora-gateway',
        at: at.toISOString(),
        payload,
      }).catch((err) => {
        log.warn(`alert: webhook 推送失败 (${type}): ${(err as Error).message}`)
      }),
    )
  }

  await Promise.all(tasks)
}
