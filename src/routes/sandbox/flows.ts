import { Router, Request, Response } from 'express'
import { getPool } from '../../lib/db'
import { PENDING_RAIL } from '../../shared/a2a-ref'

// ── 调用流水（M5）──────────────────────────────────────────────────────────
// 开发者视角的「这个 Agent 被谁、以什么方式调用过」：
//   · 沙盒阶段：sandbox_test_runs 里的只读自测（试用调用）；
//   · 上线之后：追加 a2a_pay_log 的真实按次付费（金额 / txHash / payer）。
// 已上线的沙盒行仍可查（requireSandbox 会按 409 拒绝，故这里单独做归属校验）。

const FLOWS_DEFAULT_LIMIT = 50
const FLOWS_MAX_LIMIT = 200

export function isoString(value: unknown): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

const router = Router()

router.get('/agents/:id/flows', async (req: Request, res: Response) => {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'UNAUTHORIZED' })
    return
  }

  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id >= 0) {
    res.status(400).json({ error: 'INVALID_ID', message: 'sandbox agent id must be a negative integer' })
    return
  }

  const limit = Number(req.query.limit ?? FLOWS_DEFAULT_LIMIT)
  if (!Number.isInteger(limit) || limit < 1 || limit > FLOWS_MAX_LIMIT) {
    res.status(400).json({ error: 'INVALID_LIMIT', message: `limit must be an integer between 1 and ${FLOWS_MAX_LIMIT}` })
    return
  }

  const { rows } = await getPool().query(
    `SELECT id, owner, superseded_by FROM agents
      WHERE chain = 'sandbox' AND id = $1 AND source = 'sandbox'`,
    [id]
  )
  const agent = rows[0] as { id: number; owner: string; superseded_by: number | null } | undefined
  if (!agent) {
    res.status(404).json({ error: 'SANDBOX_AGENT_NOT_FOUND' })
    return
  }
  if (String(agent.owner).toLowerCase() !== tenant.walletAddress.toLowerCase()) {
    res.status(403).json({ error: 'NOT_OWNER', message: 'Only the owner can view this sandbox agent' })
    return
  }

  const publishedAgentId = agent.superseded_by ? Number(agent.superseded_by) : null
  const pool = getPool()

  const [trialRows, paidRows] = await Promise.all([
    pool.query(
      `SELECT id, method, tool, ok, latency_ms, error_code, source, request, response, created_at
         FROM sandbox_test_runs
        WHERE agent_id = $1 AND LOWER(owner) = LOWER($2)
        ORDER BY created_at DESC, id DESC
        LIMIT $3`,
      [id, agent.owner, limit]
    ),
    publishedAgentId
      ? pool.query(
          `SELECT id, payer, amount_wei, token, rail, ref_id,
                  price_usd_cents, chain, tx_hash, user_op_hash, created_at
             FROM a2a_pay_log
            WHERE agent_id = $1 AND (rail IS NULL OR rail <> $2)
            ORDER BY created_at DESC, id DESC
            LIMIT $3`,
          [publishedAgentId, PENDING_RAIL, limit]
        )
      : Promise.resolve({ rows: [] as Array<Record<string, unknown>> }),
  ])

  res.json({
    sandboxId: id,
    publishedAgentId,
    trial: trialRows.rows.map((row: Record<string, unknown>) => ({
      id: Number(row.id),
      method: row.method,
      tool: row.tool ?? null,
      ok: row.ok === true,
      latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
      errorCode: row.error_code ?? null,
      source: row.source === 'trial' ? 'trial' : 'self',
      request: row.request ?? null,
      response: row.response ?? null,
      createdAt: isoString(row.created_at),
    })),
    paid: paidRows.rows.map((row: Record<string, unknown>) => ({
      id: Number(row.id),
      payer: row.payer,
      amountWei: String(row.amount_wei),
      token: row.token ?? null,
      rail: row.rail ?? null,
      refId: row.ref_id ?? null,
      priceUsdCents: row.price_usd_cents === null || row.price_usd_cents === undefined
        ? null
        : Number(row.price_usd_cents),
      chain: row.chain ?? null,
      txHash: row.tx_hash ?? null,
      userOpHash: row.user_op_hash ?? null,
      createdAt: isoString(row.created_at),
    })),
  })
})

export default router
