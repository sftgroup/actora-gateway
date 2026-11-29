// MCP directory metadata: Claude's Connectors Directory requires every tool to
// declare a `title` plus `readOnlyHint` / `destructiveHint`; Cursor and Glama
// surface the same fields. Guards TOOL_HINTS against drift when tools are added.
import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import mcpRouter from '../src/routes/mcp'
import { MCP_TOOLS, toolHintsFor } from '../src/routes/mcp-tools'

const app = express()
app.use(express.json())
app.use('/mcp', mcpRouter)

interface ListedTool {
  name: string
  title?: string
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean }
}

const listTools = async (path: '/mcp' | '/mcp/platform' | '/mcp/tenant'): Promise<ListedTool[]> => {
  const res = await request(app).post(path).send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  return res.body.result.tools
}

describe('MCP directory metadata', () => {
  it('declares hints for every tool', () => {
    // toolHintsFor() returns the tool name as the title when the entry is missing.
    const missing = MCP_TOOLS.map(t => t.name).filter(n => toolHintsFor(n).title === n)
    expect(missing).toEqual([])
  })

  it('uses unique, non-empty titles', () => {
    const titles = MCP_TOOLS.map(t => toolHintsFor(t.name).title)
    expect(new Set(titles).size).toBe(titles.length)
    expect(titles.every(title => title.trim().length > 0)).toBe(true)
  })

  it('exposes title and annotations on every platform tool', async () => {
    const tools = await listTools('/mcp/platform')
    expect(tools).toHaveLength(44)
    for (const tool of tools) {
      expect(tool.title).toBeTruthy()
      expect(tool.annotations?.title).toBe(tool.title)
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean')
      expect(typeof tool.annotations?.destructiveHint).toBe('boolean')
    }
  })

  it('distinguishes read-only reads from writes and destructive writes', async () => {
    const byName = new Map((await listTools('/mcp')).map(t => [t.name, t.annotations]))
    expect(byName.get('actora_identity_list')?.readOnlyHint).toBe(true)
    expect(byName.get('actora_identity_list')?.destructiveHint).toBe(false)
    expect(byName.get('actora_identity_register')?.readOnlyHint).toBe(false)
    expect(byName.get('actora_listing_delist')?.readOnlyHint).toBe(false)
    expect(byName.get('actora_listing_delist')?.destructiveHint).toBe(true)
  })

  it('annotates the tenant subset too', async () => {
    const tools = await listTools('/mcp/tenant')
    expect(tools).toHaveLength(9)
    expect(tools.every(t => typeof t.annotations?.readOnlyHint === 'boolean')).toBe(true)
  })
})
