import { Router, Request, Response } from 'express'
import { getPool } from '../../lib/db'
import { agentOwnerLlmPort } from '../../shared/contracts'
import { SANDBOX_MIN_SELF_TESTS } from './limits'

// ── 上线预检与迁移（M4）───────────────────────────────────────────────────
// 预检 5 项全绿才允许「上线」：探测通过、有只读工具、自测成功 ≥3 次、
// 收款地址可用、至少一条价格。上线本身仍由用户钱包在 Studio 里签
// `register()`（沙盒阶段零 gas，上链那一步的 gas 自付）；本接口只做
// 资格判定与 sandbox→chain 的归属绑定，日志按沙盒 agent_id 保留。

export interface PreflightCheck {
  key: string
  ok: boolean
  detail: string
}

/** 非阻断提示：不阻止上线，但影响上线后的外部调用能力。 */
export interface PreflightWarning {
  key: string
  detail: string
}

export interface SandboxRow {
  id: number
  owner: string
  name: string
  sandbox_state: Record<string, unknown> | null
  superseded_by: number | null
}

/** 取沙盒行并完成负 ID / 归属 / 已上线校验；失败时已写好响应，返回 null。 */
export async function requireSandbox(req: Request, res: Response): Promise<SandboxRow | null> {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'UNAUTHORIZED' })
    return null
  }
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id >= 0) {
    res.status(400).json({ error: 'INVALID_ID', message: 'sandbox agent id must be a negative integer' })
    return null
  }
  const { rows } = await getPool().query(
    `SELECT id, owner, name, sandbox_state, superseded_by FROM agents
      WHERE chain = 'sandbox' AND id = $1 AND source = 'sandbox'`,
    [id]
  )
  const agent = rows[0] as SandboxRow | undefined
  if (!agent) {
    res.status(404).json({ error: 'SANDBOX_AGENT_NOT_FOUND' })
    return null
  }
  if (String(agent.owner).toLowerCase() !== tenant.walletAddress.toLowerCase()) {
    res.status(403).json({ error: 'NOT_OWNER', message: 'Only the owner can manage this sandbox agent' })
    return null
  }
  if (agent.superseded_by) {
    res.status(409).json({
      error: 'ALREADY_PUBLISHED',
      message: 'Sandbox agent has been published',
      publishedAgentId: agent.superseded_by,
    })
    return null
  }
  return agent
}

export async function computePreflight(
  agent: SandboxRow,
): Promise<{ checks: PreflightCheck[]; warnings: PreflightWarning[]; ready: boolean }> {
  const state = agent.sandbox_state ?? {}
  const probe = (state.probe ?? null) as { ok?: boolean; toolCount?: number; readOnlyToolCount?: number; errorCode?: string } | null
  const payout = typeof state.payoutAddress === 'string' ? state.payoutAddress : ''
  const price = Number(state.priceUsdCents)

  const [{ rows }, hasLlmKey] = await Promise.all([
    getPool().query(
      `SELECT COUNT(*)::int AS ok_calls
         FROM sandbox_test_runs
        WHERE agent_id = $1 AND LOWER(owner) = LOWER($2)
          AND method = 'tools/call' AND ok = true AND source = 'self'`,
      [agent.id, agent.owner]
    ),
    agentOwnerLlmPort().hasDefaultLlmKey(agent.owner),
  ])
  const okCalls = Number(rows[0]?.ok_calls ?? 0)

  const checks: PreflightCheck[] = [
    {
      key: 'probe',
      ok: probe?.ok === true,
      detail: probe?.ok === true ? `${probe.toolCount ?? 0} tools` : (probe?.errorCode ?? 'not_probed'),
    },
    {
      key: 'read_only_tool',
      ok: Number(probe?.readOnlyToolCount ?? 0) > 0,
      detail: `${Number(probe?.readOnlyToolCount ?? 0)} read-only`,
    },
    {
      key: 'self_tests',
      ok: okCalls >= SANDBOX_MIN_SELF_TESTS,
      detail: `${okCalls}/${SANDBOX_MIN_SELF_TESTS}`,
    },
    {
      key: 'payout_address',
      ok: /^0x[0-9a-fA-F]{40}$/.test(payout),
      detail: payout || 'missing',
    },
    {
      key: 'pricing',
      ok: Number.isInteger(price) && price > 0,
      detail: Number.isInteger(price) && price > 0 ? `$${(price / 100).toFixed(2)}` : 'missing',
    },
  ]

  // LLM Key 只做非阻断警告：没有它仍可上线服务已登录用户，
  // 但游客与 x402 调用需要可执行的模型（默认 BYOK 密钥，或发布后对该 Agent
  // 开启平台模型兜底），否则返回 developer_llm_key_required。
  const warnings: PreflightWarning[] = hasLlmKey ? [] : [{ key: 'llm_key', detail: 'missing' }]

  return { checks, warnings, ready: checks.every((c) => c.ok) }
}

const router = Router()

router.get('/agents/:id/preflight', async (req: Request, res: Response) => {
  const agent = await requireSandbox(req, res)
  if (!agent) return

  const preflight = await computePreflight(agent)
  res.json({
    agentId: agent.id,
    endpoint: typeof agent.sandbox_state?.endpoint === 'string' ? agent.sandbox_state.endpoint : '',
    ...preflight,
  })
})

export default router
