// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1 通用门禁与错误响应
// ---------------------------------------------------------------------------
// 契约见 docs/INTERNAL_API.md：
//   · X-Internal-Token（INTERNAL_API_TOKEN，缺省回退 ORCHESTRATE_TOKEN）常量时间比较；
//   · X-Request-Id 回写（调用方未带时生成 UUIDv4），用于跨单元串联；
//   · 统一错误体 { error: { code, message, requestId, retryable } }。
// 令牌原文不得出现在日志与响应中。
// ---------------------------------------------------------------------------

import { randomUUID, timingSafeEqual } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { config } from '../config'

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** 接受的令牌：按对签发的 INTERNAL_API_TOKEN 优先；未配置时兼容存量内部令牌。 */
function acceptedTokens(): string[] {
  return [
    config.internalApiToken,
    config.orchestrateToken,
    config.conversationServiceToken,
  ].filter((t): t is string => typeof t === 'string' && t.length > 0)
}

export function requestIdOf(res: Response): string {
  return String(res.locals.requestId ?? '')
}

export function internalError(
  res: Response,
  status: number,
  code: string,
  message: string,
  retryable: boolean,
): void {
  res.status(status).json({
    error: {
      code,
      message,
      requestId: requestIdOf(res),
      retryable,
    },
  })
}

/** 内部端点统一门禁：校验 X-Internal-Token，并固定 X-Request-Id。 */
export function internalGuard(req: Request, res: Response, next: NextFunction): void {
  const requestId = String(req.headers['x-request-id'] || '').trim() || randomUUID()
  res.locals.requestId = requestId
  res.setHeader('X-Request-Id', requestId)

  const token = String(req.headers['x-internal-token'] || '')
  if (!token) {
    internalError(res, 401, 'INTERNAL_AUTH_MISSING', 'missing X-Internal-Token', false)
    return
  }

  const expected = acceptedTokens()
  if (expected.length === 0 || !expected.some((t) => tokenMatches(token, t))) {
    internalError(res, 401, 'INTERNAL_AUTH_INVALID', 'invalid internal token', false)
    return
  }

  next()
}
