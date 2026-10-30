// ---------------------------------------------------------------------------
// Actora Gateway — 调用回执查询（迁移 065）
// ---------------------------------------------------------------------------
// 回执是公开凭证：任何人拿 receiptId 都可以回查并让平台验签
// （验签只证明「平台签发过这张回执且字段未被改动」）。
// 列表必须至少给一个过滤条件（chain / agentId / subject），避免全表扫描。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getReceipt, listReceipts, verifyReceipt } from '../services/receipts'

const router = Router()

// GET /api/v1/receipts/:receiptId — 单张回执 + 验签结果
router.get('/:receiptId', async (req: Request, res: Response) => {
  const receipt = await getReceipt(req.params.receiptId)
  if (!receipt) {
    return res.status(404).json({ error: 'Receipt not found', code: 'RECEIPT_NOT_FOUND' })
  }
  const verification = await verifyReceipt(receipt)
  res.json({ receipt, verification })
})

// GET /api/v1/receipts?chain=&agentId=&subject=&limit=&before=
router.get('/', async (req: Request, res: Response) => {
  const chain = typeof req.query.chain === 'string' ? req.query.chain : undefined
  const subject = typeof req.query.subject === 'string' ? req.query.subject : undefined
  const before = typeof req.query.before === 'string' ? req.query.before : undefined
  const rawAgentId = req.query.agentId

  let agentId: number | undefined
  if (rawAgentId !== undefined) {
    agentId = Number(rawAgentId)
    if (!Number.isInteger(agentId)) {
      return res.status(400).json({ error: 'agentId must be an integer', code: 'INVALID_AGENT_ID' })
    }
  }

  if (!chain && agentId === undefined && !subject) {
    return res.status(400).json({
      error: 'chain, agentId or subject is required',
      code: 'FILTER_REQUIRED',
    })
  }

  const receipts = await listReceipts({
    chain,
    agentId,
    subject,
    before,
    limit: Number(req.query.limit) || 20,
  })
  res.json({ receipts })
})

export default router
