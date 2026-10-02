// ---------------------------------------------------------------------------
// Actora Gateway — 平台托管 payload 私钥的封/解装（AES-256-GCM）
// ---------------------------------------------------------------------------
// 每个 Agent 的托管私钥用环境主密钥 PAYLOAD_KEY_KEK 封装后落库，明文永不落盘。
// 密文自描述格式（全 hex，冒号分隔）：
//
//   <kekId>:<iv(12B)>:<authTag(16B)>:<ciphertext>
//
// `kekId` 记录加密时用的主密钥版本，因此主密钥**可以真正轮换**：
//   - 新密文一律用当前版本（config.payloadKeyKekId + config.payloadKeyKek）封装；
//   - 解封时按密文里嵌入的 kekId 去「当前 + 已退役」两组密钥里取对应值，
//     因此轮换后旧密文无需重写即可继续解封。
// 轮换步骤：把现用密钥字符串挪到 PAYLOAD_KEY_KEK_PREVIOUS（JSON: {"<旧版本>":"<旧密钥>"}），
// PAYLOAD_KEY_KEK 换成新密钥，并把 PAYLOAD_KEY_KEK_ID 递增（如 v1 → v2）。
//
// 注意：主密钥本身的强度由部署方保证（建议 32 字节随机值的 hex/base64）。
// 这里对每个版本的主密钥各做一次带域分隔的 SHA-256，规整成 32 字节密钥。
// ---------------------------------------------------------------------------

import crypto from 'crypto'
import { config } from '../config'

const KEK_DOMAIN = 'actora/payload-key-kek'
const IV_BYTES = 12

/** 当前主密钥版本标识（写进新密文的 `kekId` 与 `agent_payload_keys.kek_id`）。 */
export function currentKekId(): string {
  return config.payloadKeyKekId
}

/** 主密钥是否已配置。未配置时发放/导出端点应显式拒绝（503），而非静默降级。 */
export function isPayloadKeyKekConfigured(): boolean {
  return Boolean(config.payloadKeyKek)
}

/** 解析已退役主密钥（PAYLOAD_KEY_KEK_PREVIOUS，JSON 映射）。非法 JSON 时记日志并忽略。 */
function previousKeks(): Record<string, string> {
  const raw = config.payloadKeyKekPrevious
  if (!raw) return {}
  try {
    const obj = JSON.parse(raw) as unknown
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      console.warn('[payload-key] PAYLOAD_KEY_KEK_PREVIOUS must be a JSON object; ignoring')
      return {}
    }
    const out: Record<string, string> = {}
    for (const [kekId, secret] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof secret === 'string' && secret) out[kekId] = secret
    }
    return out
  } catch {
    console.warn('[payload-key] PAYLOAD_KEY_KEK_PREVIOUS is not valid JSON; ignoring')
    return {}
  }
}

/** 由指定版本的主密钥派生 32 字节 AES 密钥（带域分隔，避免跨用途/跨版本复用）。 */
function deriveKek(kekId: string): Buffer {
  const currentId = currentKekId()
  const secret = kekId === currentId ? config.payloadKeyKek : previousKeks()[kekId]
  if (!secret) {
    throw new Error(`No PAYLOAD_KEY_KEK configured for kekId "${kekId}" — refusing to seal/unseal hosted payload keys`)
  }
  return crypto.createHash('sha256').update(`${KEK_DOMAIN}/${kekId}:${secret}`, 'utf8').digest()
}

/** 封装一把明文私钥（hex）。返回自描述密文与所用 KEK 版本。 */
export function sealPrivateKey(plainPrivateKeyHex: string): { ciphertext: string; kekId: string } {
  const kekId = currentKekId()
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKek(kekId), iv)
  const ct = Buffer.concat([cipher.update(plainPrivateKeyHex, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    ciphertext: `${kekId}:${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`,
    kekId,
  }
}

/** 解封密文，返回明文私钥（hex）。格式非法、版本未知或主密钥不匹配时抛错。 */
export function unsealPrivateKey(ciphertext: string): string {
  const parts = String(ciphertext).split(':')
  if (parts.length !== 4) {
    throw new Error('Malformed payload key ciphertext')
  }
  const [kekId, ivHex, tagHex, ctHex] = parts as [string, string, string, string]
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKek(kekId), Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8')
}
