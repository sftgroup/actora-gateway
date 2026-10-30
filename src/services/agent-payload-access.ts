// ---------------------------------------------------------------------------
// Actora Gateway — 订阅门控的 payload 解密（P5.1 / B1「机密执行」交付段）
// ---------------------------------------------------------------------------
// 闭环：agentId
//   → 判权（owner 或有效订阅；resolveAgentAccess / canAccessAgent）
//   → 链上属性 encryptedPayloadCid + eciesEncryptedKey（权威源）
//   → IPFS 取 AES-256-GCM 密文
//   → 平台托管私钥（KEK 信封解封）→ ECIES 取回 AES key
//   → 解出 { prompt, skills, mcp }
//
// 拒绝优先：任一前置条件不满足都**不放行**，不降级、不回退成「返回密文」：
//   · 未订阅且非 owner   → 403 subscription_required
//   · 未绑定平台托管密钥  → 409 no_hosted_key
//   · owner 已撤销授权    → 409 authorization_revoked（密文已删除，不可恢复）
//   · runtime='self'      → 409 self_runtime_not_supported（平台不代跑）
//   · 链上缺少密文引用    → 409 payload_refs_missing
//   · 密文/密钥不匹配     → 422 decrypt_failed
//
// 信任边界：明文 payload 只在响应体里出现一次；私钥与 AES key 绝不返回、不落库、
// 不写日志。日志只记 agentId / chain / keyId / 调用方主体。
// 注意：解密权仍在平台（KEK 托管）——对外不得表述为「无人可单独解密」。
// ---------------------------------------------------------------------------

import {
  unpackAgent,
  type AgentPrivatePayload,
  type EncryptedPayload,
} from '@actora/sdk'
import { config } from '../config'
import { getPool } from '../lib/db'
import { isPayloadKeyKekConfigured, unsealPrivateKey } from '../lib/payload-key-crypto'
import { resolveAgentAccess } from './agent-access'
import { getAgentSpec } from './agent-spec'
import { chainDataReader, log } from './chain-data-reader'
import type { ChainKey } from './chain-config'

/** 解密入口的失败语义（路由据此映射 HTTP 状态，避免把内部细节回显给调用方）。 */
export class PayloadAccessError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'PayloadAccessError'
  }
}

export interface DecryptedAgentPayload {
  agentId: number
  chain: ChainKey
  /** 本次解密使用的托管密钥 ID（审计用，不是密钥材料）。 */
  keyId: string
  payload: AgentPrivatePayload
}

const FETCH_TIMEOUT_MS = 10_000

/**
 * 订阅门控解密：调用方必须是该 agent 的 owner 或持有有效订阅。
 * 解密失败一律抛 `PayloadAccessError`，绝不返回未解密内容。
 */
export async function decryptAgentPayload(input: {
  agentId: number
  chain?: ChainKey
  subscriber: string
}): Promise<DecryptedAgentPayload> {
  const { agentId, subscriber } = input

  if (!Number.isInteger(agentId) || agentId <= 0) {
    throw new PayloadAccessError(400, 'invalid_agent_id', 'agentId must be a positive integer')
  }
  if (!isPayloadKeyKekConfigured()) {
    throw new PayloadAccessError(503, 'kek_missing', 'Hosted payload keys are not configured (PAYLOAD_KEY_KEK missing)')
  }

  // 1) 订阅 / 归属门禁 —— 未放行直接 403，后续任何读取都不发生。
  const access = await resolveAgentAccess(subscriber, agentId, input.chain)
  if (!access.granted) {
    throw new PayloadAccessError(
      403,
      'subscription_required',
      'Active subscription or ownership required to decrypt this agent payload',
    )
  }
  const chain = access.chain

  // 2) 链上密文引用（权威源）：encryptedPayloadCid + eciesEncryptedKey + payload_key_id。
  let attrs: Record<string, string> = {}
  try {
    attrs = await chainDataReader.getAgentAttributes(chain, agentId)
  } catch (err) {
    log.warn(`[agent-payload] chain attributes unavailable (agentId=${agentId} chain=${chain}): ${(err as Error).message}`)
  }
  const payloadCid = attrs.encryptedPayloadCid ?? ''
  const eciesKey = attrs.eciesEncryptedKey ?? ''
  if (!payloadCid || !eciesKey) {
    throw new PayloadAccessError(
      409,
      'payload_refs_missing',
      'Agent has no encrypted payload reference (encryptedPayloadCid / eciesEncryptedKey)',
    )
  }

  // 3) 平台托管密钥：优先用链上 `payload_key_id` 绑定的那一把（重新发布后仍取对），
  //    缺失时才回退到该 agent 最新的一把。必须已由索引器绑定到 agent_id/chain。
  const boundKeyId = attrs.payload_key_id || ''
  const keyQuery = boundKeyId
    ? {
        text: `SELECT key_id, private_key_ct
                 FROM agent_payload_keys
                WHERE key_id = $1 AND agent_id = $2 AND chain = $3
                  AND private_key_ct IS NOT NULL AND private_key_ct <> ''
                  AND revoked_at IS NULL
                LIMIT 1`,
        params: [boundKeyId, agentId, chain],
      }
    : {
        text: `SELECT key_id, private_key_ct
                 FROM agent_payload_keys
                WHERE agent_id = $1 AND chain = $2
                  AND private_key_ct IS NOT NULL AND private_key_ct <> ''
                  AND revoked_at IS NULL
                ORDER BY created_at DESC
                LIMIT 1`,
        params: [agentId, chain],
      }
  const { rows: keyRows } = await getPool().query(keyQuery.text, keyQuery.params)
  const keyRow = keyRows[0] as { key_id: string; private_key_ct: string } | undefined
  if (!keyRow) {
    // 区分「从未托管」与「已撤销授权」：前者可申领，后者必须由 owner 重新发布。
    const { rows: revokedRows } = await getPool().query(
      `SELECT revoked_at FROM agent_payload_keys
        WHERE agent_id = $1 AND chain = $2 AND revoked_at IS NOT NULL
        LIMIT 1`,
      [agentId, chain],
    )
    if (revokedRows.length > 0) {
      throw new PayloadAccessError(
        409,
        'authorization_revoked',
        'The owner has revoked the platform runtime authorization for this agent',
      )
    }
    throw new PayloadAccessError(409, 'no_hosted_key', 'No hosted payload key is bound to this agent')
  }

  // 4) runtime='self'：开发者自己运行，平台**不得**代其解密 / 试跑（063/077）。
  //    读的是单一描述源 `agent_specs.card.runtime`（缺省 = platform）。
  const spec = await getAgentSpec(chain, agentId)
  if (spec?.card?.runtime === 'self') {
    throw new PayloadAccessError(
      409,
      'self_runtime_not_supported',
      'This agent runs on its own runtime; the platform does not decrypt or trial-run it',
    )
  }

  // 5) 取密文并按发布形态归一。
  const encryptedPayload = normalizeEncryptedPayload(await fetchPayloadJson(`ipfs://${payloadCid}`))

  // 6) 解封托管私钥 → ECIES 取 AES key → AES-256-GCM 解出明文。
  let payload: AgentPrivatePayload
  try {
    payload = unpackAgent(encryptedPayload, eciesKey, unsealPrivateKey(keyRow.private_key_ct))
  } catch (err) {
    log.error(`[agent-payload] decrypt failed (agentId=${agentId} chain=${chain} keyId=${keyRow.key_id}): ${(err as Error).message}`)
    throw new PayloadAccessError(422, 'decrypt_failed', 'Failed to decrypt agent payload')
  }

  log.info(`[agent-payload] decrypted agentId=${agentId} chain=${chain} keyId=${keyRow.key_id} by=${subscriber}`)
  return { agentId, chain, keyId: keyRow.key_id, payload }
}

/**
 * 兼容两种发布形态：
 *   · Studio：IPFS JSON `{ encrypted_data, metadata, schema_version }`
 *   · SDK `publishAgent`：直接存 `EncryptedPayload`（`{ encrypted, algorithm, data }`）
 */
function normalizeEncryptedPayload(raw: unknown): EncryptedPayload {
  const obj = raw as Record<string, unknown> | null
  if (!obj || typeof obj !== 'object') {
    throw new PayloadAccessError(422, 'payload_malformed', 'Encrypted payload is not a JSON object')
  }
  const data =
    typeof obj.encrypted_data === 'string' ? obj.encrypted_data
    : typeof obj.data === 'string' ? obj.data
    : ''
  if (!data) {
    throw new PayloadAccessError(422, 'payload_malformed', 'Encrypted payload has no ciphertext')
  }
  return { encrypted: true, algorithm: 'AES-256-GCM', data }
}

/** ipfs:// / http(s):// / data: 三种引用形态统一取回 JSON。 */
async function fetchPayloadJson(uri: string): Promise<unknown> {
  if (uri.startsWith('data:')) {
    const comma = uri.indexOf(',')
    if (comma < 0) throw new PayloadAccessError(422, 'payload_malformed', 'Malformed data URI')
    const meta = uri.slice(5, comma)
    const body = uri.slice(comma + 1)
    const text = meta.includes(';base64') ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body)
    return parseJson(text)
  }

  let url: string
  if (uri.startsWith('ipfs://')) {
    url = `${config.ipfsGateway.replace(/\/+$/, '')}/ipfs/${uri.slice('ipfs://'.length)}`
  } else if (uri.startsWith('http://') || uri.startsWith('https://')) {
    url = uri
  } else {
    throw new PayloadAccessError(409, 'payload_refs_missing', 'Unsupported payload URI scheme')
  }

  let res: Response
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (err) {
    throw new PayloadAccessError(502, 'payload_unavailable', `Failed to fetch encrypted payload: ${(err as Error).message}`)
  }
  if (!res.ok) {
    throw new PayloadAccessError(502, 'payload_unavailable', `Failed to fetch encrypted payload (HTTP ${res.status})`)
  }
  return parseJson(await res.text())
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new PayloadAccessError(422, 'payload_malformed', 'Encrypted payload is not valid JSON')
  }
}
