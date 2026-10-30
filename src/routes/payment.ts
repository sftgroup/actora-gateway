// ---------------------------------------------------------------------------
// Actora Gateway — Keel payment contract v1 (self-hosted engine)
// ---------------------------------------------------------------------------
// 对齐 Keel 2026-10-20 答复：
//   GET  /api/v1/payment/x402/supported   能力发现（v1+v2 / exact+upto / 链与资产）
//   POST /api/v1/payment/x402/verify      verifyOnly（客户端广播，引擎只验签 + 验链上 tx）
//   GET  /api/v1/payment/settlement/:ref  结算记录读回（幂等，不含 txHash）
//
// 无 `/settle`：资金交易由客户端自行广播，本网关不代发交易。
// ---------------------------------------------------------------------------

import { Router, Request, Response, NextFunction } from 'express'
import { NATIVE_ASSET } from '@keelcodes/payments'
import { config } from '../config'
import { getPool } from '../lib/db'
import { CHAINS, SETTLEMENT_CHAINS, normalizeChainIn, x402ChainKey, x402CollectorFor } from '../services/chain-config'
import { log } from '../services/chain-data-reader'
import { verifyAndCredit, x402Available } from '../services/x402'
import {
  SettlementError,
  getSettlement,
  normalizeReference,
  recordSettlement,
} from '../services/payment-settlements'
import { commitSettlementByReference } from '../services/settlement-commit'

const router = Router()

function settlementAssets(): string[] {
  const assets = [NATIVE_ASSET]
  if (config.stablecoinEnabled && config.stablecoinAsset) assets.push(config.stablecoinAsset.toLowerCase())
  return assets
}

// GET /api/v1/payment/x402/supported
router.get('/x402/supported', (_req: Request, res: Response) => {
  res.json({
    enabled: x402Available(),
    // verifyOnly：本实例只验签 + 验链上 tx，不代发交易、不提供 /settle。
    verifyOnly: true,
    settle: false,
    x402Versions: [1, 2],
    schemes: ['exact', 'upto'],
    chains: SETTLEMENT_CHAINS.filter((chain) => x402CollectorFor(chain) !== null).map((chain) => ({
      chain,
      chainId: CHAINS[chain].chainId,
      network: `eip155:${CHAINS[chain].chainId}`,
      assets: settlementAssets(),
    })),
  })
})

// POST /api/v1/payment/x402/verify
// body: { txHash, reference?, chain?, asset?, metadata? }
router.post('/x402/verify', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const txHash = String(req.body?.txHash ?? '').trim()
    if (!txHash) {
      res.status(400).json({ error: 'txHash is required' })
      return
    }
    // x402 以 txHash 作 reference 时统一小写（哈希大小写不敏感）；调用方自定义 reference 原样保留。
    const reference = normalizeReference(req.body?.reference ?? txHash.toLowerCase())
    const chain = normalizeChainIn(req.body?.chain, SETTLEMENT_CHAINS, x402ChainKey())
    if (!chain) {
      res.status(400).json({ error: `Unsupported chain "${String(req.body?.chain)}" (use ${SETTLEMENT_CHAINS.join(' | ')})` })
      return
    }
    if (x402CollectorFor(chain) === null) {
      res.status(409).json({ error: 'NOT_CONFIGURED', message: `x402 collector not configured for chain "${chain}"` })
      return
    }

    // 幂等：相同 reference 直接返回首次结果，不重复验链、不重复入账。
    const existing = await getSettlement(reference)
    if (existing) {
      res.json({ ...existing, idempotent: true })
      return
    }

    const credited = await verifyAndCredit(txHash, chain)
    if (credited === null) {
      res.status(422).json({ error: 'Transaction is not a valid x402 payment to the platform wallet' })
      return
    }

    const { rows } = await getPool().query(
      'SELECT from_address FROM x402_payments WHERE tx_hash = $1',
      [txHash.toLowerCase()]
    )
    const payer = String(rows[0]?.from_address ?? '')
    if (!payer) {
      res.status(422).json({ error: 'Transaction payer could not be resolved' })
      return
    }

    const metadata = req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : undefined
    const { record, created } = await recordSettlement({
      reference,
      chainId: CHAINS[chain].chainId,
      chain,
      payer,
      amountWei: credited.toString(),
      asset: String(req.body?.asset ?? NATIVE_ASSET),
      method: 'x402',
      metadata,
      jobId: req.body?.jobId !== undefined ? String(req.body.jobId) : undefined,
      milestoneId: req.body?.milestoneId !== undefined ? Number(req.body.milestoneId) : undefined,
      txHash,
    })
    res.json({ ...record, idempotent: !created })
    // WS9 Option A：新结算异步上链（不阻塞响应；未开启或缺少 metadata.agentId 时自动跳过）
    if (created) void commitSettlementByReference(reference)
  } catch (err) {
    if (err instanceof SettlementError) {
      res.status(err.status).json({ error: err.message })
      return
    }
    log.error(`payment/x402/verify failed: ${(err as Error).message}`)
    next(err)
  }
})

// GET /api/v1/payment/settlement/:reference
router.get('/settlement/:reference', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const reference = normalizeReference(req.params.reference)
    const record = await getSettlement(reference)
    if (!record) {
      res.status(404).json({ error: `settlement "${reference}" not found` })
      return
    }
    res.json(record)
  } catch (err) {
    if (err instanceof SettlementError) {
      res.status(err.status).json({ error: err.message })
      return
    }
    log.error(`payment/settlement failed: ${(err as Error).message}`)
    next(err)
  }
})

export default router
