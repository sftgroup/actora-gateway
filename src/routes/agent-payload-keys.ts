// ---------------------------------------------------------------------------
// Actora Gateway — 平台托管 Agent payload 密钥（每个 Agent 一把）
// ---------------------------------------------------------------------------
// 挂载于 /api/v1/agents/payload-keys（apiKeyAuth + authMiddleware，接受注册
// 用户 access_token JWT 或租户 X-Api-Key）。用于替代 Studio 此前的做法——
// 把 AES 密钥明文写进链上 NFT 元数据（`aes_key_hex`）。
//
//   POST   /                    — 申领一把新密钥：服务端生成 secp256k1 密钥对，
//                                返回 keyId + 公钥；私钥经 KEK 封装后落库，不回传
//   GET    /                    — 我的托管密钥列表（管理页 / 审计）
//   GET    /:keyId              — 单把密钥的公钥
//   POST   /:keyId/export       — 导出私钥（owner 鉴权；可重复导出 + 审计计数）
//
// 发布时的绑定（方案 A，无需第二笔链上交易）：
//   1. 前端用本端点返回的公钥 ECIES 包裹 AES key → 链上属性 `eciesEncryptedKey`；
//   2. 前端把 keyId 写进链上属性 `payload_key_id`；
//   3. agentId → keyId → 公钥 的绑定因此在链上永久可查；
//   4. 索引器同步到该 Agent 时回填本表的 chain / agent_id（best-effort）。
//
// 私钥材料的信任边界：明文只在「服务端生成 → KEK 封装落库」与「owner 显式
// 导出」两条路径上短暂存在，绝不写入日志、响应（发放时）或链上。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { randomUUID } from 'crypto'
import { ethers } from 'ethers'
import { getPool } from '../lib/db'
import { sealPrivateKey, unsealPrivateKey, isPayloadKeyKekConfigured } from '../lib/payload-key-crypto'

const router = Router()

/** 托管模式标识（写进链上 `payload_key_mode`）。 */
const PAYLOAD_KEY_MODE_HOSTED = 'hosted'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 生成托管密钥对。公钥为 04 前缀未压缩（130 hex，**无 0x**），与 SDK
 * `eciesEncrypt(dataHex, publicKey)` 的入参格式一致；私钥为 64 hex（无 0x），
 * 与 SDK `generateKeyPair()` / `eciesDecrypt()` 的归一化口径一致。
 */
function generateHostedKeyPair(): { privateKey: string; publicKey: string } {
  const signingKey = new ethers.SigningKey(ethers.randomBytes(32))
  return {
    privateKey: signingKey.privateKey.slice(2),
    publicKey: signingKey.publicKey.slice(2),
  }
}

/** DB 行 → 对外对象。**绝不包含私钥**。 */
function toPublicKeyObject(row: Record<string, any>) {
  return {
    keyId: row.key_id,
    publicKey: row.public_key,
    payloadKeyMode: row.payload_key_mode,
    chain: row.chain ?? null,
    agentId: row.agent_id ?? null,
    exportCount: row.export_count,
    lastExportedAt: row.last_exported_at,
    createdAt: row.created_at,
  }
}

const PUBLIC_COLUMNS =
  'key_id, public_key, payload_key_mode, chain, agent_id, export_count, last_exported_at, created_at'

// POST /api/v1/agents/payload-keys — 申领一把新密钥（每个 Agent 一把）
router.post('/', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    if (!isPayloadKeyKekConfigured()) {
      res.status(503).json({ error: 'Hosted payload keys are not configured (PAYLOAD_KEY_KEK missing)' })
      return
    }

    const { privateKey, publicKey } = generateHostedKeyPair()
    const { ciphertext, kekId } = sealPrivateKey(privateKey)
    const keyId = randomUUID()

    const { rows } = await getPool().query(
      `INSERT INTO agent_payload_keys (key_id, owner_address, public_key, private_key_ct, kek_id, payload_key_mode)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${PUBLIC_COLUMNS}`,
      [keyId, tenant.walletAddress, publicKey, ciphertext, kekId, PAYLOAD_KEY_MODE_HOSTED]
    )
    res.status(201).json({ key: toPublicKeyObject(rows[0]) })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// GET /api/v1/agents/payload-keys — 我的托管密钥列表
router.get('/', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const { rows } = await getPool().query(
      `SELECT ${PUBLIC_COLUMNS}
       FROM agent_payload_keys
       WHERE LOWER(owner_address) = LOWER($1)
       ORDER BY created_at DESC`,
      [tenant.walletAddress]
    )
    res.json({ keys: rows.map(toPublicKeyObject) })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// GET /api/v1/agents/payload-keys/:keyId — 单把密钥的公钥
router.get('/:keyId', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const keyId = String(req.params.keyId)
    if (!UUID_RE.test(keyId)) {
      res.status(400).json({ error: 'Invalid keyId' })
      return
    }
    const { rows } = await getPool().query(
      `SELECT ${PUBLIC_COLUMNS}
       FROM agent_payload_keys
       WHERE key_id = $1 AND LOWER(owner_address) = LOWER($2)`,
      [keyId, tenant.walletAddress]
    )
    if (!rows.length) {
      res.status(404).json({ error: 'Payload key not found' })
      return
    }
    res.json({ key: toPublicKeyObject(rows[0]) })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/v1/agents/payload-keys/:keyId/export — 导出私钥（owner 鉴权 + 审计）
router.post('/:keyId/export', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const keyId = String(req.params.keyId)
    if (!UUID_RE.test(keyId)) {
      res.status(400).json({ error: 'Invalid keyId' })
      return
    }
    if (!isPayloadKeyKekConfigured()) {
      res.status(503).json({ error: 'Hosted payload keys are not configured (PAYLOAD_KEY_KEK missing)' })
      return
    }

    // 归属过滤与解封分开：先确认该密钥属于调用者，再只解封这一行。
    const { rows } = await getPool().query(
      `SELECT ${PUBLIC_COLUMNS}, private_key_ct
       FROM agent_payload_keys
       WHERE key_id = $1 AND LOWER(owner_address) = LOWER($2)`,
      [keyId, tenant.walletAddress]
    )
    if (!rows.length) {
      res.status(404).json({ error: 'Payload key not found' })
      return
    }
    const row = rows[0]

    let privateKey: string
    try {
      privateKey = unsealPrivateKey(row.private_key_ct)
    } catch {
      // 不在响应里回显底层错误（可能暴露主密钥/格式细节）
      res.status(500).json({ error: 'Failed to decrypt stored payload key' })
      return
    }

    // 审计：可重复导出，逐次计数（导出失败不计）。
    const { rows: audit } = await getPool().query(
      `UPDATE agent_payload_keys
       SET export_count = export_count + 1, last_exported_at = NOW()
       WHERE key_id = $1
       RETURNING export_count, last_exported_at`,
      [keyId]
    )

    res.json({
      key: {
        ...toPublicKeyObject(row),
        exportCount: audit[0].export_count,
        lastExportedAt: audit[0].last_exported_at,
        privateKey,
      },
    })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
