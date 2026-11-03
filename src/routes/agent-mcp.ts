// Actora Gateway — Agent MCP Route
// Exposes individual Agent skills as MCP tools at /mcp/agent/:id
// Existing /mcp endpoint (29 platform tools) is unchanged.
//
// tools/call executes the skill DIRECTLY (no LLM re-decision):
//   - skill.execution.type === 'mcp'   → POST to skill's own MCP endpoint
//   - skill.execution.type === 'http'  → POST to skill's HTTP endpoint
//   - otherwise                        → error (open skill, no remote executor)

import { Router, Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import { config } from '../config'
import { CHAINS, getProvider as getChainProvider, normalizeChainIn } from '../services/chain-config'
import type { ChainKey } from '../services/chain-config'
import { authorizeAgentCall } from '../services/agent-authorization'
import { ethers } from 'ethers'

const router = Router()

// ── Agent Skill → MCP Tool conversion ─────────────────────────────────────

interface MCPToolDef {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
}

interface RawSkill {
  name: string
  description?: string
  inputSchema?: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
  execution?: {
    type?: 'mcp' | 'http'
    endpoint?: string
    toolName?: string
    [k: string]: unknown
  }
}

/**
 * Convert a raw agent skill definition to MCP tool format.
 * Skills are stored in agent payload as: { name, description, inputSchema, ... }
 */
function skillToMCPTool(skill: RawSkill): MCPToolDef {
  const inputSchema = skill.inputSchema || { type: 'object', properties: {} }
  return {
    name: skill.name || 'unnamed_skill',
    description: skill.description || `Execute ${skill.name} skill`,
    inputSchema: {
      type: 'object',
      properties: inputSchema.properties || {},
      required: inputSchema.required || [],
    },
  }
}

// ── Agent context loading (simplified — uses on-chain tokenURI) ──────────

interface AgentSkills {
  agentId: number
  skills: MCPToolDef[]
  rawSkills: RawSkill[]
  tenantId: string  // agent owner wallet
}

// Contract 复用；provider 走 chain-config 的进程内单例（勿每次 new）。
// 多链：`?chain=bsc|ethereum|base`（默认 bsc）；sepolia 不再支持。
let cachedContract: ethers.Contract | null = null
let cachedContractChain: ChainKey | null = null

const AGENT_MCP_CHAINS: readonly ChainKey[] = ['bsc', 'ethereum', 'base']

function resolveAgentMcpChain(req: Request): ChainKey | null {
  return normalizeChainIn(req.query.chain, AGENT_MCP_CHAINS, 'bsc')
}

function getProvider(chain: ChainKey): ethers.JsonRpcProvider {
  return getChainProvider(chain)
}

function getIdentityContract(chain: ChainKey): ethers.Contract {
  if (!cachedContract || cachedContractChain !== chain) {
    cachedContract = new ethers.Contract(
      CHAINS[chain].identityRegistry,
      ['function tokenURI(uint256) view returns (string)',
       'function ownerOf(uint256) view returns (address)'],
      getProvider(chain)
    )
    cachedContractChain = chain
  }
  return cachedContract
}

async function loadAgentSkills(agentId: number, chain: ChainKey): Promise<AgentSkills | null> {
  try {
    const identityRegistry = getIdentityContract(chain)

    const exists = await identityRegistry.ownerOf(agentId).catch(() => null)
    if (!exists) return null

    const tokenURI: string = await identityRegistry.tokenURI(agentId)

    // If tokenURI is an IPFS URL, fetch the metadata
    let metadata: any = {}
    if (tokenURI.startsWith('ipfs://')) {
      const cid = tokenURI.replace('ipfs://', '')
      const res = await fetch(`${config.ipfsGateway}/ipfs/${cid}`)
      metadata = await res.json()
    } else if (tokenURI.startsWith('https://')) {
      const res = await fetch(tokenURI)
      metadata = await res.json()
    }

    // Skills are stored in metadata.attributes or metadata.skills
    const rawSkills: RawSkill[] = Array.isArray(metadata.skills)
      ? metadata.skills
      : Array.isArray(metadata.attributes?.skills)
        ? metadata.attributes.skills
        : []
    const skills = rawSkills.map(skillToMCPTool)

    return { agentId, skills, rawSkills, tenantId: exists }
  } catch (err) {
    console.error(`[Agent-MCP] Failed to load agent ${agentId}:`, (err as Error).message)
    return null
  }
}

// ── Access control ────────────────────────────────────────────────────────

/** 从 `Authorization: Bearer <JWT>`（或 JSON-RPC args.access_token）还原调用方钱包。 */
function callerWallet(req: Request, args: Record<string, unknown>): string | null {
  const header = req.headers.authorization
  const raw = header && header.startsWith('Bearer ')
    ? header.slice(7)
    : typeof args.access_token === 'string'
      ? args.access_token
      : ''
  if (!raw) return null
  try {
    const decoded = jwt.verify(raw, config.jwtSecret) as { walletAddress?: string }
    return decoded.walletAddress ?? null
  } catch {
    return null
  }
}

/**
 * 技能端点安全校验：只允许公网 http(s)，拒绝回环 / 私网 / 链路本地 / metadata 地址。
 * 端点由发布者填写、由网关代发起请求，不校验即构成 SSRF。
 */
export function assertSafeSkillEndpoint(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Skill endpoint is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Skill endpoint must use http(s)')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost' || host === '0.0.0.0' || host === '::1'
    || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
  ) {
    throw new Error('Skill endpoint must not point to a private host')
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    const isPrivate = a === 0 || a === 10 || a === 127
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
    if (isPrivate) throw new Error('Skill endpoint must not point to a private host')
  }
  return url
}

// ── MCP Router ────────────────────────────────────────────────────────────

router.post('/:agentId', async (req: Request, res: Response) => {
  const { jsonrpc, id, method, params } = req.body
  const agentId = parseInt(req.params.agentId)

  if (isNaN(agentId)) {
    res.status(400).json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32602, message: 'Invalid agent ID' } })
    return
  }

  // 链参数：省略 = bsc；非法（含 sepolia）显式拒绝，绝不静默换链读数据。
  const chain = resolveAgentMcpChain(req)
  if (!chain) {
    res.status(400).json({
      jsonrpc: '2.0', id: id ?? null,
      error: { code: -32602, message: `Unsupported chain "${String(req.query.chain)}" (use ${AGENT_MCP_CHAINS.join(' | ')})` },
    })
    return
  }

  if (jsonrpc !== '2.0') {
    res.status(400).json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } })
    return
  }

  try {
    switch (method) {
      case 'tools/list': {
        const agent = await loadAgentSkills(agentId, chain)
        if (!agent) {
          res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: `Agent ${agentId} not found` } })
          return
        }

        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            tools: agent.skills.map(t => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          },
        })
        return
      }

      case 'tools/call': {
        const toolName = params?.name as string
        const rawArgs = (params?.arguments ?? {}) as Record<string, unknown>

        if (!toolName) {
          res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: missing tool "name"' } })
          return
        }

        // 访问门控：`tools/list` 公开用于发现，执行必须持有网关 JWT 且对该 Agent 有访问权
        //（与 /chat、/agent/runs 同一套判定；allowPay=false → 未订阅直接拒绝，不做 402）。
        const wallet = callerWallet(req, rawArgs)
        if (!wallet) {
          res.json({
            jsonrpc: '2.0', id,
            error: { code: -32001, message: 'Authentication required: pass Authorization: Bearer <gateway JWT> or arguments.access_token' },
          })
          return
        }
        const gate = await authorizeAgentCall(wallet, agentId, { chain, allowPay: false })
        if (!gate.allowed) {
          res.json({
            jsonrpc: '2.0', id,
            error: { code: -32001, message: `${gate.code ?? 'AGENT_ACCESS_DENIED'}: ${gate.reason ?? 'No subscription access to this agent'}` },
          })
          return
        }

        // access_token 只用于身份校验，不能透传给第三方技能端点。
        const toolArgs = { ...rawArgs }
        delete toolArgs.access_token

        // Load agent to find the skill definition (with execution config)
        const agent = await loadAgentSkills(agentId, chain)
        if (!agent) {
          res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: `Agent ${agentId} not found` } })
          return
        }

        const skill = agent.rawSkills.find(s => s.name === toolName)
        if (!skill) {
          res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: `Tool "${toolName}" not found on agent ${agentId}` } })
          return
        }

        // Execute the skill directly — no LLM re-decision
        let resultText: string
        try {
          resultText = await executeSkill(skill, toolArgs)
        } catch (err) {
          res.json({ jsonrpc: '2.0', id, error: { code: -32603, message: (err as Error).message } })
          return
        }

        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: resultText }],
          },
        })
        return
      }

      case 'initialize':
        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: `actora-agent-${agentId}`, version: '0.1.0' },
          },
        })
        return

      default:
        res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
        return
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[Agent-MCP] Error:`, message)
    res.json({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message } })
  }
})

// ── Direct skill execution ────────────────────────────────────────────────

/**
 * Execute a skill directly (no LLM re-decision).
 *   - execution.type === 'mcp'  → POST JSON-RPC tools/call to skill's endpoint
 *   - execution.type === 'http' → POST to skill's HTTP endpoint
 *   - otherwise                 → fall back to Conversation Service AgentLoop
 */
async function executeSkill(skill: RawSkill, toolArgs: Record<string, unknown>): Promise<string> {
  const exec = skill.execution

  if (exec?.type === 'mcp' && exec.endpoint) {
    const toolName = exec.toolName || skill.name
    const res = await fetch(assertSafeSkillEndpoint(exec.endpoint).toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name: toolName, arguments: toolArgs },
      }),
      signal: AbortSignal.timeout(30_000),
    })

    if (!res.ok) {
      throw new Error(`Skill "${skill.name}" failed (HTTP ${res.status})`)
    }

    const data = await res.json() as {
      result?: { content?: { type: string; text?: string }[] }
      error?: { message: string }
    }
    if (data.error) {
      throw new Error(data.error.message)
    }

    const content = data.result?.content
    if (content?.[0]?.type === 'text' && content[0].text) {
      return content[0].text
    }
    return JSON.stringify(data.result ?? data)
  }

  if (exec?.type === 'http' && exec.endpoint) {
    const res = await fetch(assertSafeSkillEndpoint(exec.endpoint).toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toolArgs),
      signal: AbortSignal.timeout(30_000),
    })

    if (!res.ok) {
      throw new Error(`Skill "${skill.name}" failed (HTTP ${res.status})`)
    }
    return await res.text()
  }

  // No execution config — open skill has no remote executor
  throw new Error(`Skill "${skill.name}" has no execution config (execution.type must be "mcp" or "http")`)
}

export default router
