// ---------------------------------------------------------------------------
// Actora Gateway — 花费策略 + 人工审批（P6.2 / WS8）
// ---------------------------------------------------------------------------
// 全部需登录（apiKeyAuth + authMiddleware，主体为钱包地址 tenant.walletAddress）：
//   GET    /api/v1/spend-policy                 我的全部链策略
//   GET    /api/v1/spend-policy/:chain          单链策略 + 派生的 Gator caveat 组合
//   PUT    /api/v1/spend-policy/:chain          写入 / 更新策略（规范校验，非法 400）
//   DELETE /api/v1/spend-policy/:chain          停用策略（保留记录）
//   POST   /api/v1/spend-policy/check           按策略校验一笔支出（dry-run，不落流水）
//   GET    /api/v1/spend-policy/approvals       超额审批队列
//   POST   /api/v1/spend-policy/approvals/:id/decide   approve / reject
//   GET    /api/v1/spend-policy/session         按次 session 授权状态
//   POST   /api/v1/spend-policy/session/enable  创建 session + 返回 owner 待签 digest
//   POST   /api/v1/spend-policy/session/confirm 提交 owner 签名（enable 上链）
//   POST   /api/v1/spend-policy/session/revoke  两段式撤销：无签名=返回 digest，有签名=上链
//
// caveat 组合只是「给外部钱包建 ERC-7715 grant 用的描述」（enforcer 名称 + ABI
// terms）；平台侧的强制点在 authorizeSpend（自动代付前），二者共用同一份策略。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import {
  GATOR_ENFORCERS,
  SpendPolicyError,
  authorizeSpend,
  decideSpendApproval,
  listSpendApprovals,
  listSpendPolicies,
  loadSpendPolicy,
  normalizeSpendPolicy,
  saveSpendPolicy,
  toGatorCaveats,
  type SpendChain,
  SPEND_CHAINS,
} from '../services/spend-policy'
import {
  confirmSpendSession,
  createSpendSession,
  getSpendSession,
  prepareSpendSessionRevoke,
  revokeSpendSession,
} from '../services/aa-session'

const router = Router()

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: code, message })
}

/** 认证主体：钱包地址（authMiddleware 写入 tenant.walletAddress）。 */
function requester(req: Request): string | null {
  const user = (req as any).user
  const tenant = (req as any).tenant
  const raw = user?.address ?? user?.walletAddress ?? tenant?.walletAddress ?? ''
  return raw ? String(raw).toLowerCase() : null
}

function parseChainParam(raw: unknown): SpendChain | null {
  const key = String(raw ?? '').trim().toLowerCase()
  return (SPEND_CHAINS as readonly string[]).includes(key) ? (key as SpendChain) : null
}

router.use(apiKeyAuth, authMiddleware)

router.get('/', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  try {
    res.json({ policies: await listSpendPolicies(subscriber) })
  } catch (err: any) {
    console.error('[spend-policy] list failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '读取花费策略失败')
  }
})

// 注意：必须放在 `/:chain` 之前，否则 /approvals 会被当成 chain 参数。
router.get('/approvals', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined
    const limit = req.query.limit ? Number(req.query.limit) : undefined
    res.json({ approvals: await listSpendApprovals(subscriber, { status, limit }) })
  } catch (err: any) {
    console.error('[spend-policy] approvals failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '读取审批队列失败')
  }
})

// ── 按次调用 session 授权（2026-10-22：取代 x402 预充值余额）──────────────
// 必须放在 `/:chain` 之前，否则 /session 会被当成 chain 参数。

router.get('/session', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  try {
    res.json({ sessions: await getSpendSession(subscriber) })
  } catch (err: any) {
    console.error('[spend-session] list failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '读取 session 授权失败')
  }
})

router.post('/session/enable', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const body = (req.body ?? {}) as Record<string, unknown>
  try {
    const result = await createSpendSession({
      subscriber,
      chain: typeof body.chain === 'string' ? body.chain : undefined,
      policy: body.policy,
    })
    res.json(result)
  } catch (err: any) {
    if (err instanceof SpendPolicyError) return fail(res, err.status, err.code, err.message)
    const status = Number(err?.status) || 500
    if (status >= 500) console.error('[spend-session] enable failed:', err?.message ?? err)
    fail(res, status, status === 400 ? 'INVALID_POLICY' : 'SESSION_ENABLE_FAILED', err?.message ?? '创建 session 授权失败')
  }
})

router.post('/session/confirm', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const body = (req.body ?? {}) as Record<string, unknown>
  const ownerSignature = String(body.ownerSignature ?? '').trim()
  if (!/^0x[0-9a-fA-F]{130}$/.test(ownerSignature)) {
    return fail(res, 400, 'INVALID_SIGNATURE', 'ownerSignature 必须是 65 字节十六进制（0x + 130 hex）')
  }
  try {
    const result = await confirmSpendSession({
      subscriber,
      chain: typeof body.chain === 'string' ? body.chain : undefined,
      ownerSignature,
    })
    res.json(result)
  } catch (err: any) {
    const status = Number(err?.status) || 500
    if (status >= 500) console.error('[spend-session] confirm failed:', err?.message ?? err)
    fail(res, status, 'SESSION_CONFIRM_FAILED', err?.message ?? '确认 session 授权失败')
  }
})

router.post('/session/revoke', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const body = (req.body ?? {}) as Record<string, unknown>
  const chain = typeof body.chain === 'string' ? body.chain : undefined
  const ownerSignature = typeof body.ownerSignature === 'string' ? body.ownerSignature.trim() : ''
  const userOpHash = typeof body.userOpHash === 'string' ? body.userOpHash.trim() : undefined

  // 两段式：不带 ownerSignature = 冻结撤销 op 并返回 digest；带了 = 提交上链。
  if (!ownerSignature) {
    try {
      res.json(await prepareSpendSessionRevoke({ subscriber, chain }))
    } catch (err: any) {
      const status = Number(err?.status) || 500
      if (status >= 500) console.error('[spend-session] revoke prepare failed:', err?.message ?? err)
      fail(res, status, status === 404 ? 'NO_SESSION' : 'SESSION_REVOKE_PREPARE_FAILED', err?.message ?? '准备撤销失败')
    }
    return
  }

  if (!/^0x[0-9a-fA-F]{130}$/.test(ownerSignature)) {
    return fail(res, 400, 'INVALID_SIGNATURE', 'ownerSignature 必须是 65 字节十六进制（0x + 130 hex）')
  }
  if (userOpHash !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(userOpHash)) {
    return fail(res, 400, 'INVALID_USER_OP_HASH', 'userOpHash 必须是 32 字节十六进制（0x + 64 hex）')
  }
  try {
    res.json(await revokeSpendSession({ subscriber, chain, ownerSignature, userOpHash }))
  } catch (err: any) {
    const status = Number(err?.status) || 500
    if (status >= 500) console.error('[spend-session] revoke failed:', err?.message ?? err)
    fail(res, status, status === 404 ? 'NO_SESSION' : 'SESSION_REVOKE_FAILED', err?.message ?? '撤销 session 授权失败')
  }
})

router.get('/:chain', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const chain = parseChainParam(req.params.chain)
  if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${SPEND_CHAINS.join(' / ')}`)
  try {
    const row = await loadSpendPolicy(subscriber, chain)
    if (!row) return fail(res, 404, 'POLICY_NOT_FOUND', '该链尚未配置花费策略')
    res.json({
      chain,
      enabled: row.enabled,
      policy: row.policy,
      // 外部钱包建 grant 时直接使用；enforcer 合约地址由 Delegation Framework 地址表解析。
      caveats: toGatorCaveats(row.policy, chain),
      enforcers: GATOR_ENFORCERS,
    })
  } catch (err: any) {
    if (err instanceof SpendPolicyError) return fail(res, err.status, err.code, err.message)
    console.error('[spend-policy] get failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '读取花费策略失败')
  }
})

router.put('/:chain', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const chain = parseChainParam(req.params.chain)
  if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${SPEND_CHAINS.join(' / ')}`)
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const policy = normalizeSpendPolicy(body.policy ?? body)
    const enabled = body.enabled === undefined ? true : Boolean(body.enabled)
    await saveSpendPolicy(subscriber, chain, policy, enabled)
    res.json({ chain, enabled, policy, caveats: toGatorCaveats(policy, chain) })
  } catch (err: any) {
    if (err instanceof SpendPolicyError) return fail(res, err.status, err.code, err.message)
    console.error('[spend-policy] save failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '保存花费策略失败')
  }
})

router.delete('/:chain', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const chain = parseChainParam(req.params.chain)
  if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${SPEND_CHAINS.join(' / ')}`)
  try {
    const row = await loadSpendPolicy(subscriber, chain)
    if (!row) return fail(res, 404, 'POLICY_NOT_FOUND', '该链尚未配置花费策略')
    await saveSpendPolicy(subscriber, chain, row.policy, false)
    res.json({ chain, enabled: false })
  } catch (err: any) {
    if (err instanceof SpendPolicyError) return fail(res, err.status, err.code, err.message)
    console.error('[spend-policy] disable failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '停用花费策略失败')
  }
})

router.post('/check', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const body = (req.body ?? {}) as Record<string, unknown>
  const chain = parseChainParam(body.chain)
  if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${SPEND_CHAINS.join(' / ')}`)
  const target = String(body.target ?? '').trim()
  if (!target) return fail(res, 400, 'INVALID_TARGET', 'target 必填')
  const amountWei = String(body.amountWei ?? '').trim()
  if (!/^\d+$/.test(amountWei)) return fail(res, 400, 'INVALID_AMOUNT', 'amountWei 必须是非负十进制整数字符串')

  try {
    const gate = await authorizeSpend(
      subscriber,
      {
        chain,
        target,
        amountWei,
        refId: typeof body.refId === 'string' ? body.refId : undefined,
        targetAgentId: Number.isInteger(Number(body.targetAgentId)) ? Number(body.targetAgentId) : undefined,
      },
      { subscribed: body.subscribed === true },
    )
    res.json(gate)
  } catch (err: any) {
    console.error('[spend-policy] check failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '花费策略校验失败')
  }
})

router.post('/approvals/:id/decide', async (req: Request, res: Response) => {
  const subscriber = requester(req)
  if (!subscriber) return fail(res, 403, 'NO_WALLET', '当前登录态没有钱包地址')
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'INVALID_ID', '审批 id 非法')
  const decision = String((req.body ?? {}).decision ?? '').trim().toLowerCase()
  if (decision !== 'approve' && decision !== 'reject') {
    return fail(res, 400, 'INVALID_DECISION', "decision 必须是 'approve' 或 'reject'")
  }
  try {
    const row = await decideSpendApproval(subscriber, id, decision)
    if (!row) return fail(res, 404, 'APPROVAL_NOT_FOUND', '待审批记录不存在或已处理')
    res.json({ approval: row })
  } catch (err: any) {
    console.error('[spend-policy] decide failed:', err?.message ?? err)
    fail(res, 500, 'INTERNAL', '处理审批失败')
  }
})

export default router
