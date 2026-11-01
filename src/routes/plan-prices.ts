// ---------------------------------------------------------------------------
// Actora Gateway — 订阅计划的美元定价（定价基准 = 美元）
// ---------------------------------------------------------------------------
//   GET    /api/v1/agents/:chain/:agentId/plans/:planId/price  → 读当前定价
//   PUT    /api/v1/agents/:chain/:agentId/plans/:planId/price  → 写美元价（作者）
//   DELETE /api/v1/agents/:chain/:agentId/plans/:planId/price  → 撤销美元价（回退汇率）
//
// 语义：
//   - 写入后法币轨**直接**按 priceUsdCents 收款（价格稳定，不随行情漂移）；
//   - 链上合约已冻结仍按 wei 收，所以链上计划只在 DB 存美元镜像；
//   - 中心化计划的 wei 价是内部计价单位，写入美元价时同步重算 price_wei，
//     保证 x402 / AA 通道与卡支付的「同一计划同一价」。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { config } from '../config'
import { getPool } from '../lib/db'
import { chainDataReader } from '../services/chain-data-reader'
import type { ChainKey } from '../services/chain-config'
import { nativeUsdPrice } from '../services/payout'
import { weiToCents } from '../services/stripe'
import {
  clearPlanUsdCents,
  getPlanUsdCents,
  isValidUsdCents,
  MAX_USD_CENTS,
  setPlanUsdCents,
  usdCentsToWei,
} from '../services/plan-usd-prices'
import { authorizeOwner, parseListingAgentId, parseListingChain } from './agent-listings'

const router = Router()

type PlanRef = { chain: string; agentId: number; planId: number }

function parsePlanId(value: unknown): number | null {
  const raw = String(value ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) ? id : null
}

function parseRef(req: Request, res: Response): PlanRef | null {
  const chain = parseListingChain(req.params.chain)
  if (!chain) {
    res.status(400).json({ error: `chain 必须是 bsc / ethereum / base / central` })
    return null
  }
  const agentId = parseListingAgentId(chain, req.params.agentId)
  if (agentId === null) {
    res.status(400).json({ error: chain === 'central' ? '中心化 agentId 必须是负整数' : 'agentId 必须是正整数' })
    return null
  }
  const planId = parsePlanId(req.params.planId)
  if (planId === null) {
    res.status(400).json({ error: 'planId 必须是非负整数' })
    return null
  }
  return { chain, agentId, planId }
}

/**
 * 计划是否存在，以及它的 wei 价（用于汇率折算的兜底展示）。
 * 中心化 → central_plans；链上 → 事件索引出来的 subscription_plans（与详情页同源）。
 */
async function readPlan(ref: PlanRef): Promise<{ priceWei: bigint } | null> {
  if (ref.chain === 'central') {
    const { rows } = await getPool().query(
      `SELECT price_wei FROM central_plans WHERE agent_id = $1 AND id = $2`,
      [ref.agentId, ref.planId]
    )
    if (!rows.length) return null
    return { priceWei: BigInt(String(rows[0].price_wei ?? '0')) }
  }
  const { rows } = await getPool().query(
    `SELECT price FROM subscription_plans WHERE chain = $1 AND agent_id = $2 AND plan_id = $3`,
    [ref.chain, ref.agentId, ref.planId]
  )
  if (rows.length) return { priceWei: BigInt(String(rows[0].price ?? '0')) }

  // 索引可能滞后或缺失（事件未回填 / 旧库仅部分行）。此时回链上读一次：
  // 否则作者会给「链上真实存在」的计划改价时拿到 404。agentId 必须对得上，
  // 避免把别的 agent 的 planId 当成自己的。
  try {
    const plan = await chainDataReader.getPlan(ref.chain as ChainKey, ref.planId)
    if (plan.agentId !== ref.agentId) return null
    return { priceWei: plan.price }
  } catch {
    return null
  }
}

/** 未设美元价时，用配置汇率把 wei 折成美分（与法币下单的回退口径一致）。 */
function derivedUsdCents(ref: PlanRef, priceWei: bigint): number | null {
  const rate = ref.chain === 'central' ? config.fiatTokenUsdPrice : nativeUsdPrice(ref.chain)
  return weiToCents(priceWei, rate)
}

// GET — 公开：计划当前的有效定价
router.get('/:chain/:agentId/plans/:planId/price', async (req: Request, res: Response) => {
  try {
    const ref = parseRef(req, res)
    if (!ref) return
    const plan = await readPlan(ref)
    if (!plan) {
      res.status(404).json({ error: 'Plan not found' })
      return
    }
    const priceUsdCents = await getPlanUsdCents(ref.chain, ref.agentId, ref.planId)
    res.json({
      chain: ref.chain,
      agentId: ref.agentId,
      planId: ref.planId,
      // 美元价为权威值；null = 尚未按美元定价（法币按下单时汇率折算）
      priceUsdCents,
      effectiveUsdCents: priceUsdCents ?? derivedUsdCents(ref, plan.priceWei),
      priceWei: String(plan.priceWei),
      source: priceUsdCents === null ? 'derived' : 'usd',
      maxUsdCents: MAX_USD_CENTS,
    })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// PUT — 作者改价（美元为准）
router.put('/:chain/:agentId/plans/:planId/price', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const ref = parseRef(req, res)
    if (!ref) return
    const priceUsdCents = req.body?.priceUsdCents
    if (!isValidUsdCents(priceUsdCents)) {
      res.status(400).json({ error: `priceUsdCents 必须是 0 ~ ${MAX_USD_CENTS} 的整数（单位：美分）` })
      return
    }

    const gate = await authorizeOwner(req, ref.chain as 'bsc' | 'ethereum' | 'base' | 'central', ref.agentId)
    if (!gate.ok) {
      res.status(gate.status).json({ error: gate.code, message: gate.message })
      return
    }

    const plan = await readPlan(ref)
    if (!plan) {
      res.status(404).json({ error: 'Plan not found' })
      return
    }

    // 中心化计划：wei 是从属镜像（x402 / AA 通道按 wei 收），必须一起重算。
    if (ref.chain === 'central') {
      const priceWei = usdCentsToWei(priceUsdCents, config.fiatTokenUsdPrice)
      if (priceWei === null) {
        res.status(503).json({ error: 'FIAT_TOKEN_USD_PRICE 未配置，无法把美元价换算成内部计价单位' })
        return
      }
      await getPool().query(
        `UPDATE central_plans SET price_wei = $1 WHERE agent_id = $2 AND id = $3`,
        [String(priceWei), ref.agentId, ref.planId]
      )
    }

    await setPlanUsdCents({
      chain: ref.chain,
      agentId: ref.agentId,
      planId: ref.planId,
      priceUsdCents,
      updatedBy: gate.address,
    })

    res.json({
      chain: ref.chain,
      agentId: ref.agentId,
      planId: ref.planId,
      priceUsdCents,
      source: 'usd',
      // 链上计划的可收取 wei 由合约决定，这里只回显，便于前端提示「链上与卡支付同价」。
      priceWei: ref.chain === 'central' ? undefined : String(plan.priceWei),
    })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// DELETE — 撤销美元定价，回退到「wei × 汇率」
router.delete('/:chain/:agentId/plans/:planId/price', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const ref = parseRef(req, res)
    if (!ref) return
    const gate = await authorizeOwner(req, ref.chain as 'bsc' | 'ethereum' | 'base' | 'central', ref.agentId)
    if (!gate.ok) {
      res.status(gate.status).json({ error: gate.code, message: gate.message })
      return
    }
    const cleared = await clearPlanUsdCents(ref.chain, ref.agentId, ref.planId)
    if (!cleared) {
      res.status(404).json({ error: 'No USD price set for this plan' })
      return
    }
    res.json({ success: true, source: 'derived' })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
