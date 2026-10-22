// ---------------------------------------------------------------------------
// Actora Gateway — P4.2 信誉结算提交路由
// ---------------------------------------------------------------------------
// POST /api/v1/reputation/submit-settlement
//   body: { chain, agentId, reference, payer, payerSignature, deadline,
//           amountWei?, metadata? }
//
// 响应：200（幂等命中）/ 201（首次提交成功）；错误统一 { error, code, detail? }。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { ReputationSubmitError, submitSettlement } from '../services/reputation-submit'

const router = Router()

router.post('/submit-settlement', async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await submitSettlement(req.body)
    res.status(result.idempotent ? 200 : 201).json(result)
  } catch (err) {
    if (err instanceof ReputationSubmitError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.detail ? { detail: err.detail } : {}),
      })
      return
    }
    console.error('[reputation-submit] unexpected error:', (err as Error).message)
    res.status(500).json({ error: 'Failed to submit settlement', code: 'INTERNAL_ERROR' })
  }
})

export default router
