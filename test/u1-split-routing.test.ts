// ---------------------------------------------------------------------------
// 壳层（gateway/src/index.ts）U1_SPLIT 分流
// ---------------------------------------------------------------------------
// P6-1c 补缺：U1_SPLIT=1（g2/g4 独立进程）时，G4 公开/admin/内部前缀必须改走
// actora-g4 (:3094)，G2 前缀仍走 actora-u1 (:3091，拆分后即 actora-g2)。
//
// 两部分：
//   1. 静态断言：直接解析真实 index.ts，锁定每个 G4 前缀挂到 g4Target、每个 G2
//      前缀挂到 u1Proxy（防止日后被改回 u1Proxy 而悄悄 404）；
//   2. 行为断言：起 g2/g4 两个上游，按同一前缀表复刻挂载，验证拆分时请求确实
//      落到正确上游且保留原始路径。
// ---------------------------------------------------------------------------

import express from 'express'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { createU1Proxy } from '../src/proxy/u3-proxy'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const INDEX_SOURCE = fs.readFileSync(path.join(HERE, '..', 'src', 'index.ts'), 'utf8')

// G4（支付与计费）：拆分时 → actora-g4(:3094)，未拆分 → actora-u1(:3091)。
const G4_MOUNTS = [
  '/api/v1/admin/revenue',
  '/api/v1/admin/payments',
  '/api/v1/admin/channels',
  '/api/v1/admin/deposits',
  '/api/v1/admin/entitlements',
  '/api/v1/channel',
  '/api/v1/fiat',
  '/api/v1/x402',
  '/api/v1/payment',
  '/api/v1/payments',
  '/api/v1/packs',
  '/api/v1/claims',
  '/api/v1/internal/quota-check',
  '/internal/v1/x402',
  '/internal/v1/pay',
  '/internal/v1/quota',
  '/internal/v1/credits',
  '/bundler',
]

// G2（Agent 身份与市场）：始终 → actora-u1(:3091)，拆分后即 actora-g2。
const G2_MOUNTS = [
  '/mcp/agent',
  '/api/v1/agents',
  '/api/v1/sandbox',
  '/api/v1/trial',
  '/api/v1/agents-sync',
  '/api/v1/skills',
  '/api/v1/agent-claims',
  '/api/v1/agent-listings',
  '/api/v1/internal/orchestrate',
  '/internal/v1/agent-access',
  '/internal/v1/subscription-access',
  '/internal/v1/free-agent',
  '/internal/v1/agents',
  '/internal/v1/claim-codes',
]

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

describe('index.ts 壳层 G4/G2 前缀绑定（静态）', () => {
  it('g4Target 由 U1_SPLIT 决定：拆分 → g4Proxy(:3094)，未拆分 → u1Proxy(:3091)', () => {
    expect(INDEX_SOURCE).toMatch(/const g4Target = config\.u1Split \? g4Proxy : u1Proxy/)
    // g4Proxy 指向 G4_PROXY_URL（默认 :3094）；u1Proxy 指向 U1_PROXY_URL（默认 :3091）。
    expect(INDEX_SOURCE).toMatch(/target:\s*config\.g4ProxyUrl/)
    expect(INDEX_SOURCE).toMatch(/target:\s*config\.u1ProxyUrl/)
  })

  it.each(G4_MOUNTS)('G4 前缀 %s 挂到 g4Target（不再直连 u1Proxy）', (prefix) => {
    expect(INDEX_SOURCE).toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', g4Target\\)`))
    expect(INDEX_SOURCE).not.toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', u1Proxy\\)`))
  })

  it.each(G2_MOUNTS)('G2 前缀 %s 仍挂 u1Proxy', (prefix) => {
    expect(INDEX_SOURCE).toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', u1Proxy\\)`))
  })
})

interface Rec {
  path?: string
}

function startUpstream(label: string) {
  const rec: Rec = {}
  const server = http.createServer((req, res) => {
    rec.path = req.url
    res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': label })
    res.end(JSON.stringify({ upstream: label, path: req.url }))
  })
  return { server, rec }
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

const servers: http.Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

describe('U1_SPLIT=1 壳层分流（行为）', () => {
  it('G4 前缀 → g4(:3094)，G2 前缀 → g2(:3091)，并保留原始路径', async () => {
    const g2 = startUpstream('g2')
    const g4 = startUpstream('g4')
    servers.push(g2.server, g4.server)
    const g2Port = await listen(g2.server)
    const g4Port = await listen(g4.server)

    // 复刻 index.ts：u1Proxy→:3091（拆分后即 g2），g4Proxy→:3094，拆分时 g4Target=g4Proxy。
    const u1Proxy = createU1Proxy({ target: `http://127.0.0.1:${g2Port}` })
    const g4Proxy = createU1Proxy({ target: `http://127.0.0.1:${g4Port}` })
    const g4Target = g4Proxy // U1_SPLIT=1

    const app = express()
    app.use(express.json())
    for (const p of G4_MOUNTS) app.use(p, g4Target)
    for (const p of G2_MOUNTS) app.use(p, u1Proxy)

    const g4Hits = [
      '/api/v1/payments/intents',
      '/api/v1/x402/quote',
      '/api/v1/admin/deposits',
      '/api/v1/internal/quota-check',
      '/internal/v1/quota/limits',
      '/bundler',
    ]
    for (const p of g4Hits) {
      const res = await request(app).get(p)
      expect(res.headers['x-upstream'], p).toBe('g4')
      expect(res.body.path, p).toBe(p)
    }

    const g2Hits = [
      '/api/v1/agents/1',
      '/api/v1/skills',
      '/api/v1/internal/orchestrate/list',
      '/internal/v1/agent-access',
    ]
    for (const p of g2Hits) {
      const res = await request(app).get(p)
      expect(res.headers['x-upstream'], p).toBe('g2')
      expect(res.body.path, p).toBe(p)
    }
  })
})
