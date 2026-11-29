// ---------------------------------------------------------------------------
// Actora Gateway — 开发者 Webhook 订阅（迁移 065）
// ---------------------------------------------------------------------------
// 全部接口按 token owner（tenant.walletAddress）隔离；secret 只在创建时返回一次。
// 事件：`receipt.created`（回执签发）/ `endpoint.down` / `endpoint.recovered`
// （端点探活状态翻转，070）/ `order.grant_failed` / `x402.commit_failed` /
// `x402.loop_detected`（用户级告警，2026-11-16）；默认只订阅 `receipt.created`。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import {
  createWebhookEndpoint,
  listWebhookEndpoints,
  revokeWebhookEndpoint,
} from '../services/webhooks'

const router = Router()

// POST /api/v1/webhooks — 创建订阅（返回一次性 secret）
router.post('/', async (req: Request, res: Response) => {
  const owner = req.tenant?.walletAddress
  if (!owner) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
  }

  const { url, events, chain, agentId } = (req.body || {}) as {
    url?: unknown
    events?: unknown
    chain?: unknown
    agentId?: unknown
  }
  if (typeof url !== 'string' || !url.trim()) {
    return res.status(400).json({ error: 'url is required', code: 'INVALID_URL' })
  }
  if (events !== undefined && (!Array.isArray(events) || events.some((e) => typeof e !== 'string'))) {
    return res.status(400).json({ error: 'events must be a string array', code: 'INVALID_EVENTS' })
  }

  const result = await createWebhookEndpoint({
    owner,
    url,
    events: events as string[] | undefined,
    chain: typeof chain === 'string' ? chain : undefined,
    agentId: agentId === undefined || agentId === null ? null : Number(agentId),
  })

  if (!result.ok) {
    const status = result.code === 'ENDPOINT_EXISTS' ? 409 : 400
    return res.status(status).json({ error: result.message, code: result.code })
  }

  res.status(201).json({
    endpoint: result.endpoint,
    secret: result.secret,
    note: 'secret 只返回一次，请立即保存；验签方式见 X-Actora-Signature（t=...,v1=...）',
  })
})

// GET /api/v1/webhooks — 列出自己的订阅（不含 secret）
router.get('/', async (req: Request, res: Response) => {
  const owner = req.tenant?.walletAddress
  if (!owner) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
  }
  res.json({ endpoints: await listWebhookEndpoints(owner) })
})

// DELETE /api/v1/webhooks/:id — 撤销（软删，active=false）
router.delete('/:id', async (req: Request, res: Response) => {
  const owner = req.tenant?.walletAddress
  if (!owner) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
  }
  const revoked = await revokeWebhookEndpoint(owner, req.params.id)
  if (!revoked) {
    return res.status(404).json({ error: 'Webhook endpoint not found', code: 'ENDPOINT_NOT_FOUND' })
  }
  res.json({ ok: true })
})

export default router
