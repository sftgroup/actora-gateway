// ---------------------------------------------------------------------------
// 壳层（gateway/src/index.ts）U2_SPLIT 分流
// ---------------------------------------------------------------------------
// P6-2c：U2_SPLIT=1（g3/g5 独立进程）时，G3 前缀改走 actora-g3 (:3092)、G5 前缀
// 改走 actora-g5 (:3095)；U2_SPLIT=0（默认）时两者均回落 u2Proxy (:3092)，与历史
// 零差异。
//
// 三部分：
//   1. 静态断言：解析真实 index.ts，锁定 g3Target/g5Target 的定义与每个前缀的
//      挂载方向（防止日后被改回 u2Proxy 而悄悄 404）；
//   2. 行为断言（拆分态）：起 g3/g5 两个上游，按前缀表复刻挂载，验证请求落到正确
//      上游且保留原始路径；
//   3. 零差异断言（未拆分态）：两者均等于 u2Proxy，全部前缀落同一上游。
// ---------------------------------------------------------------------------

import express from 'express'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { createU2Proxy } from '../src/proxy/u3-proxy'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const INDEX_SOURCE = fs.readFileSync(path.join(HERE, '..', 'src', 'index.ts'), 'utf8')
const ECOSYSTEM_SOURCE = fs.readFileSync(path.join(HERE, '..', 'ecosystem.config.js'), 'utf8')
const GW_DEPLOY_SOURCE = fs.readFileSync(path.join(HERE, '..', 'deploy', 'gw_deploy.py'), 'utf8')

// G3（AI 运行时与协作）：拆分时 → actora-g3(:3092)，未拆分 → actora-u2(:3092)。
const G3_APP_MOUNTS = [
  '/api/v1/admin/runs',
  '/api/v1/internal',
  '/internal/v1/llm',
  '/internal/v1/usage',
  '/api/v1/a2a',
]
// G3 根区块（api 容器下相对挂载）。
const G3_API_MOUNTS = [
  '/chat/completions',
  '/agent',
  '/traces',
  '/sessions',
  '/tasks',
  '/schedules',
]
// G5（回执与声誉）：拆分时 → actora-g5(:3095)，未拆分 → actora-u2(:3092)。
const G5_MOUNTS = [
  '/internal/v1/receipts',
  '/internal/v1/reputation',
  '/api/v1/reputation-lens',
  '/api/v1/reputation',
  '/api/v1/proofs',
  '/api/v1/validation',
  '/api/v1/receipts',
  '/api/v1/webhooks',
]

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

describe('index.ts 壳层 G3/G5 前缀绑定（静态）', () => {
  it('g3Target/g5Target 由 U2_SPLIT 决定，默认回落 u2Proxy', () => {
    expect(INDEX_SOURCE).toMatch(/const g3Target = config\.u2Split \? g3Proxy : u2Proxy/)
    expect(INDEX_SOURCE).toMatch(/const g5Target = config\.u2Split \? g5Proxy : u2Proxy/)
    // g3Proxy 指向 G3_PROXY_URL（默认 :3092）；g5Proxy 指向 G5_PROXY_URL（默认 :3095）。
    expect(INDEX_SOURCE).toMatch(/target:\s*config\.g3ProxyUrl/)
    expect(INDEX_SOURCE).toMatch(/target:\s*config\.g5ProxyUrl/)
  })

  it.each(G3_APP_MOUNTS)('G3 前缀 %s 挂到 g3Target（不再直连 u2Proxy）', (prefix) => {
    expect(INDEX_SOURCE).toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', g3Target\\)`))
    expect(INDEX_SOURCE).not.toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', u2Proxy\\)`))
  })

  it.each(G3_API_MOUNTS)('G3 根区块 %s 挂到 g3Target', (prefix) => {
    expect(INDEX_SOURCE).toMatch(new RegExp(`api\\.use\\('${esc(prefix)}', g3Target\\)`))
    expect(INDEX_SOURCE).not.toMatch(new RegExp(`api\\.use\\('${esc(prefix)}', u2Proxy\\)`))
  })

  it('method 例外 POST /api/v1/agents/:id/call 挂到 g3Target', () => {
    expect(INDEX_SOURCE).toMatch(/app\.post\('\/api\/v1\/agents\/:id\/call', g3Target\)/)
    expect(INDEX_SOURCE).not.toMatch(/app\.post\('\/api\/v1\/agents\/:id\/call', u2Proxy\)/)
  })

  it.each(G5_MOUNTS)('G5 前缀 %s 挂到 g5Target（不再直连 u2Proxy）', (prefix) => {
    expect(INDEX_SOURCE).toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', g5Target\\)`))
    expect(INDEX_SOURCE).not.toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', u2Proxy\\)`))
  })

  it('不再残留以 u2Proxy 为目标的 G3/G5 挂载（默认经 g3Target/g5Target 回落）', () => {
    for (const prefix of [...G3_APP_MOUNTS, ...G5_MOUNTS]) {
      expect(INDEX_SOURCE).not.toMatch(new RegExp(`app\\.use\\('${esc(prefix)}', u2Proxy\\)`))
    }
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

/** 按 index.ts 的前缀表复刻挂载；g3Target/g5Target 由调用方按拆分/未拆分传入。 */
function buildShell(g3Target: express.Router, g5Target: express.Router) {
  const app = express()
  // 复刻 index.ts：verify 缓存原始字节，供代理转发 POST body（否则 415）。
  app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf } }))
  for (const p of G3_APP_MOUNTS) app.use(p, g3Target)
  app.post('/api/v1/agents/:id/call', g3Target)
  for (const p of G5_MOUNTS) app.use(p, g5Target)
  const api = express.Router()
  for (const p of G3_API_MOUNTS) api.use(p, g3Target)
  app.use('/api/v1', api)
  return app
}

describe('U2_SPLIT=1 壳层分流（行为）', () => {
  it('G3 前缀 → g3(:3092)，G5 前缀 → g5(:3095)，并保留原始路径', async () => {
    const g3 = startUpstream('g3')
    const g5 = startUpstream('g5')
    servers.push(g3.server, g5.server)
    const g3Port = await listen(g3.server)
    const g5Port = await listen(g5.server)

    const g3Target = createU2Proxy({ target: `http://127.0.0.1:${g3Port}` })
    const g5Target = createU2Proxy({ target: `http://127.0.0.1:${g5Port}` })
    const app = buildShell(g3Target, g5Target)

    const g3Hits = [
      '/api/v1/a2a/tasks/1',
      '/api/v1/agent/runs',
      '/api/v1/chat/completions',
      '/api/v1/traces/abc',
      '/api/v1/sessions/1',
      '/api/v1/tasks/1',
      '/api/v1/schedules/1',
      '/api/v1/internal/x',
      '/internal/v1/llm/resolve',
      '/internal/v1/usage/record',
      '/api/v1/admin/runs',
    ]
    for (const p of g3Hits) {
      const res = await request(app).get(p)
      expect(res.headers['x-upstream'], p).toBe('g3')
      expect(res.body.path, p).toBe(p)
    }

    const g5Hits = [
      '/api/v1/receipts/x',
      '/api/v1/reputation/submit',
      '/api/v1/reputation-lens/1',
      '/api/v1/proofs/abc',
      '/api/v1/validation/abc',
      '/api/v1/webhooks/abc',
      '/internal/v1/receipts/x402',
      '/internal/v1/reputation/summary',
    ]
    for (const p of g5Hits) {
      const res = await request(app).get(p)
      expect(res.headers['x-upstream'], p).toBe('g5')
      expect(res.body.path, p).toBe(p)
    }

    // method 例外：POST /api/v1/agents/:id/call → G3。
    const callRes = await request(app).post('/api/v1/agents/9/call').send({})
    expect(callRes.headers['x-upstream']).toBe('g3')
    expect(callRes.body.path).toBe('/api/v1/agents/9/call')
  })
})

describe('U2_SPLIT=0 零差异（行为）', () => {
  it('两者均回落 u2Proxy：G3/G5 前缀全部落同一上游', async () => {
    const u2 = startUpstream('u2')
    servers.push(u2.server)
    const u2Port = await listen(u2.server)

    // 未拆分：g3Target === g5Target === u2Proxy。
    const u2Proxy = createU2Proxy({ target: `http://127.0.0.1:${u2Port}` })
    const app = buildShell(u2Proxy, u2Proxy)

    const hits = [
      '/api/v1/a2a/tasks/1',
      '/api/v1/agent/runs',
      '/api/v1/chat/completions',
      '/internal/v1/llm/resolve',
      '/api/v1/receipts/x',
      '/api/v1/reputation/submit',
      '/api/v1/webhooks/abc',
      '/internal/v1/receipts/x402',
    ]
    for (const p of hits) {
      const res = await request(app).get(p)
      expect(res.headers['x-upstream'], p).toBe('u2')
      expect(res.body.path, p).toBe(p)
    }
  })
})

// ── P6-2d：壳层守护互斥（R1）与 ecosystem 登记（静态）────────────────────────
describe('P6-2d 守护互斥与部署登记（静态）', () => {
  it('壳层 U2 守护互斥判据覆盖 U2_SPLIT / P6_ENABLE_UNITS(g3|g5) / u2', () => {
    expect(INDEX_SOURCE).toMatch(/const u2WorkersExternal =/)
    expect(INDEX_SOURCE).toMatch(/config\.u2Split/)
    expect(INDEX_SOURCE).toMatch(/p6GroupsEnabled\.includes\('g3'\)/)
    expect(INDEX_SOURCE).toMatch(/p6GroupsEnabled\.includes\('g5'\)/)
    expect(INDEX_SOURCE).toMatch(/if \(u2WorkersExternal\)/)
  })

  it('ecosystem 登记 g3(:3092)/g5(:3095) 并注入 P6_ENABLE_UNITS 给 gateway', () => {
    expect(ECOSYSTEM_SOURCE).toMatch(/unitApp\('g3', 3092, 512\)/)
    expect(ECOSYSTEM_SOURCE).toMatch(/unitApp\('g5', 3095, 384\)/)
    expect(ECOSYSTEM_SOURCE).toMatch(/P6_ENABLE_UNITS: enabledGroups\.join\(','\)/)
  })

  it('gw_deploy.py 支持 --app g3（APPS 登记 + 首启注入 P6_ENABLE_UNITS=g3）', () => {
    expect(GW_DEPLOY_SOURCE).toMatch(/"g3": \{/)
    expect(GW_DEPLOY_SOURCE).toMatch(/"entry": "entries\/g3\.js"/)
    expect(GW_DEPLOY_SOURCE).toMatch(/http:\/\/127\.0\.0\.1:3092\/health/)
    expect(GW_DEPLOY_SOURCE).toMatch(/app_key in \("g2", "g3", "g4", "g5"\)/)
  })

  it('gw_deploy.py 支持 --app g2（APPS 登记 :3091，U1 拆分 · P6-1）', () => {
    expect(GW_DEPLOY_SOURCE).toMatch(/"g2": \{/)
    expect(GW_DEPLOY_SOURCE).toMatch(/"entry": "entries\/g2\.js"/)
    expect(GW_DEPLOY_SOURCE).toMatch(/http:\/\/127\.0\.0\.1:3091\/health/)
  })
})
