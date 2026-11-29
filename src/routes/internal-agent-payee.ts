// ---------------------------------------------------------------------------
// Actora Gateway — G2 内部契约：收款地址解析（/internal/v1）
// ---------------------------------------------------------------------------
// P6-1c（2026-11-29）：G2↔G4 拆分后，G4 进程不再同进程调用 resolveAgentPayee，
// 改走本端点（钱路径：打款前必须拿到最新收款地址，不加副本）。
//
//   POST /internal/v1/agent-payee/payee   body { agentId, chain }
//     → { ok, data: AgentPayee | null, error: null }
//
// 只读：未配置返回 null（调用方须据此拒绝收费），可安全重试。
// 鉴权：X-Internal-Token + X-Request-Id（routes/internal-guard.ts）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { internalError, internalGuard } from './internal-guard'
import { agentPayeePort } from '../services/agent-payout'

const router = Router()

class InvalidArgument extends Error {}

function sendOk(res: Response, data: unknown): void {
  res.setHeader('Cache-Control', 'no-store')
  res.status(200).json({ ok: true, data, error: null })
}

function handleFailure(res: Response, err: unknown): void {
  if (err instanceof InvalidArgument) {
    internalError(res, 400, 'INVALID_REQUEST', err.message, false)
    return
  }
  const message = err instanceof Error ? err.message : String(err)
  internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', message, true)
}

async function handlePayee(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new InvalidArgument('body must be an object')
    }
    const { agentId, chain } = body as Record<string, unknown>
    // 自营（central）agent 用负 ID，允许任意整数；链上 agent 用正 ID。
    if (typeof agentId !== 'number' || !Number.isInteger(agentId)) {
      throw new InvalidArgument('agentId must be an integer')
    }
    if (typeof chain !== 'string' || !chain) {
      throw new InvalidArgument('chain must be a non-empty string')
    }

    const payee = await agentPayeePort.payee(agentId, chain)
    sendOk(res, payee)
  } catch (err) {
    handleFailure(res, err)
  }
}

router.post('/agent-payee/payee', internalGuard, handlePayee)

export default router
