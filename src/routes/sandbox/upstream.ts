import { Response } from 'express'
import type { SandboxMcpReply } from '../../services/sandbox-probe'

export function upstreamFail(res: Response, reply: SandboxMcpReply): void {
  const status =
    reply.errorCode === 'connect_failed'
      ? 504
      : reply.errorCode === 'http_error' || reply.errorCode === 'not_mcp'
        ? 502
        : 400
  res.status(status).json({
    error: reply.errorCode ?? 'UPSTREAM_ERROR',
    message: reply.errorDetail ?? 'upstream request failed',
    upstreamStatus: reply.status ?? null,
  })
}
