// Actora Gateway — GET /api/v1/chain/check-subscription 的中心化分支回归。
// 背景：中心化 Agent（负 ID）没有链上合约，前端对话页会按 URL 带 chain=central，
// 旧实现被 resolveChain 判为未知链直接 400，前端「非 2xx 即未订阅」→ 已订阅用户
// 永远进不去对话页。现在 central 归一化为默认链，判定走链下 fiat/x402 分支。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const hasAccessMock = vi.hoisted(() => vi.fn())
const isConfiguredMock = vi.hoisted(() => vi.fn(() => true))

vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: { isChainConfigured: isConfiguredMock },
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('../src/services/subscription-access', () => ({
  hasSubscriptionAccess: hasAccessMock,
}))

vi.mock('../src/services/chain-config', () => ({
  normalizeChain: (value: unknown, fallback: string) => {
    const raw = String(value ?? '').trim().toLowerCase()
    if (!raw) return fallback
    return ['bsc', 'ethereum', 'base', 'sepolia'].includes(raw) ? raw : null
  },
}))

vi.mock('../src/middleware/error-handler', () => ({
  BadRequestError: class BadRequestError extends Error {},
}))

import chainRouter from '../src/routes/chain'

const app = express()
app.use(express.json())
app.use('/api/v1/chain', chainRouter)
// 生产由统一错误中间件把 BadRequestError 映射为 400，这里等价简化。
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(400).json({ error: err.message })
})

const SUBSCRIBER = '0x23c1c358861f7c59ecd5c25eb7f9c86102578a6b'

describe('GET /chain/check-subscription', () => {
  beforeEach(() => {
    hasAccessMock.mockReset()
    isConfiguredMock.mockReturnValue(true)
  })

  it('chain=central → 200，按默认链（bsc）判定，不再 400', async () => {
    hasAccessMock.mockResolvedValue(true)
    const res = await request(app)
      .get('/api/v1/chain/check-subscription')
      .query({ chain: 'central', subscriber: SUBSCRIBER, agentId: -2 })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ chain: 'bsc', agentId: -2, active: true })
    expect(hasAccessMock).toHaveBeenCalledWith(SUBSCRIBER, -2, 'bsc')
  })

  it('chain=central 且确实无订阅 → active=false（不被误判为已订阅）', async () => {
    hasAccessMock.mockResolvedValue(false)
    const res = await request(app)
      .get('/api/v1/chain/check-subscription')
      .query({ chain: 'central', subscriber: SUBSCRIBER, agentId: -2 })

    expect(res.status).toBe(200)
    expect(res.body.active).toBe(false)
  })

  it('显式链仍按该链判定', async () => {
    hasAccessMock.mockResolvedValue(false)
    const res = await request(app)
      .get('/api/v1/chain/check-subscription')
      .query({ chain: 'base', subscriber: SUBSCRIBER, agentId: 1123065 })

    expect(res.status).toBe(200)
    expect(res.body.chain).toBe('base')
    expect(hasAccessMock).toHaveBeenCalledWith(SUBSCRIBER, 1123065, 'base')
  })

  it('真正的未知链仍然 400', async () => {
    const res = await request(app)
      .get('/api/v1/chain/check-subscription')
      .query({ chain: 'solana', subscriber: SUBSCRIBER, agentId: 1 })

    expect(res.status).toBe(400)
    expect(hasAccessMock).not.toHaveBeenCalled()
  })

  it('缺参数仍然 400', async () => {
    const res = await request(app)
      .get('/api/v1/chain/check-subscription')
      .query({ chain: 'central', subscriber: '' })

    expect(res.status).toBe(400)
  })
})
