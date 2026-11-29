// ---------------------------------------------------------------------------
// Actora Gateway — G2 内部契约：统一判权（/internal/v1/agent-authorization）
// ---------------------------------------------------------------------------
// P6-2 G-1：G3（agent-runs）经此端点做「能否调用该 agent」的权威判定，替代
// 进程内直调。写语义（判定 + 一次性付款要求），幂等键由调用方以 refId 传入。
//
//   POST /internal/v1/agent-authorization
//     body = { subject, agentId, opts?: { allowPay?, chain?, refId? } }
//     → data = AgentCallAuthorizationLite（C5，原样透传）
//
// 约束：
//   · allowPay === true 时必须带 refId（否则同一判定无法安全重试）→ 400；
//   · 业务码（402/403/409）只写在 data.status 里，HTTP 仍 200——无权限是权威结论，
//     不是传输错误；调用方按 data.status 自行分支；
//   · 参数错 400 INVALID_REQUEST；下游失败 503 DEPENDENCY_UNAVAILABLE。
//
// 成功返回 G1 信封 { ok, data, error: null, etag, updatedAt }；etag 为缓存预留。
// 鉴权逐路由挂 internalGuard（本 router 挂在 /internal/v1 整前缀，不能 use）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { createHash } from 'node:crypto'
import { internalError, internalGuard } from './internal-guard'
import { agentAuthorizationPort } from '../shared/contracts'

const router = Router()

class InvalidArgument extends Error {}

function etagFor(data: unknown): string {
  const payload = JSON.stringify(data) ?? 'null'
  return `"${createHash('sha256').update(payload).digest('hex')}"`
}

function sendOk(res: Response, data: unknown): void {
  const etag = etagFor(data)
  res.setHeader('ETag', etag)
  res.setHeader('Cache-Control', 'no-store')
  res.status(200).json({ ok: true, data, error: null, etag, updatedAt: null })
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

function optBool(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new InvalidArgument(`${key} must be a boolean`)
  return value
}

// ── POST /internal/v1/agent-authorization ─────────────────────────────────

async function handleAgentAuthorization(req: Request, res: Response): Promise<void> {
  try {
    const body = bodyOf(req)
    const subject = reqStr(body, 'subject')
    const agentId = reqInt(body, 'agentId')

    const rawOpts = body.opts
    if (rawOpts !== undefined && (typeof rawOpts !== 'object' || rawOpts === null || Array.isArray(rawOpts))) {
      throw new InvalidArgument('opts must be an object')
    }
    const o = (rawOpts ?? {}) as Record<string, unknown>
    const allowPay = optBool(o, 'allowPay')
    const chain = optStr(o, 'chain')
    const refId = optStr(o, 'refId')

    // allowPay 判定会产生一次性付款要求，必须能以 refId 安全重试。
    if (allowPay === true && !refId) {
      throw new InvalidArgument('refId is required when allowPay is true')
    }

    const auth = await agentAuthorizationPort().authorize(subject, agentId, { allowPay, chain, refId })
    sendOk(res, auth)
  } catch (err) {
    handleFailure(res, err)
  }
}

router.post('/agent-authorization', internalGuard, handleAgentAuthorization)

export default router
