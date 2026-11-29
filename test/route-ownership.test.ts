import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectMountPaths,
  collectIndexMounts,
  validateIndexMounts,
  validateU3Mounts,
  validateAll,
  validateMethodExceptions,
  resolveProxyTargetForPath,
  resolveRouteOwnerForRequest,
  METHOD_EXCEPTIONS,
} from '../../scripts/check-route-ownership.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const U3_SOURCE = fs.readFileSync(path.join(HERE, '..', 'src', 'entries', 'u3.ts'), 'utf8')
const INDEX_SOURCE = fs.readFileSync(path.join(HERE, '..', 'src', 'index.ts'), 'utf8')

describe('check-route-ownership —— U3 组合根（entries/u3.ts）覆盖', () => {
  it('u3.ts 真实组合根通过：对外挂载 3 个，服务内端点走白名单', () => {
    expect(validateU3Mounts(U3_SOURCE)).toBe(true)
    const external = collectMountPaths(U3_SOURCE).filter(
      (p) => !['/health', '/healthz', '/mcp-tools', '/mcp-tools/:name'].includes(p),
    )
    expect(external.sort()).toEqual(['/api/v1/chain', '/mcp', '/mcp/agent'])
  })

  it('服务内端点白名单不计入对外挂载（/health、/healthz、/mcp-tools、/mcp-tools/:name）', () => {
    // 解析器能抓到数组形式的 /health、/healthz，但白名单豁免后不影响校验
    const parsed = collectMountPaths(U3_SOURCE)
    expect(parsed).toEqual(expect.arrayContaining(['/health', '/healthz', '/mcp-tools', '/mcp-tools/:name']))
    expect(validateU3Mounts(U3_SOURCE)).toBe(true)
  })

  it('反向用例：/mcp 提到 /mcp/agent 之前必须 fail', () => {
    const reversed = `
app.use('/mcp', mcpRouter)
app.use('/mcp/agent', agentMcpRouter)
app.use('/api/v1/chain', chainRouter)
`
    expect(() => validateU3Mounts(reversed)).toThrow(/\/mcp\/agent 必须先于 \/mcp/)
  })

  it('反向用例：u3.ts 新增未登记的对外端点必须 fail', () => {
    const withExtra = `${U3_SOURCE}\napp.use('/api/v1/evil', evilRouter)\n`
    expect(() => validateU3Mounts(withExtra)).toThrow(/没有归属规则/)
  })

  it('反向用例：u3.ts 挂载已登记但非 U3 的对外端点（范围蔓延）必须 fail', () => {
    const withForeign = `${U3_SOURCE}\napp.use('/api/v1/agents', agentsRouter)\n`
    expect(() => validateU3Mounts(withForeign)).toThrow(/未登记的对外端点/)
  })

  it('反向用例：把 /mcp 改名（非 /mcp 前缀）必须 fail', () => {
    const renamed = `
app.use('/mcp/agent', agentMcpRouter)
app.use('/mcp2', mcpRouter)
app.use('/api/v1/chain', chainRouter)
`
    expect(() => validateU3Mounts(renamed)).toThrow(/没有归属规则/)
  })

  it('反向用例：缺少 /mcp/agent 挂载必须 fail', () => {
    const missing = `
app.use('/mcp', mcpRouter)
app.use('/api/v1/chain', chainRouter)
`
    expect(() => validateU3Mounts(missing)).toThrow(/缺少 \/mcp\/agent 挂载/)
  })
})

describe('check-route-ownership —— index.ts 与整体一致性', () => {
  it('index.ts 真实组合根仍通过（原有断言不回归）', () => {
    expect(validateIndexMounts(INDEX_SOURCE)).toBe(true)
    expect(collectIndexMounts(INDEX_SOURCE).length).toBeGreaterThan(0)
  })

  it('validateAll 在真实仓库上通过，u3 对外挂载恰为 3 个', () => {
    const result = validateAll()
    expect(result.rules).toBe(41)
    expect(result.u3Mounts).toBe(3)
    expect(result.cases).toBeGreaterThanOrEqual(23)
    expect(result.methodExceptions).toBe(1)
  })
})

describe('check-route-ownership —— 代理目标与 method 级例外', () => {
  it('/api/v1/agents/x 代理到 U1 :3091', () => {
    expect(resolveProxyTargetForPath('/api/v1/agents/x')).toBe('http://127.0.0.1:3091')
    expect(resolveRouteOwnerForRequest('GET', '/api/v1/agents/x')).toBe('U1')
  })

  it('/api/v1/agent/runs 代理到 U2 :3092', () => {
    expect(resolveProxyTargetForPath('/api/v1/agent/runs')).toBe('http://127.0.0.1:3092')
    expect(resolveRouteOwnerForRequest('GET', '/api/v1/agent/runs')).toBe('U2')
  })

  it('POST /api/v1/agents/:id/call 归 U2，其余方法回落 U1', () => {
    expect(METHOD_EXCEPTIONS).toHaveLength(1)
    expect(resolveRouteOwnerForRequest('POST', '/api/v1/agents/123/call')).toBe('U2')
    expect(resolveRouteOwnerForRequest('GET', '/api/v1/agents/123/call')).toBe('U1')
    // 非单次调用路径仍整体归 U1
    expect(resolveRouteOwnerForRequest('POST', '/api/v1/agents/123')).toBe('U1')
  })

  it('真实 index.ts 的 method 例外挂载方向与顺序正确', () => {
    expect(validateMethodExceptions(INDEX_SOURCE)).toBe(1)
  })

  it('反向用例：method 例外挂到回落挂载之后必须 fail', () => {
    const reversed = `
app.use('/api/v1/agents', u1Proxy)
app.post('/api/v1/agents/:id/call', g3Target)
`
    expect(() => validateMethodExceptions(reversed)).toThrow(/必须先于回落挂载/)
  })

  it('反向用例：method 例外挂错代理变量必须 fail', () => {
    const wrongProxy = `
app.post('/api/v1/agents/:id/call', u1Proxy)
app.use('/api/v1/agents', u1Proxy)
`
    expect(() => validateMethodExceptions(wrongProxy)).toThrow(/缺少 method 例外挂载/)
  })
})
