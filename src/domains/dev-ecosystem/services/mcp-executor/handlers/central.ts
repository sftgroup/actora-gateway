// ---------------------------------------------------------------------------
// Actora Gateway — MCP centralized agent handlers (off-chain gateway DB)
// ---------------------------------------------------------------------------

import { config } from '../../../../../config'
import { getPool } from '../../../../../lib/db'
import { isEvmAddress } from '../../../../../lib/address'
import { hasSubscriptionAccess } from '../../../../../entries/u3-http-clients/payments'
import { gatewayAuthHeaders, gatewayPatch, gatewayPost } from '../gateway-client'
import type { ToolHandler } from '../types'

export const centralHandlers: Record<string, ToolHandler> = {
  'actora_central_agent_list': async ({ args }) => {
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
  },
  'actora_central_subscription_check': async ({ args }) => {
    const subscriber = String(args.subscriber ?? '')
    if (!isEvmAddress(subscriber)) {
      return { error: 'subscriber must be a valid 0x wallet address' }
    }
    const agentId = Number(args.agentId)
    const active = await hasSubscriptionAccess(subscriber, agentId, 'bsc')
    return { active, subscriber, agentId }
  },
  'actora_central_agent_create': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const body: Record<string, unknown> = { name: String(args.name ?? '') }
    if (!body.name) return { error: 'name is required' }
    for (const k of ['description', 'tags', 'capabilities', 'skills', 'category'] as const) {
      if (args[k] !== undefined) body[k] = args[k]
    }
    return gatewayPost('/agents/central', auth.headers, body)
  },
  'actora_central_agent_update': async ({ args }) => {
    const agentId = Number(args.agentId)
    if (!Number.isInteger(agentId)) return { error: 'agentId is required' }
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const body: Record<string, unknown> = {}
    for (const k of ['name', 'description', 'tags', 'capabilities', 'skills', 'category', 'isActive'] as const) {
      if (args[k] !== undefined) body[k] = args[k]
    }
    return gatewayPatch(`/agents/central/${agentId}`, auth.headers, body)
  },
  'actora_central_subscription_subscribe': async ({ args }) => {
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
  },
}
