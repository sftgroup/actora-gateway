// ---------------------------------------------------------------------------
// Actora Gateway — 一源多发发布器（075）
// ---------------------------------------------------------------------------
// 单一描述源 = agent_specs（064）。本模块把这一份描述翻译成各渠道所需的物料：
//
//   自动（平台已托管，拿着物料即可用）
//     · a2a       —— A2A AgentCard + 端点
//     · mcp       —— MCP server 配置片段
//     · cursor    —— 与 mcp 同源，附安装说明
//     · x402      —— 付费接入所需的收款方与链信息
//
//   人工（需要平台侧账号，只能给出可复制的文本）
//     · openai / claude / virtuals
//
// 这里**不发起任何外部写请求**：发布 = 产出物料 + 明确 blocked 原因。
// 真正的自动上架（各平台 API key）属于后续工作。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { getAgentSpec, listAgentEndpoints, type AgentEndpoint } from './agent-spec'
import { resolveAgentPayee } from './agent-payout'

export type PublishTargetId = 'a2a' | 'mcp' | 'cursor' | 'x402' | 'openai' | 'claude' | 'virtuals'
export type PublishMode = 'auto' | 'manual'
export type PublishStatus = 'ready' | 'blocked'

export interface PublishTarget {
  id: PublishTargetId
  label: string
  mode: PublishMode
  status: PublishStatus
  /** blocked 时的机器可读原因。 */
  reason?: string
  artifact: Record<string, unknown>
  notes: string
}

export interface PublishPlan {
  chain: string
  agentId: number
  agent: { name: string; description: string; owner: string; tags: string[]; origin: string }
  card: Record<string, unknown>
  targets: PublishTarget[]
  generatedAt: string
}

interface AgentRow {
  name: string
  description: string
  owner: string
}

/** 渠道里用作 key 的短标识。 */
export function slugifyAgent(name: string, agentId: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || `agent-${agentId}`
}

function primaryEndpoint(endpoints: AgentEndpoint[], kind: AgentEndpoint['kind']): AgentEndpoint | null {
  const live = endpoints.filter((e) => e.kind === kind && e.status === 'live')
  return live.find((e) => e.isPrimary) ?? live[0] ?? null
}

/** 人工渠道：给出一段可直接粘进对方后台的说明。 */
function manualBrief(
  name: string,
  description: string,
  card: Record<string, unknown>,
  extras: string[],
): Record<string, unknown> {
  const lines = [
    `Name: ${name}`,
    `Description: ${description}`,
    `Skills: ${(card.skills as string[] | undefined)?.join(', ') || '-'}`,
    `Capabilities: ${(card.capabilities as string[] | undefined)?.join(', ') || '-'}`,
    ...extras,
  ]
  return { text: lines.join('\n') }
}

/**
 * 生成发布计划。agent 不存在时返回 null（调用方 404）。
 */
export async function buildPublishPlan(chain: string, agentId: number): Promise<PublishPlan | null> {
  const { rows } = await getPool().query(
    `SELECT name, description, owner FROM agents WHERE chain = $1 AND id = $2 LIMIT 1`,
    [chain, agentId],
  )
  const agent = rows[0] as AgentRow | undefined
  if (!agent) return null

  const [spec, endpoints, payee] = await Promise.all([
    getAgentSpec(chain, agentId),
    listAgentEndpoints(chain, agentId),
    resolveAgentPayee(agentId, chain).catch(() => null),
  ])

  const name = spec?.name || agent.name
  const description = spec?.description || agent.description
  const card = spec?.card ?? {}
  const slug = slugifyAgent(name, agentId)
  const tags = spec?.tags ?? []

  const a2a = primaryEndpoint(endpoints, 'a2a')
  const mcp = primaryEndpoint(endpoints, 'mcp')

  const targets: PublishTarget[] = [
    {
      id: 'a2a',
      label: 'A2A',
      mode: 'auto',
      status: a2a ? 'ready' : 'blocked',
      ...(a2a ? {} : { reason: 'NO_A2A_ENDPOINT' }),
      artifact: a2a
        ? { agentCard: { ...card, url: a2a.url }, endpoint: a2a.url, protocolVersion: a2a.protocolVersion }
        : {},
      notes: a2a ? '把 agentCard 暴露在端点根路径即可被 A2A 客户端发现。' : '先上架 a2a 端点并通过探活。',
    },
    {
      id: 'mcp',
      label: 'MCP',
      mode: 'auto',
      status: mcp ? 'ready' : 'blocked',
      ...(mcp ? {} : { reason: 'NO_MCP_ENDPOINT' }),
      artifact: mcp ? { mcpServers: { [slug]: { url: mcp.url } } } : {},
      notes: mcp ? '任意支持 MCP 的客户端粘贴即可接入。' : '先上架 mcp 端点并通过探活。',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      mode: 'auto',
      status: mcp ? 'ready' : 'blocked',
      ...(mcp ? {} : { reason: 'NO_MCP_ENDPOINT' }),
      artifact: mcp
        ? {
            mcpServers: { [slug]: { url: mcp.url } },
            hint: '写入 ~/.cursor/mcp.json 的 mcpServers 后重启 Cursor。',
          }
        : {},
      notes: mcp ? '与 MCP 同源，仅目标配置文件不同。' : '依赖 MCP 端点。',
    },
    {
      id: 'x402',
      label: 'x402 按次付费',
      mode: 'auto',
      status: payee ? 'ready' : 'blocked',
      ...(payee ? {} : { reason: 'NO_PAYOUT_ADDRESS' }),
      artifact: payee
        ? { chain, agentId, payTo: payee.payTo, source: payee.source }
        : {},
      notes: payee
        ? '款项直接付给收款地址，平台不经手；未配置收款地址时不会生成 402。'
        : '先在控制台配置收款地址；未配置时付费调用会被直接拒绝。',
    },
    {
      id: 'openai',
      label: 'OpenAI GPTs',
      mode: 'manual',
      status: 'ready',
      artifact: manualBrief(name, description, card, [
        a2a ? `Endpoint: ${a2a.url}` : 'Endpoint: (none)',
        `Tags: ${tags.join(', ') || '-'}`,
      ]),
      notes: '需要人工在 OpenAI 后台创建 GPT 并粘贴说明。',
    },
    {
      id: 'claude',
      label: 'Claude',
      mode: 'manual',
      status: 'ready',
      artifact: manualBrief(name, description, card, [mcp ? `MCP: ${mcp.url}` : 'MCP: (none)']),
      notes: '需要人工在 Claude 后台配置；有 MCP 端点时优先用 MCP。',
    },
    {
      id: 'virtuals',
      label: 'Virtuals',
      mode: 'manual',
      status: 'ready',
      artifact: manualBrief(name, description, card, [`Owner: ${agent.owner}`, `Tags: ${tags.join(', ') || '-'}`]),
      notes: '需要人工提交；链上归属信息一并带上。',
    },
  ]

  return {
    chain,
    agentId,
    agent: { name, description, owner: agent.owner, tags, origin: spec?.origin ?? 'none' },
    card,
    targets,
    generatedAt: new Date().toISOString(),
  }
}
