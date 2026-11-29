// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/llm（G3 内部契约）
// ---------------------------------------------------------------------------
// 目的：让 U3 通过 HTTP 复用 G3 的 LLM 解析逻辑，而不是复制一份判定。
//
// 端点（POST + JSON，挂载于 /internal/v1/llm）：
//   /resolve    services/agent-llm.resolveAgentLlm(agentId, chain)
//   /daily-cap  services/agent-llm.checkAgentPlatformDailyCap(agentId, limit)
//   /owner-key  services/agent-owner-llm：按 fn 选择
//                 · hasDefaultLlmKey(owner)
//                 · resolveAgentOwnerLlmKey(agentId, chain)
//
// 契约：
//   · 成功返回函数原始结果（与函数签名 1:1），失败走 G1 统一错误体；
//   · 只读、无副作用（不写表、不缓存）；
//   · 额度口径归 G4：这里只回答「解析到什么」与「日上限是否已用满」，
//     不做配额扣减或准入判定。
//
// 鉴权：X-Internal-Token + X-Request-Id，见 routes/internal-guard.ts。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { internalError, internalGuard } from './internal-guard'
import {
  checkAgentPlatformDailyCap,
  resolveAgentLlm,
} from '../services/agent-llm'
import {
  hasDefaultLlmKey,
  resolveAgentOwnerLlmKey,
} from '../services/agent-owner-llm'

const router = Router()
router.use(internalGuard)

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}
}

/** agentId 允许负数（central Agent），但必须是安全整数。 */
function readAgentId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

/**
 * chain 只做「非空字符串」校验：负数 agentId 由服务内部改写为 'central'，
 * 因此这里不能把 'central' 判成非法值。
 */
function readChain(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const chain = value.trim()
  if (!chain || chain.length > 32) return null
  return chain
}

// POST /internal/v1/llm/resolve — { agentId, chain }
router.post('/resolve', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const agentId = readAgentId(body.agentId)
  if (agentId === null) {
    internalError(res, 400, 'INVALID_REQUEST', 'agentId must be an integer', false)
    return
  }
  const chain = readChain(body.chain)
  if (chain === null) {
    internalError(res, 400, 'INVALID_REQUEST', 'chain must be a non-empty string', false)
    return
  }

  try {
    res.json(await resolveAgentLlm(agentId, chain))
  } catch (err) {
    console.warn(`[internal-llm] resolve failed: ${(err as Error).message}`)
    internalError(res, 500, 'INTERNAL_ERROR', 'unexpected llm resolve failure', true)
  }
})

// POST /internal/v1/llm/daily-cap — { agentId, limit }
router.post('/daily-cap', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const agentId = readAgentId(body.agentId)
  if (agentId === null) {
    internalError(res, 400, 'INVALID_REQUEST', 'agentId must be an integer', false)
    return
  }
  const limit = Number(body.limit)
  if (!Number.isFinite(limit)) {
    internalError(res, 400, 'INVALID_REQUEST', 'limit must be a finite number', false)
    return
  }

  try {
    // limit <= 0 表示不设上限，服务返回 null（放行）。
    res.json(await checkAgentPlatformDailyCap(agentId, limit))
  } catch (err) {
    console.warn(`[internal-llm] daily-cap failed: ${(err as Error).message}`)
    internalError(res, 500, 'INTERNAL_ERROR', 'unexpected daily-cap failure', true)
  }
})

// POST /internal/v1/llm/owner-key
//   { fn: 'hasDefaultLlmKey', owner }
//   { fn: 'resolveAgentOwnerLlmKey', agentId, chain }   （也接受 args 包裹）
router.post('/owner-key', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const fn = body.fn
  const args =
    body.args && typeof body.args === 'object' && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : body

  try {
    if (fn === 'hasDefaultLlmKey') {
      const owner = args.owner
      if (owner !== undefined && owner !== null && typeof owner !== 'string') {
        internalError(res, 400, 'INVALID_REQUEST', 'owner must be a string or null', false)
        return
      }
      res.json(await hasDefaultLlmKey((owner as string | null | undefined) ?? undefined))
      return
    }

    if (fn === 'resolveAgentOwnerLlmKey') {
      const agentId = readAgentId(args.agentId)
      if (agentId === null) {
        internalError(res, 400, 'INVALID_REQUEST', 'agentId must be an integer', false)
        return
      }
      const chain = readChain(args.chain)
      if (chain === null) {
        internalError(res, 400, 'INVALID_REQUEST', 'chain must be a non-empty string', false)
        return
      }
      // null = 无可用默认 BYOK（调用方必须按 guest 不可执行处理）。
      res.json(await resolveAgentOwnerLlmKey(agentId, chain))
      return
    }

    internalError(
      res,
      400,
      'INVALID_REQUEST',
      'fn must be hasDefaultLlmKey or resolveAgentOwnerLlmKey',
      false,
    )
  } catch (err) {
    console.warn(`[internal-llm] owner-key failed: ${(err as Error).message}`)
    internalError(res, 500, 'INTERNAL_ERROR', 'unexpected owner-key failure', true)
  }
})

export default router
