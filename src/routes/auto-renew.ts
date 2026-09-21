// ---------------------------------------------------------------------------
// Actora Gateway — Auto-Renew Routes (t9, ERC-4337)
// ---------------------------------------------------------------------------
// 链上订阅自动续订（ERC-4337 session key 授权 + 服务端定时续订）。挂载于
// /billing 受保护路由，subscriber = 已认证钱包（req.tenant.walletAddress）。
//   GET  /billing/auto-renew           我的自动续订列表（含账户资金视图）
//   POST /billing/auto-renew/enable    开启：创建 session + 部署账户 → 返回 digest
//   POST /billing/auto-renew/confirm   提交 eth_sign 签名 → 上链授权生效
//   POST /billing/auto-renew/resume    恢复被暂停（失败护栏/资金不足）的自动续订
//   POST /billing/auto-renew/revoke    链上撤销 session（owner 签名 disable UserOp 上链）
//   POST /billing/auto-renew/disable   停用（本地；返回 disableUserOpHash 供 revoke 上链）
//
// 所有写接口接受可选 `chain`（oxachain / bsc / ethereum / base，缺省 oxachain）：
// subscription_id / plan_id 只在链内唯一，**调用方必须传订阅实际所在链**，否则会
// 命中别的链的同号订阅（错价）。未部署 AA 栈的链会被拒（422），不会回退 OxaChain。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { isEvmAddress } from '../lib/address'
import {
  createAutoRenew,
  confirmAutoRenew,
  disableAutoRenew,
  revokeAutoRenew,
  resumeAutoRenew,
  listAutoRenew,
  getAccountFunding,
  isAutoRenewEnabled,
  isAaChain,
  aaChainSupported,
} from '../services/aa-autorenew'
import { log } from '../services/chain-data-reader'

const router = Router()

/** 未启用自动续订时统一 503 */
function requireEnabled(req: Request, res: Response, next: () => void): void {
  if (!isAutoRenewEnabled()) {
    res.status(503).json({ error: 'Auto-renew (ERC-4337) is not enabled on this gateway' })
    return
  }
  next()
}

/**
 * 从请求体提取可选 chain。
 * 不在路由层校验取值 —— 交给 resolveAutoRenewChain（未知链 400 / 未部署 AA 栈 422），
 * 保证「绝不回退 OxaChain」的判定只有一处。
 */
function optionalChain(body: any): { chain?: string } {
  return body?.chain ? { chain: String(body.chain) } : {}
}

// GET /billing/auto-renew
router.get('/auto-renew', async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const subscriber = req.tenant.walletAddress as string
    const rows = await listAutoRenew(subscriber)
    // 附加智能账户资金视图（充值引导）。资金读取**按登记行所在链**：
    // 未部署 AA 栈的链无法读取（跳过，绝不拿 OxaChain 的余额冒充）。
    const withFunding = await Promise.all(
      rows.map(async (row) => {
        const chain = row.chain
        const funding =
          row.account_address && isAaChain(chain) && aaChainSupported(chain)
            ? await getAccountFunding(row.account_address, chain).catch(() => null)
            : null
        // BigInt 需转字符串，否则 res.json 抛序列化错误
        return {
          ...row,
          funding: funding
            ? {
                nativeWei: funding.nativeWei.toString(),
                epDepositWei: funding.epDepositWei.toString(),
                escrowWei: funding.escrowWei.toString(),
              }
            : null,
        }
      }),
    )
    res.json({ rows: withFunding })
  } catch (err) {
    log.error(`auto-renew list failed: ${(err as Error).message}`)
    res.status(500).json({ error: (err as Error).message })
  }
})

// POST /billing/auto-renew/enable
router.post('/auto-renew/enable', requireEnabled, async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const subscriber = req.tenant.walletAddress as string
    const { agentId, planId, subscriptionId, planPriceWei, rail } = req.body ?? {}
    if (!agentId || !planId || !subscriptionId) {
      res.status(400).json({ error: 'agentId, planId, subscriptionId required' })
      return
    }
    // rail='chain'（默认）锚点 = chain_subscriptions.subscription_id，需带一期价格；
    // rail='x402' 锚点 = fiat_subscriptions.id，价格由网关按 subscription_plans.price 自取
    if (rail && rail !== 'chain' && rail !== 'x402') {
      res.status(400).json({ error: "rail must be 'chain' or 'x402'" })
      return
    }
    if ((!rail || rail === 'chain') && !planPriceWei) {
      res.status(400).json({ error: 'planPriceWei required for chain rail' })
      return
    }
    const result = await createAutoRenew({
      subscriber,
      agentId: Number(agentId),
      planId: Number(planId),
      subscriptionId: Number(subscriptionId),
      ...(planPriceWei ? { planPriceWei: String(planPriceWei) } : {}),
      ...(rail ? { rail: rail as 'chain' | 'x402' } : {}),
      ...optionalChain(req.body),
    })
    res.json(result)
  } catch (err) {
    log.error(`auto-renew enable failed: ${(err as Error).message}`)
    res.status((err as Error & { status?: number }).status ?? 500).json({ error: (err as Error).message })
  }
})

// POST /billing/auto-renew/confirm
router.post('/auto-renew/confirm', requireEnabled, async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const subscriber = req.tenant.walletAddress as string
    const { agentId, planId, ownerSignature } = req.body ?? {}
    if (!agentId || !planId || !ownerSignature) {
      res.status(400).json({ error: 'agentId, planId, ownerSignature required' })
      return
    }
    if (!/^0x[0-9a-fA-F]{130}$/.test(String(ownerSignature))) {
      res.status(400).json({ error: 'ownerSignature must be a 65-byte hex signature' })
      return
    }
    const result = await confirmAutoRenew({
      subscriber,
      agentId: Number(agentId),
      planId: Number(planId),
      ownerSignature: String(ownerSignature),
      ...optionalChain(req.body),
    })
    res.json(result)
  } catch (err) {
    log.error(`auto-renew confirm failed: ${(err as Error).message}`)
    // 透出 service 的 status（未知链 400 / 未部署 AA 栈 422），其余 500
    res.status((err as Error & { status?: number }).status ?? 500).json({ error: (err as Error).message })
  }
})

// POST /billing/auto-renew/resume
router.post('/auto-renew/resume', async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const subscriber = req.tenant.walletAddress as string
    const { agentId, planId } = req.body ?? {}
    if (!agentId || !planId) {
      res.status(400).json({ error: 'agentId, planId required' })
      return
    }
    await resumeAutoRenew({
      subscriber,
      agentId: Number(agentId),
      planId: Number(planId),
      ...optionalChain(req.body),
    })
    res.json({ ok: true })
  } catch (err) {
    log.error(`auto-renew resume failed: ${(err as Error).message}`)
    res.status((err as Error & { status?: number }).status ?? 500).json({ error: (err as Error).message })
  }
})

// POST /billing/auto-renew/revoke — 链上撤销 session（owner 签名 disable UserOp 上链；L12 残留自愈）
router.post('/auto-renew/revoke', requireEnabled, async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const subscriber = req.tenant.walletAddress as string
    const { agentId, planId, disableUserOpHash, ownerSignature, accountAddress, sessionId } = req.body ?? {}
    if (!agentId || !planId || !disableUserOpHash || !ownerSignature) {
      res.status(400).json({ error: 'agentId, planId, disableUserOpHash, ownerSignature required' })
      return
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(disableUserOpHash))) {
      res.status(400).json({ error: 'disableUserOpHash must be a 32-byte hex hash' })
      return
    }
    if (!/^0x[0-9a-fA-F]{130}$/.test(String(ownerSignature))) {
      res.status(400).json({ error: 'ownerSignature must be a 65-byte hex signature' })
      return
    }
    // L12 残留兜底：登记表行被清空时，enable 响应回传 accountAddress/disableSessionId
    if (accountAddress && !isEvmAddress(String(accountAddress))) {
      res.status(400).json({ error: 'accountAddress must be a 20-byte hex address' })
      return
    }
    if (sessionId && !/^0x[0-9a-fA-F]{64}$/.test(String(sessionId))) {
      res.status(400).json({ error: 'sessionId must be a 32-byte hex value' })
      return
    }
    const result = await revokeAutoRenew({
      subscriber,
      agentId: Number(agentId),
      planId: Number(planId),
      disableUserOpHash: String(disableUserOpHash),
      ownerSignature: String(ownerSignature),
      ...(accountAddress ? { accountAddress: String(accountAddress) } : {}),
      ...(sessionId ? { sessionId: String(sessionId) } : {}),
      ...optionalChain(req.body),
    })
    res.json(result)
  } catch (err) {
    log.error(`auto-renew revoke failed: ${(err as Error).message}`)
    res.status((err as Error & { status?: number }).status ?? 500).json({ error: (err as Error).message })
  }
})

// POST /billing/auto-renew/disable
router.post('/auto-renew/disable', async (req: Request, res: Response) => {
  try {
    if (!req.tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const subscriber = req.tenant.walletAddress as string
    const { agentId, planId } = req.body ?? {}
    if (!agentId || !planId) {
      res.status(400).json({ error: 'agentId, planId required' })
      return
    }
    const result = await disableAutoRenew({
      subscriber,
      agentId: Number(agentId),
      planId: Number(planId),
      ...optionalChain(req.body),
    })
    res.json(result)
  } catch (err) {
    log.error(`auto-renew disable failed: ${(err as Error).message}`)
    res.status((err as Error & { status?: number }).status ?? 500).json({ error: (err as Error).message })
  }
})

export default router
