// ---------------------------------------------------------------------------
// Actora Gateway — 平台托管 payload 私钥的封/解装（AES-256-GCM）
// ---------------------------------------------------------------------------
// 每个 Agent 的托管私钥用环境主密钥 PAYLOAD_KEY_KEK 封装后落库，明文永不落盘。
// 密文自描述格式（全 hex，冒号分隔）：
//
//   <kekId>:<iv(12B)>:<authTag(16B)>:<ciphertext>
//
// `kekId` 记录加密时用的主密钥版本，便于将来轮换：轮换后只需按行取对应 KEK
// 解封，无需一次性重写全表。当前只有 v1。
//
// 注意：主密钥本身的强度由部署方保证（建议 32 字节随机值的 hex/base64）。
// 这里对传入字符串做了一次带域分隔的 SHA-256，把它规整成 32 字节密钥。
// ---------------------------------------------------------------------------

import crypto from 'crypto'
import { config } from '../config'

/** 当前主密钥版本标识（写进 `agent_payload_keys.kek_id`）。 */
export const PAYLOAD_KEY_KEK_ID = 'v1'

const KEK_DOMAIN = 'actora/payload-key-kek/v1'
const IV_BYTES = 12

/** 主密钥是否已配置。未配置时发放/导出端点应显式拒绝（503），而非静默降级。 */
export function isPayloadKeyKekConfigured(): boolean {
  return Boolean(config.payloadKeyKek)
}

/** 由环境主密钥派生 32 字节 AES 密钥（带域分隔，避免跨用途复用）。 */
function deriveKek(): Buffer {
  const raw = config.payloadKeyKek
  if (!raw) {
    throw new Error('PAYLOAD_KEY_KEK is not configured — refusing to seal/unseal hosted payload keys')
  }
  return crypto.createHash('sha256').update(`${KEK_DOMAIN}:${raw}`, 'utf8').digest()
}

/** 封装一把明文私钥（hex）。返回自描述密文与所用 KEK 版本。 */
export function sealPrivateKey(plainPrivateKeyHex: string): { ciphertext: string; kekId: string } {
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKek(), iv)
  const ct = Buffer.concat([cipher.update(plainPrivateKeyHex, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    ciphertext: `${PAYLOAD_KEY_KEK_ID}:${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`,
    kekId: PAYLOAD_KEY_KEK_ID,
  }
}

/** 解封密文，返回明文私钥（hex）。格式非法或主密钥不匹配时抛错。 */
export function unsealPrivateKey(ciphertext: string): string {
  const parts = String(ciphertext).split(':')
  if (parts.length !== 4) {
    throw new Error('Malformed payload key ciphertext')
  }
  const [kekId, ivHex, tagHex, ctHex] = parts as [string, string, string, string]
  if (kekId !== PAYLOAD_KEY_KEK_ID) {
    throw new Error(`Unsupported payload key KEK version: ${kekId}`)
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKek(), Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8')
}
