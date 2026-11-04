// ---------------------------------------------------------------------------
// Actora Gateway — MCP Tool Executor (split from mcp.ts, R7)
// ---------------------------------------------------------------------------
// Chain config, cached providers, local ABIs and the executeToolCall switch
// that implements every Actora MCP tool. Pure logic — no Express router here.
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import type { Address } from 'viem'
import { config } from '../config'
import { chainDataReader } from '../services/chain-data-reader'
import { CHAINS, getProvider, normalizeChainIn } from '../services/chain-config'
import type { ChainKey } from '../services/chain-config'
import { hasSubscriptionAccess } from '../services/subscription-access'
import { listOwnedAgentIds } from '../services/agent-access'
import { MCP_TOOLS } from './mcp-tools'
import { ZERO_ADDRESS } from '../lib/constants'
import { isEvmAddress } from '../lib/address'
import { getPool } from '../lib/db'
import {
  oracleAddressFor,
  readCanonicalClients,
  readCanonicalFeedback,
  readCanonicalLastIndex,
  readCanonicalSummary,
  reputationAddressFor,
} from '../services/reputation-chain'

/** MCP 工具声明的链参数域（mcp-tools.ts commonArgs：默认 bsc / 可选 ethereum、base）。 */
const MCP_CHAINS: readonly ChainKey[] = ['bsc', 'ethereum', 'base']

/** 链参数 → 响应里的可读链名（sepolia 已不在 MCP 域名内）。 */
const CHAIN_LABELS: Record<'bsc' | 'ethereum' | 'base', string> = {
  bsc: 'BSC',
  ethereum: 'Ethereum',
  base: 'Base',
}

/** ERC8004SubscriptionManager.BillingPeriod 枚举（日/周/月/季/年）。 */
const BILLING_PERIOD_ENUM: Record<string, number> = {
  day: 0,
  week: 1,
  month: 2,
  quarter: 3,
  year: 4,
}

/**
 * 归一化 MCP 链参数（#12）：省略 → bsc（工具 schema 声明的默认值）；
 * 传了但不在声明域内（含已下线的 sepolia）→ null，由 executeToolCall 显式返回错误——
 * 此前会静默当成默认链去读链上数据，调用方收到「另一个链」的结果却毫不知情。
 */
function resolveMcpChain(args: Record<string, unknown>): ChainKey | null {
  return normalizeChainIn(args.chain, MCP_CHAINS, 'bsc')
}

// ── Cached Providers ───────────────────────────────────────────────────────
// 复用 chain-config 的进程内单例（每链一个），不要在此处 new。

function getContract(chain: ChainKey, address: string, abi: string[]): ethers.Contract {
  return new ethers.Contract(address, abi, getProvider(chain))
}

// ── ABIs ────────────────────────────────────────────────────────────────────
// IdentityRegistry and SubscriptionManager reads are served by ChainDataReader
// (SDK-backed, see services/chain-data-reader.ts). Only the contracts the SDK
// does not wrap yet keep local ABI definitions here.
// 配置 / 端点不再读链（ConfigurationRegistry / MultiEndpointRegistry 无写入，
// 事实源是 DB 的 agent_specs / agent_endpoints）。

const A2A_ABI = [
  'function getTask(uint256) view returns (uint256,uint256,string,string,string,uint256,address,uint256,uint256)',
  'function getUserTasks(address) view returns (uint256[])',
  'function getAgentCard(uint256) view returns (uint256,uint256,string,string,string,string[],string[],string,string,string,bool)',
]
// 官方 canonical ReputationRegistry 的读取走 services/reputation-chain.ts
// （getSummary / getClients / getLastIndex / readFeedback 的精确签名见
//  services/reputation-abi.ts，字段逐字核对自 ReputationRegistryUpgradeable.sol）。

// ── Helpers ─────────────────────────────────────────────────────────────────

function formatBigInts(arr: bigint[]): number[] { return arr.map(Number) }
function toObj(keys: string[], vals: any[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {}
  for (let i = 0; i < keys.length; i++) {
    const v = vals[i]
    obj[keys[i]] = typeof v === 'bigint' ? (v > 2n ** 53n ? v.toString() : Number(v)) : v
  }
  return obj
}

// ── Gateway API helpers (conversation / task tools) ─────────────────────────

const gatewayApiBase = `http://127.0.0.1:${config.port}/api/v1`

/** Resolve tenant auth from MCP args. R14: conversation/task tools accept ONLY
 * `access_token` (registered-user JWT). B-end `api_key` (actora_...) is rejected —
 * B-end keys are limited to the REST chat service. */
function gatewayAuthHeaders(args: Record<string, unknown>): { headers: Record<string, string>; error?: string } {
  const token = args.access_token as string | undefined
  if (!token) {
    return { headers: {}, error: 'access_token (registered-user JWT) is required for this tool' }
  }
  return {
    headers: { Authorization: `Bearer ${token}` },
  }
}

/** POST to a gateway endpoint with JSON body; returns parsed JSON or {error}. */
async function gatewayPost(path: string, auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000), code: undefined }
  }
  return res.json()
}

/** GET a gateway endpoint; returns parsed JSON or {error}. */
async function gatewayGet(path: string, auth: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, { headers: auth })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}

/** DELETE a gateway endpoint; returns parsed JSON or {error}. */
async function gatewayDelete(path: string, auth: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, { method: 'DELETE', headers: auth })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}

/** PATCH a gateway endpoint; returns parsed JSON or {error}. */
async function gatewayPatch(path: string, auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}

/** PUT a gateway endpoint with JSON body; returns parsed JSON or {error}. */
async function gatewayPut(path: string, auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}

/** Run a single-turn conversation (POST /agent/runs) and collect the SSE stream. */
async function collectChat(auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}/agent/runs`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  const text = await res.text()
  let reply = ''
  const toolCalls: { name: string; arguments: Record<string, unknown> }[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    try {
      const ev = JSON.parse(line.slice(6)) as Record<string, any>
      if (ev.type === 'text') reply += ev.content ?? ''
      else if (ev.type === 'tool_call') toolCalls.push({ name: ev.toolName ?? '', arguments: ev.toolArgs ?? {} })
      else if (ev.type === 'error') return { error: ev.error || 'Conversation error' }
    } catch { /* ignore malformed SSE lines */ }
  }
  return { reply, tool_calls: toolCalls }
}

// ── Tool Executor ───────────────────────────────────────────────────────────

/**
 * 「配置」的权威事实源是平台 DB 的 AgentSpec，不是链上 ConfigurationRegistry：
 * 平台已把上架描述收敛到 `agent_specs`（迁移 064），链上注册表自部署以来
 * 无人写入（BSC `getConfigCounter() == 0`），继续读链只会返回空。
 */
const SPEC_CONFIG_FIELDS = [
  { key: 'name', dataType: 'string', description: 'Display name' },
  { key: 'description', dataType: 'string', description: 'Public description' },
  { key: 'category', dataType: 'string', description: 'Marketplace category' },
  { key: 'tags', dataType: 'json', description: 'Discovery tags' },
  { key: 'capabilities', dataType: 'json', description: 'Declared capabilities' },
  { key: 'skills', dataType: 'json', description: 'Declared skills' },
  { key: 'card', dataType: 'json', description: 'Full A2A AgentCard snapshot' },
] as const

async function readAgentSpecRow(ck: ChainKey, agentId: number): Promise<Record<string, unknown> | null> {
  const { rows } = await getPool().query(
    `SELECT name, description, category, tags, capabilities, skills, card, spec_version, origin, updated_at
       FROM agent_specs WHERE chain = $1 AND agent_id = $2`,
    [ck, agentId],
  )
  return rows[0] ?? null
}

async function readAgentEndpointRows(ck: ChainKey, agentId: number, liveOnly: boolean) {
  const { rows } = await getPool().query(
    `SELECT id, kind, url, protocol_version, is_primary, status
       FROM agent_endpoints
      WHERE chain = $1 AND agent_id = $2 AND status <> 'delisted'
        ${liveOnly ? `AND status = 'live'` : ''}
      ORDER BY is_primary DESC, id`,
    [ck, agentId],
  )
  return rows.map((r) => ({
    endpointId: Number(r.id),
    kind: r.kind,
    url: r.url,
    protocolVersion: r.protocol_version,
    isPrimary: Boolean(r.is_primary),
    isActive: r.status === 'live',
    status: r.status,
  }))
}

async function executeToolCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  // 部分工具自带 chain 语义：listing 工具接受 "central"（链下 agent），租户工具无链概念。
  // 这些工具跳过统一的链解析，由下游 REST 路由校验具体 chain。
  const SELF_CHAINED = new Set([
    'actora_listing_get', 'actora_listing_set', 'actora_listing_price',
    'actora_listing_delist', 'actora_endpoint_probe',
  ])
  const CHAIN_AGNOSTIC = new Set(['actora_tenant_plans', 'actora_tenant_usage', 'actora_endpoint_status'])
  const ck = resolveMcpChain(args) ?? ((SELF_CHAINED.has(name) || CHAIN_AGNOSTIC.has(name)) ? 'bsc' : null)
  if (!ck) {
    return { error: `unsupported chain "${String(args.chain)}" (use ${MCP_CHAINS.join(' | ')})`, tool: name, chain: String(args.chain) }
  }
  const chain = CHAINS[ck]
  const chainLabel = CHAIN_LABELS[ck as 'bsc' | 'ethereum' | 'base']
  const chainId = CHAINS[ck].chainId

  try {
    switch (name) {
      // ── Identity (SDK-backed via ChainDataReader) ─────────────────
      case 'actora_identity_list': {
        const owner = args.ownerAddress as string
        const ids = await listOwnedAgentIds(ck, owner)
        return { agentIds: ids, owner, chain: chainLabel, chainId }
      }
      case 'actora_identity_get': {
        const agentId = Number(args.agentId)
        const exists = await chainDataReader.agentExists(ck, agentId)
        let tokenURI: string | null = null
        if (exists) {
          const [a] = await chainDataReader.listAgents(ck, { fromId: agentId, toId: agentId, batchSize: 1 })
          tokenURI = a?.tokenURI ?? null
        }
        return { agentId, exists, tokenURI, chain: chainLabel, chainId }
      }
      case 'actora_identity_exists':
        return { exists: await chainDataReader.agentExists(ck, Number(args.agentId)), chain: chainLabel, chainId }
      case 'actora_identity_total_count': {
        const total = await chainDataReader.totalAgents(ck)
        return { totalAgents: total, chain: chainLabel, chainId }
      }
      case 'actora_identity_list_all': {
        const total = await chainDataReader.totalAgents(ck)
        if (total <= 0) return { agents: [], total: 0, chain: chainLabel, chainId }
        const fromId = Math.max(1, Number(args.fromId ?? 1))
        const toId = Math.min(total, Number(args.toId ?? total))
        const activeOnly = args.activeOnly === true || args.activeOnly === 'true'
        const capabilities = String(args.capabilities ?? '')
          .split(',').map(s => s.trim()).filter(Boolean)

        const agents = await chainDataReader.listAgents(ck, {
          fromId,
          toId,
          activeOnly,
          capabilities: capabilities.length > 0 ? capabilities : undefined,
          batchSize: config.agentsIndexBatchSize,
        })
        return { agents, total: agents.length, range: { fromId, toId }, chain: chainLabel, chainId }
      }
      case 'actora_identity_metadata': {
        const agentId = Number(args.agentId)
        const [a] = await chainDataReader.listAgents(ck, { fromId: agentId, toId: agentId, batchSize: 1 })
        if (!a) return { agentId, exists: false, chain: chainLabel, chainId }
        return { ...a, exists: true, chain: chainLabel, chainId }
      }
      case 'actora_identity_register':
        return { _writeOp: true, message: `WRITE. Use a wallet client to sign and submit to ${chainLabel}.`, contract: chain.identityRegistry, chain: chainLabel, chainId }

      // ── Subscription (SDK-backed via ChainDataReader) ──────────────
      case 'actora_subscription_plans': {
        const planId = Number(args.planId)
        const plan = await chainDataReader.getPlan(ck, planId)
        return {
          planId: plan.planId, agentId: plan.agentId, creator: plan.creator,
          price: plan.price.toString(), period: plan.period, active: plan.active,
          payToken: plan.payToken, trialDays: plan.trialDays,
          name: plan.name, description: plan.description, planType: plan.planType,
          subscriptionPrice: plan.subscriptionPrice.toString(), usagePrice: plan.usagePrice.toString(),
          billingPeriod: plan.billingPeriod, maxUsage: plan.maxUsage.toString(),
          totalUsageLimit: plan.totalUsageLimit.toString(), platformFeePercentage: plan.platformFeePercentage,
          chain: chainLabel, chainId,
        }
      }
      case 'actora_subscription_check': {
        // Accept both 'subscriberAddress' and 'subscriber' parameter names
        const subscriber = (args.subscriberAddress || args.subscriber || args.subscriber_address) as string
        const subscriberAddr = ethers.getAddress(subscriber)
        const ok = await hasSubscriptionAccess(subscriberAddr, Number(args.agentId), ck)
        return { active: ok, subscriber: subscriberAddr, agentId: Number(args.agentId), chain: chainLabel, chainId }
      }
      case 'actora_subscription_detail': {
        const d = await chainDataReader.getSubscriptionDetail(ck, Number(args.subscriptionId))
        if (!d) return { error: `Subscription ${args.subscriptionId} not found`, chain: chainLabel, chainId }
        return {
          subscriptionId: d.subscriptionId, planId: d.planId, subscriber: d.subscriber, agentId: d.agentId,
          status: d.status, planType: d.planType,
          startedAt: d.startedAt, nextBillingDate: d.nextBillingDate, endDate: d.endDate,
          period: d.period, payToken: d.payToken,
          amountPaid: d.amountPaid > 2n ** 53n ? d.amountPaid.toString() : Number(d.amountPaid),
          currentPeriodUsage: d.currentPeriodUsage.toString(),
          totalUsage: d.totalUsage.toString(),
          remainingUsage: d.remainingUsage.toString(),
          lastPaymentDate: d.lastPaymentDate,
          chain: chainLabel, chainId,
        }
      }
      case 'actora_subscription_my_list': {
        const user = args.userAddress as string
        const ids = await chainDataReader.getUserSubscriptions(ck, user as Address)
        return { subscriptionIds: ids, user, chain: chainLabel, chainId }
      }
      case 'actora_subscription_subscribe':
        return { _writeOp: true, message: `WRITE. Subscribe via wallet client on ${chainLabel}.`, contract: chain.subscriptionManager, chain: chainLabel, chainId }
      case 'actora_subscription_cancel':
        return { _writeOp: true, message: `WRITE. Cancel via wallet client on ${chainLabel}.`, contract: chain.subscriptionManager, chain: chainLabel, chainId }
      case 'actora_subscription_release':
        return { error: 'release is not supported: ERC8004SubscriptionManager settles payments on subscribe/renew (no escrow)', chain: chainLabel, chainId }
      case 'actora_subscription_fee': {
        const fee = await chainDataReader.platformFeeBps(ck)
        return { platformFeeBps: fee, chain: chainLabel, chainId }
      }
      case 'actora_subscription_create_plan': {
        const period = String(args.period ?? 'month')
        const billingPeriod = BILLING_PERIOD_ENUM[period]
        if (billingPeriod === undefined) {
          return { error: `period must be one of: ${Object.keys(BILLING_PERIOD_ENUM).join(', ')}`, chain: chainLabel, chainId }
        }
        const agentId = Number(args.agentId)
        return {
          _writeOp: true,
          message: `WRITE. Create plan via wallet client on ${chainLabel}.`,
          contract: chain.subscriptionManager,
          args: {
            agentId,
            name: String(args.name ?? `Plan #${agentId}`),
            description: String(args.description ?? ''),
            planType: Number(args.planType ?? 0),
            token: args.payToken ? String(args.payToken) : ZERO_ADDRESS,
            subscriptionPrice: String(args.price ?? args.subscriptionPrice ?? '0'),
            usagePrice: String(args.usagePrice ?? '0'),
            billingPeriod,
            maxUsage: String(args.maxUsage ?? '0'),
            totalUsageLimit: String(args.totalUsageLimit ?? '0'),
          },
          chain: chainLabel,
          chainId,
        }
      }

      // ── Centralized agents (C-6, off-chain gateway DB) ──────────────
      case 'actora_central_agent_list': {
        const pool = getPool()
        const activeOnly = args.activeOnly === true || args.activeOnly === 'true'
        const category = String(args.category ?? '').trim().toLowerCase()
        const capabilities = String(args.capabilities ?? '')
          .split(',').map(s => s.trim()).filter(Boolean)
        const page = Math.max(1, Number(args.page ?? 1) || 1)
        const pageSize = Math.min(100, Math.max(1, Number(args.pageSize ?? 50) || 50))

        const where: string[] = ["source = 'central'"]
        const params: unknown[] = []
        if (activeOnly) {
          params.push(true)
          where.push(`is_active = $${params.length}`)
        }
        if (category) {
          params.push(category)
          where.push(`category = $${params.length}`)
        }
        if (capabilities.length > 0) {
          params.push(capabilities)
          where.push(`capabilities && $${params.length}`)
        }
        const whereSql = `WHERE ${where.join(' AND ')}`

        const { rows } = await pool.query(
          `SELECT id, owner, name, description, tags, capabilities, skills, category, is_active, source, created_at
           FROM agents ${whereSql}
           ORDER BY id DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, pageSize, (page - 1) * pageSize]
        )
        const total = Number((await pool.query(`SELECT COUNT(*) AS total FROM agents ${whereSql}`, params)).rows[0]?.total ?? 0)

        // 附带订阅计划（central_plans，同一响应结构）——批量一次查询避免 N+1。
        let plansByAgent: Map<number, Record<string, unknown>[]> = new Map()
        if (rows.length > 0) {
          const { rows: planRows } = await pool.query(
            `SELECT id, agent_id, price_wei, period, active
             FROM central_plans
             WHERE agent_id = ANY($1::int[]) AND active = true
             ORDER BY id ASC`,
            [rows.map((r: { id: number }) => r.id)]
          )
          plansByAgent = new Map()
          for (const p of planRows) {
            if (!plansByAgent.has(p.agent_id)) plansByAgent.set(p.agent_id, [])
            plansByAgent.get(p.agent_id)!.push({
              planId: Number(p.id),
              price: String(p.price_wei),
              period: p.period,
              payToken: 'native',
              isActive: p.active,
              trialDays: 0,
              creator: (rows.find((r: { id: number }) => r.id === p.agent_id) as { owner: string } | undefined)?.owner ?? null,
            })
          }
        }
        const agents = rows.map((a: Record<string, unknown>) => ({
          id: a.id,
          owner: a.owner,
          name: a.name,
          description: a.description,
          tags: a.tags,
          capabilities: a.capabilities,
          skills: a.skills,
          category: a.category,
          isActive: a.is_active,
          source: a.source,
          createdAt: a.created_at,
          subscriptionPlans: plansByAgent.get(a.id as number) ?? [],
        }))
        return { agents, total, page, pageSize }
      }
      case 'actora_central_subscription_check': {
        const subscriber = String(args.subscriber ?? '')
        if (!isEvmAddress(subscriber)) {
          return { error: 'subscriber must be a valid 0x wallet address' }
        }
        const agentId = Number(args.agentId)
        const active = await hasSubscriptionAccess(subscriber, agentId, 'bsc')
        return { active, subscriber, agentId }
      }
      case 'actora_central_agent_create': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const body: Record<string, unknown> = { name: String(args.name ?? '') }
        if (!body.name) return { error: 'name is required' }
        for (const k of ['description', 'tags', 'capabilities', 'skills', 'category'] as const) {
          if (args[k] !== undefined) body[k] = args[k]
        }
        return gatewayPost('/agents/central', auth.headers, body)
      }
      case 'actora_central_agent_update': {
        const agentId = Number(args.agentId)
        if (!Number.isInteger(agentId)) return { error: 'agentId is required' }
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const body: Record<string, unknown> = {}
        for (const k of ['name', 'description', 'tags', 'capabilities', 'skills', 'category', 'isActive'] as const) {
          if (args[k] !== undefined) body[k] = args[k]
        }
        return gatewayPatch(`/agents/central/${agentId}`, auth.headers, body)
      }
      case 'actora_central_subscription_subscribe': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const agentId = Number(args.agentId)
        const subscriber = String(args.subscriber ?? '')
        if (!Number.isInteger(agentId)) return { error: 'agentId is required' }
        if (!isEvmAddress(subscriber)) {
          return { error: 'subscriber must be a valid 0x wallet address' }
        }
        const period = String(args.period ?? 'month')
        const txHash = args.txHash ? String(args.txHash) : ''
        const priceWeiArg = args.priceWei !== undefined ? String(args.priceWei) : undefined

        // 首次调用（无 txHash）：返回付款指令，等待钱包完成 x402 转账后携 txHash 重试。
        if (!txHash) {
          const priceWei = priceWeiArg
            ?? (await getPool().query(
              `SELECT price_wei FROM central_plans WHERE agent_id = $1 AND active = true ORDER BY id ASC LIMIT 1`,
              [agentId]
            )).rows[0]?.price_wei as string | undefined
          if (!priceWei) {
            return { error: 'No active plan found for this centralized agent — create/activate one first' }
          }
          return {
            paymentRequired: true,
            amountWei: priceWei,
            period,
            network: config.x402Chain || 'bsc',
            payTo: config.x402PayTo || null,
            instructions: 'Send the on-chain native transfer to payTo on the network above, then call this tool again with the resulting txHash to verify and activate the subscription.',
          }
        }

        const body: Record<string, unknown> = {
          method: 'x402',
          purpose: 'agent-subscription',
          subscriber,
          agentId,
          period,
          txHash,
        }
        if (priceWeiArg) body.valueWei = priceWeiArg
        const result = await gatewayPost('/payments', auth.headers, body)
        if (result && typeof result === 'object' && 'error' in result) return result
        return {
          ...(result as Record<string, unknown>),
          subscriptionId: (result as Record<string, unknown>).subscriptionId ?? null,
          status: 'subscribed',
        }
      }

      // ── A2A ───────────────────────────────────────
      case 'actora_a2a_get_task': {
        const t = await getContract(ck, chain.a2aProtocol, A2A_ABI).getTask(Number(args.taskId))
        return { ...toObj(['taskId', 'agentId', 'taskType', 'inputData', 'outputData', 'status', 'clientAddress', 'createdAt', 'completedAt'], t), chain: chainLabel, chainId }
      }
      case 'actora_a2a_my_tasks': {
        const ids = await getContract(ck, chain.a2aProtocol, A2A_ABI).getUserTasks(args.userAddress as string)
        return { taskIds: formatBigInts(ids), user: args.userAddress, chain: chainLabel, chainId }
      }
      case 'actora_a2a_agent_card': {
        const card = await getContract(ck, chain.a2aProtocol, A2A_ABI).getAgentCard(Number(args.agentId))
        const [, aId, name, , , capabilities, supportedTasks, comm, auth, , isActive] = card
        return { agentId: Number(aId), name, capabilities, supportedTasks, communicationProtocol: comm, authenticationMethod: auth, isActive, chain: chainLabel, chainId }
      }
      case 'actora_a2a_create_task':
        return { _writeOp: true, message: `WRITE. Create task via wallet client on ${chainLabel}.`, contract: chain.a2aProtocol, chain: chainLabel, chainId }
      case 'actora_a2a_complete_task':
        return { _writeOp: true, message: `WRITE. Complete task via wallet client on ${chainLabel}.`, contract: chain.a2aProtocol, chain: chainLabel, chainId }

      // ── Reputation（官方 canonical ERC-8004）─────────
      // 口径 A：有 Oracle 时只采信 Oracle；否则回退到 getClients 的全量 client
      // （过滤零地址）。getSummary 的 clients 不得为空（合约会 revert），空数组
      // 直接返回 0 条，不做无意义调用。
      case 'actora_reputation_get': {
        const agentId = Number(args.agentId)
        const oracle = oracleAddressFor(ck)
        const clients = isEvmAddress(oracle)
          ? [oracle as Address]
          : (await readCanonicalClients(ck, agentId)).filter(a => a.toLowerCase() !== ZERO_ADDRESS)
        const summary = await readCanonicalSummary(ck, agentId, clients, '', '')
        // summaryValue / 10^summaryValueDecimals 归一到自然单位（0–100 分口径）。
        const averageScore = summary ? Number(summary.value) / 10 ** summary.valueDecimals : 0
        return { agentId, averageScore, reviewCount: summary?.count ?? 0, chain: chainLabel, chainId }
      }
      case 'actora_reputation_reviews': {
        const agentId = Number(args.agentId)
        const clients = (await readCanonicalClients(ck, agentId))
          .filter(a => a.toLowerCase() !== ZERO_ADDRESS)
        const reviews: any[] = []
        for (const client of clients) {
          const lastIdx = await readCanonicalLastIndex(ck, agentId, client)
          for (let i = 1; i <= lastIdx; i++) {
            const fb = await readCanonicalFeedback(ck, agentId, client, i)
            if (fb) {
              reviews.push({
                reviewer: client,
                score: Number(fb.value) / 10 ** fb.valueDecimals,
                tag1: fb.tag1,
                tag2: fb.tag2,
                isRevoked: fb.isRevoked,
              })
            }
          }
        }
        return { agentId, reviews, chain: chainLabel, chainId }
      }
      case 'actora_reputation_rate':
        return { _writeOp: true, message: `WRITE. Rate via wallet client on ${chainLabel}.`, contract: reputationAddressFor(ck), chain: chainLabel, chainId }

      // ── Agent spec / config (platform DB) ──────────
      case 'actora_config_get': {
        const spec = await readAgentSpecRow(ck, Number(args.agentId))
        if (!spec) return { error: `AgentSpec not found for #${Number(args.agentId)} on ${chainLabel}` }
        const key = String(args.configKey ?? '')
        const field = SPEC_CONFIG_FIELDS.find((f) => f.key === key)
        if (!field) {
          return {
            error: `unknown config key "${key}"`,
            availableKeys: SPEC_CONFIG_FIELDS.map((f) => f.key),
          }
        }
        const value = spec[key]
        return {
          agentId: Number(args.agentId),
          configKey: key,
          configValue: value === null || value === undefined ? null : value,
          dataType: field.dataType,
          description: field.description,
          isActive: value !== null && value !== undefined,
          source: 'agent_specs',
          chain: chainLabel,
          chainId,
        }
      }
      case 'actora_config_list': {
        const spec = await readAgentSpecRow(ck, Number(args.agentId))
        if (!spec) return { error: `AgentSpec not found for #${Number(args.agentId)} on ${chainLabel}` }
        return {
          agentId: Number(args.agentId),
          configs: SPEC_CONFIG_FIELDS.map((f) => {
            const value = spec[f.key]
            return {
              configKey: f.key,
              configValue: value === null || value === undefined ? null : value,
              dataType: f.dataType,
              description: f.description,
              isActive: value !== null && value !== undefined,
            }
          }),
          specVersion: spec.spec_version,
          origin: spec.origin,
          updatedAt: spec.updated_at,
          source: 'agent_specs',
          chain: chainLabel,
          chainId,
        }
      }
      case 'actora_config_set':
        return {
          _writeOp: true,
          message: 'Config writes are owner-signed on the platform API — not available over MCP.',
          method: 'PATCH',
          endpoint: `/api/v1/agents/${ck}/${Number(args.agentId)}`,
          note: 'Send the owner JWT (Authorization: Bearer …) with { name, description, category, tags, capabilities } to update the AgentSpec.',
          chain: chainLabel,
          chainId,
        }

      // ── Endpoints (platform DB) ────────────────────
      case 'actora_endpoint_list': {
        const endpoints = await readAgentEndpointRows(ck, Number(args.agentId), false)
        return { agentId: Number(args.agentId), endpoints, source: 'agent_endpoints', chain: chainLabel, chainId }
      }
      case 'actora_endpoint_active': {
        const endpoints = await readAgentEndpointRows(ck, Number(args.agentId), true)
        return { agentId: Number(args.agentId), endpoints, source: 'agent_endpoints', chain: chainLabel, chainId }
      }
      case 'actora_endpoint_best_mcp': {
        const endpoints = await readAgentEndpointRows(ck, Number(args.agentId), true)
        const mcp = endpoints.find((e) => e.kind === 'mcp')
        return { agentId: Number(args.agentId), mcpUrl: mcp ? mcp.url : null, source: 'agent_endpoints', chain: chainLabel, chainId }
      }
      case 'actora_endpoint_status': {
        // T7：owner 维度聚合，直接复用 REST（同一查询，避免两处口径漂移）。
        const token = args.access_token as string
        if (!token) return { error: 'access_token required' }
        const res = await fetch(`http://127.0.0.1:${config.port}/api/v1/tenant/endpoints`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        if (!res.ok) return { error: `HTTP ${res.status}`, detail: (await res.text()).slice(0, 2000) }
        return res.json()
      }

      // ── Gateway ────────────────────────────────────
      case 'actora_gateway_tenant': {
        // 兼容两种取值来源：工具参数 access_token（与其余工具一致，Bearer 头会自动注入）
        // 与历史参数名 accessToken。
        const token = (args.access_token ?? args.accessToken) as string
        if (!token) return { error: 'access_token required' }
        const res = await fetch(`http://127.0.0.1:${config.port}/api/v1/tenant/me`, { headers: { Authorization: `Bearer ${token}` } })
        if (!res.ok) return { error: `HTTP ${res.status}`, detail: await res.text() }
        return res.json()
      }
      case 'actora_gateway_health':
        return {
          status: 'ok',
          time: new Date().toISOString(),
          chains: {
            bsc: { chainId: config.chainIdBsc, rpcUrl: CHAINS.bsc.rpcUrl, identityRegistry: config.identityRegistryBsc, subscriptionManager: config.subscriptionManagerBsc, a2aProtocol: config.a2aProtocolBsc, reputationRegistry: config.reputationRegistryBsc, configurationRegistry: config.configurationRegistryBsc, multiEndpoint: config.multiEndpointBsc },
            ethereum: { chainId: config.chainIdEthereum, rpcUrl: CHAINS.ethereum.rpcUrl, identityRegistry: config.identityRegistryEthereum, subscriptionManager: config.subscriptionManagerEthereum, a2aProtocol: config.a2aProtocolEthereum, reputationRegistry: config.reputationRegistryEthereum, configurationRegistry: config.configurationRegistryEthereum, multiEndpoint: config.multiEndpointEthereum },
            base: { chainId: config.chainIdBase, rpcUrl: CHAINS.base.rpcUrl, identityRegistry: config.identityRegistryBase, subscriptionManager: config.subscriptionManagerBase, a2aProtocol: config.a2aProtocolBase, reputationRegistry: config.reputationRegistryBase, configurationRegistry: config.configurationRegistryBase, multiEndpoint: config.multiEndpointBase },
          },
        }

      // ── Gateway Conversation & Tasks (P8/P9) ────────────────────────
      case 'actora_gateway_chat': {
        const message = args.message as string
        if (!message) return { error: 'message is required' }
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const body: Record<string, unknown> = { message }
        if (args.agent_id !== undefined) body.agentId = Number(args.agent_id)
        if (args.prompt !== undefined) body.prompt = args.prompt
        if (args.history !== undefined) body.history = args.history
        if (args.tenant_key_id !== undefined) body.tenantKeyId = args.tenant_key_id
        return collectChat(auth.headers, body)
      }
      case 'actora_gateway_create_session': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const body: Record<string, unknown> = {}
        if (args.agent_id !== undefined) body.agentId = Number(args.agent_id)
        if (args.title !== undefined) body.title = args.title
        return gatewayPost('/sessions', auth.headers, body)
      }
      case 'actora_gateway_create_task': {
        const sessionId = args.session_id as string
        const message = args.message as string
        if (!sessionId || !message) return { error: 'session_id and message are required' }
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const body: Record<string, unknown> = { message }
        if (args.agent_id !== undefined) body.agentId = Number(args.agent_id)
        if (args.prompt !== undefined) body.prompt = args.prompt
        if (args.tenant_key_id !== undefined) body.tenantKeyId = args.tenant_key_id
        return gatewayPost(`/sessions/${encodeURIComponent(sessionId)}/tasks`, auth.headers, body)
      }
      case 'actora_gateway_get_task': {
        const taskId = args.task_id as string
        if (!taskId) return { error: 'task_id is required' }
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        return gatewayGet(`/tasks/${encodeURIComponent(taskId)}`, auth.headers)
      }
      case 'actora_gateway_list_tasks': {
        const sessionId = args.session_id as string
        if (!sessionId) return { error: 'session_id is required' }
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        return gatewayGet(`/sessions/${encodeURIComponent(sessionId)}/tasks`, auth.headers)
      }
      case 'actora_gateway_cancel_task': {
        const taskId = args.task_id as string
        if (!taskId) return { error: 'task_id is required' }
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        return gatewayDelete(`/tasks/${encodeURIComponent(taskId)}`, auth.headers)
      }

      // ── Marketplace listing / endpoint (developer-facing) ───────────
      case 'actora_listing_get': {
        const chainKey = String(args.chain ?? 'bsc').toLowerCase()
        return gatewayGet(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}`, {})
      }
      case 'actora_listing_set': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const body: Record<string, unknown> = {}
        for (const key of ['endpoint', 'protocol', 'visibility', 'pricingType', 'paymentLinkUrl'] as const) {
          if (args[key] !== undefined) body[key] = args[key]
        }
        if (args.priceUsdCents !== undefined) body.priceUsdCents = Number(args.priceUsdCents)
        if (args.tags !== undefined) body.tags = args.tags
        const chainKey = String(args.chain ?? 'bsc').toLowerCase()
        return gatewayPut(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}`, auth.headers, body)
      }
      case 'actora_listing_price': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const body: Record<string, unknown> = {}
        if (args.pricingType !== undefined) body.pricingType = args.pricingType
        if (args.priceUsdCents !== undefined) body.priceUsdCents = Number(args.priceUsdCents)
        const chainKey = String(args.chain ?? 'bsc').toLowerCase()
        return gatewayPut(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}/pricing`, auth.headers, body)
      }
      case 'actora_listing_delist': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const chainKey = String(args.chain ?? 'bsc').toLowerCase()
        return gatewayDelete(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}`, auth.headers)
      }
      case 'actora_endpoint_probe': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const chainKey = String(args.chain ?? 'bsc').toLowerCase()
        return gatewayPost(`/agent-listings/${encodeURIComponent(chainKey)}/${Number(args.agentId)}/probe`, auth.headers, {})
      }

      case 'actora_payload_key_list': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const chain = args.chain ? `?chain=${encodeURIComponent(String(args.chain))}` : ''
        return gatewayGet(`/agents/payload-keys/by-agent/${Number(args.agentId)}${chain}`, auth.headers)
      }

      // ── Tenant (B-side) ─────────────────────────────────────────────
      case 'actora_tenant_plans': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        return gatewayGet('/tenant/plans', auth.headers)
      }
      case 'actora_tenant_usage': {
        const auth = gatewayAuthHeaders(args)
        if (auth.error) return { error: auth.error }
        const days = args.days === undefined ? 30 : Number(args.days)
        return gatewayGet(`/tenant/usage?days=${encodeURIComponent(String(days))}`, auth.headers)
      }

      default:
        return { error: `Unknown tool: ${name}`, availableTools: MCP_TOOLS.map(t => t.name) }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { error: msg, tool: name, chain: chainLabel }
  }
}

export { executeToolCall }
