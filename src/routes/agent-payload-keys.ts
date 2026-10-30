// ---------------------------------------------------------------------------
// Actora Gateway — 平台托管 Agent payload 密钥（每个 Agent 一把）
// ---------------------------------------------------------------------------
// 挂载于 /api/v1/agents/payload-keys（apiKeyAuth + authMiddleware，接受注册
// 用户 access_token JWT 或租户 X-Api-Key）。用于替代 Studio 此前的做法——
// 把 AES 密钥明文写进链上 NFT 元数据（`aes_key_hex`）。
//
//   POST   /                          — 申领一把新密钥：服务端生成 secp256k1 密钥对，
//                                       返回 keyId + 公钥；私钥经 KEK 封装后落库，不回传
//   GET    /                          — 我的托管密钥列表（管理页 / 审计）
//   GET    /by-agent/:agentId         — 按 agentId 取公钥（owner；可选 ?chain=）
//   POST   /by-agent/:agentId/export  — 按 agentId 导出私钥（owner 鉴权；可重复导出 + 审计）
//   POST   /by-agent/:agentId/decrypt — 订阅门控解密：owner 或有效订阅者取回明文 payload
//                                       （P5.1；未订阅 403，缺托管密钥/密文引用 409）
//   POST   /by-agent/:agentId/revoke  — owner 撤销平台运行授权（077）：删除密文 +
//                                       记 revoked_at；此后平台不再解密 / 代跑
//   GET    /:keyId                    — 单把密钥的公钥
//   POST   /:keyId/export             — 导出私钥（owner 鉴权；可重复导出 + 审计）
//   DELETE /:keyId                    — 释放一把**尚未绑定**的密钥（清理孤儿）
//
// 发布时的绑定（方案 A，无需第二笔链上交易）：
//   1. 前端用本端点返回的公钥 ECIES 包裹 AES key → 链上属性 `eciesEncryptedKey`；
//   2. 前端把 keyId 写进链上属性 `payload_key_id`；
//   3. agentId → keyId → 公钥 的绑定因此在链上永久可查；
//   4. 索引器同步到该 Agent 时回填本表的 chain / agent_id（best-effort）。
//
// 「读取闭环」：持有该 Agent 的一方（owner）可用 by-agent 端点按 agentId 直接
// 取回私钥，再 `eciesDecrypt(链上 eciesEncryptedKey, 私钥) → decryptPayload` 运行；
// SDK 侧用 `unpackAgent(encryptedPayload, eciesEncryptedKey, privateKey)` 一步完成。
//
// 私钥材料的信任边界：明文只在「服务端生成 → KEK 封装落库」与「owner 显式
// 导出」两条路径上短暂存在，绝不写入日志、响应（发放时）或链上。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { randomUUID } from 'crypto'
import { ethers } from 'ethers'
import { getPool } from '../lib/db'
import { sealPrivateKey, unsealPrivateKey, isPayloadKeyKekConfigured } from '../lib/payload-key-crypto'
import { decryptAgentPayload, PayloadAccessError } from '../services/agent-payload-access'
import { resolveAccessSubject } from '../services/agent-access'
import { CHAINS, type ChainKey } from '../services/chain-config'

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
    revokedAt: row.revoked_at ?? null,
    createdAt: row.created_at,
  }
}

const PUBLIC_COLUMNS =
  'key_id, public_key, payload_key_mode, chain, agent_id, export_count, last_exported_at, revoked_at, created_at'

/** 统一的 500：内部细节只进服务端日志，不回显给调用方（避免泄漏 SQL / 主密钥线索）。 */
function internalError(res: Response, scope: string, err: unknown): void {
  console.error(`[agent-payload-keys] ${scope} failed:`, err)
  res.status(500).json({ error: 'Internal server error' })
}

/** 解析并校验路径里的 agentId（正整数）。非法返回 null。 */
function parseAgentId(raw: unknown): number | null {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * 解封私钥并记审计，然后返回（含私钥）。审计与解封分离：先解封成功再计数，
 * 因此解密失败不会污染审计计数。
 */
async function respondWithExportedKey(res: Response, row: Record<string, any>): Promise<void> {
  let privateKey: string
  try {
    privateKey = unsealPrivateKey(row.private_key_ct)
  } catch (err) {
    // 不在响应里回显底层错误（可能暴露主密钥版本/格式细节）
    console.error('[agent-payload-keys] unseal failed:', err)
    res.status(500).json({ error: 'Failed to decrypt stored payload key' })
    return
  }
  const { rows: audit } = await getPool().query(
    `UPDATE agent_payload_keys
     SET export_count = export_count + 1, last_exported_at = NOW()
     WHERE key_id = $1
     RETURNING export_count, last_exported_at`,
    [row.key_id]
  )
  res.json({
    key: {
      ...toPublicKeyObject(row),
      exportCount: audit[0].export_count,
      lastExportedAt: audit[0].last_exported_at,
      privateKey,
    },
  })
}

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
  } catch (err) {
    internalError(res, 'POST /', err)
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
  } catch (err) {
    internalError(res, 'GET /', err)
  }
})

// GET /api/v1/agents/payload-keys/by-agent/:agentId — owner 按 agentId 取公钥
router.get('/by-agent/:agentId', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) {
      res.status(400).json({ error: 'Invalid agentId' })
      return
    }
    const chain = typeof req.query.chain === 'string' && req.query.chain ? req.query.chain : null

    const params: unknown[] = [agentId, tenant.walletAddress]
    let sql =
      `SELECT ${PUBLIC_COLUMNS} FROM agent_payload_keys
       WHERE agent_id = $1 AND LOWER(owner_address) = LOWER($2) AND revoked_at IS NULL`
    if (chain) {
      params.push(chain)
      sql += ` AND chain = $3`
    }
    sql += ` ORDER BY created_at DESC`

    const { rows } = await getPool().query(sql, params)
    if (!rows.length) {
      res.status(404).json({ error: 'Payload key not found' })
      return
    }
    if (!chain && rows.length > 1) {
      res.status(409).json({ error: 'Multiple payload keys match this agentId across chains — pass ?chain=' })
      return
    }
    res.json({ key: toPublicKeyObject(rows[0]) })
  } catch (err) {
    internalError(res, 'GET /by-agent/:agentId', err)
  }
})

// POST /api/v1/agents/payload-keys/by-agent/:agentId/export — owner 按 agentId 导出私钥
router.post('/by-agent/:agentId/export', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) {
      res.status(400).json({ error: 'Invalid agentId' })
      return
    }
    if (!isPayloadKeyKekConfigured()) {
      res.status(503).json({ error: 'Hosted payload keys are not configured (PAYLOAD_KEY_KEK missing)' })
      return
    }
    const chain = typeof req.query.chain === 'string' && req.query.chain ? req.query.chain : null

    const params: unknown[] = [agentId, tenant.walletAddress]
    let sql =
      `SELECT ${PUBLIC_COLUMNS}, private_key_ct FROM agent_payload_keys
       WHERE agent_id = $1 AND LOWER(owner_address) = LOWER($2)
         AND private_key_ct IS NOT NULL AND private_key_ct <> '' AND revoked_at IS NULL`
    if (chain) {
      params.push(chain)
      sql += ` AND chain = $3`
    }
    sql += ` ORDER BY created_at DESC`

    const { rows } = await getPool().query(sql, params)
    if (!rows.length) {
      res.status(404).json({ error: 'Payload key not found' })
      return
    }
    if (!chain && rows.length > 1) {
      res.status(409).json({ error: 'Multiple payload keys match this agentId across chains — pass ?chain=' })
      return
    }
    await respondWithExportedKey(res, rows[0])
  } catch (err) {
    internalError(res, 'POST /by-agent/:agentId/export', err)
  }
})

// POST /api/v1/agents/payload-keys/by-agent/:agentId/decrypt — 订阅门控解密（P5.1）
// owner 或有效订阅者可直接取回明文 payload；未订阅一律 403，绝不返回未解密内容。
router.post('/by-agent/:agentId/decrypt', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) {
      res.status(400).json({ error: 'Invalid agentId' })
      return
    }

    const rawChain = typeof req.body?.chain === 'string' && req.body.chain ? req.body.chain : undefined
    if (rawChain && !Object.prototype.hasOwnProperty.call(CHAINS, rawChain)) {
      res.status(400).json({ error: `Unknown chain: "${rawChain}"` })
      return
    }
    const chain = rawChain as ChainKey | undefined

    // B-end 合作方可代理终端用户的订阅（X-End-User-Id / body.endUserId）。
    const endUserId = (req.headers['x-end-user-id'] as string | undefined) || req.body?.endUserId
    const subscriber = resolveAccessSubject(tenant.walletAddress, tenant.kind, endUserId)

    const result = await decryptAgentPayload({ agentId, chain, subscriber })
    // 明文 payload：禁止任何中间层/浏览器缓存。
    res.set('Cache-Control', 'no-store')
    res.json(result)
  } catch (err) {
    if (err instanceof PayloadAccessError) {
      res.status(err.status).json({ error: err.message, code: err.code })
      return
    }
    internalError(res, 'POST /by-agent/:agentId/decrypt', err)
  }
})

// POST /api/v1/agents/payload-keys/by-agent/:agentId/revoke — owner 撤销平台运行授权（077）
// 撤销即删除托管私钥密文（`private_key_ct = ''`），此后平台无法解密 / 代跑；
// 审计行保留（revoked_at / revoked_by），且可重新申领新密钥。
router.post('/by-agent/:agentId/revoke', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) {
      res.status(400).json({ error: 'Invalid agentId' })
      return
    }
    const chain = typeof req.query.chain === 'string' && req.query.chain ? req.query.chain : null

    const params: unknown[] = [agentId, tenant.walletAddress]
    let sql =
      `UPDATE agent_payload_keys
          SET revoked_at = NOW(), revoked_by = $2, private_key_ct = ''
        WHERE agent_id = $1 AND LOWER(owner_address) = LOWER($2) AND revoked_at IS NULL`
    if (chain) {
      params.push(chain)
      sql += ` AND chain = $3`
    }
    sql += ' RETURNING key_id'

    const { rows } = await getPool().query(sql, params)
    if (!rows.length) {
      res.status(404).json({ error: 'No active payload key for this agent' })
      return
    }
    res.json({ ok: true, revoked: rows.length, keyIds: rows.map((r: any) => r.key_id) })
  } catch (err) {
    internalError(res, 'POST /by-agent/:agentId/revoke', err)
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
  } catch (err) {
    internalError(res, 'GET /:keyId', err)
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
    await respondWithExportedKey(res, rows[0])
  } catch (err) {
    internalError(res, 'POST /:keyId/export', err)
  }
})

// DELETE /api/v1/agents/payload-keys/:keyId — 释放一把尚未绑定的托管密钥（清理孤儿）
router.delete('/:keyId', async (req: Request, res: Response) => {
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
      `SELECT agent_id FROM agent_payload_keys
       WHERE key_id = $1 AND LOWER(owner_address) = LOWER($2)`,
      [keyId, tenant.walletAddress]
    )
    if (!rows.length) {
      res.status(404).json({ error: 'Payload key not found' })
      return
    }
    if (rows[0].agent_id != null) {
      // 已绑定到 Agent 的密钥不允许释放：链上 `payload_key_id` 仍指向它。
      res.status(409).json({ error: 'Payload key is bound to an agent and cannot be deleted' })
      return
    }
    await getPool().query(`DELETE FROM agent_payload_keys WHERE key_id = $1`, [keyId])
    res.json({ ok: true })
  } catch (err) {
    internalError(res, 'DELETE /:keyId', err)
  }
})

export default router
