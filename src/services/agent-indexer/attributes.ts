// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / on-chain attributes & metadata parsing
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import type { RegistryFlavor } from './chain'

/** canonical 标准注册表没有全量属性视图，只能按这些已知键逐个 `getMetadata`（索引消费的子集）。 */
const INDEXED_ATTRIBUTE_KEYS = ['name', 'description', 'category', 'tags', 'skills', 'payload_key_id'] as const

/** `bytes` 属性 → 明文：canonical 写入侧 hex 编码 UTF-8；非法字节（如二进制密钥）回退原始 hex。 */
function decodeAttrValue(v: string): string {
  if (!v.startsWith('0x')) return v
  try {
    const utf8 = Buffer.from(v.slice(2), 'hex').toString('utf8')
    // Buffer decodes invalid sequences to U+FFFD instead of throwing.
    return utf8.includes('\uFFFD') ? v : utf8
  } catch {
    return v
  }
}

/** 读取某 agent 的全部链上属性（legacy 全量视图 / canonical 逐键），失败返回空对象。 */
export async function readAgentAttributes(
  contract: ethers.Contract,
  agentId: number,
  flavor: RegistryFlavor
): Promise<Record<string, string>> {
  const attrs: Record<string, string> = {}

  if (flavor === 'legacy') {
    const attrsRaw = (await contract.getAgentMetadata(agentId).catch(() => null)) as [string, string][] | null
    for (const entry of attrsRaw ?? []) {
      if (Array.isArray(entry) && entry.length >= 2) attrs[entry[0]] = decodeAttrValue(entry[1])
    }
    return attrs
  }

  await Promise.all(
    INDEXED_ATTRIBUTE_KEYS.map(async (key) => {
      const raw = (await contract.getMetadata(agentId, key).catch(() => null)) as string | null
      if (raw && raw !== '0x') attrs[key] = decodeAttrValue(raw)
    })
  )
  return attrs
}

// ── Structured metadata extraction ──────────────────────────────────────────

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])

function parseCreatedAt(parsed: Record<string, unknown> | null): number {
  const v = parsed?.created_at ?? parsed?.createdAt
  if (typeof v === 'number') return Math.floor(v)
  if (typeof v === 'string') {
    const t = Date.parse(v)
    if (!Number.isNaN(t)) return Math.floor(t / 1000)
  }
  return 0
}

// Normalize parsed tokenURI JSON into structured metadata.
// Exported for reuse by the MCP server.
export function extractMetadata(parsed: Record<string, unknown> | null, agentId: number) {
  return {
    name: str(parsed?.name) || `Agent ${agentId}`,
    description: str(parsed?.description),
    tags: arr(parsed?.tags),
    capabilities: arr(parsed?.capabilities),
    skills: arr(parsed?.skills),
    category: str(parsed?.category) || 'other',
    isActive:
      typeof parsed?.isActive === 'boolean' ? parsed.isActive
      : typeof parsed?.is_active === 'boolean' ? parsed.is_active
      : true,
    agentCreatedAt: parseCreatedAt(parsed),
  }
}

// ── On-chain `skills` attribute ─────────────────────────────────────────────
// Publishers may declare skills as an on-chain attribute (set at registration via
// registerWithMetadata, or later via IdentityRegistry.setMetadata). The indexer
// hex-decodes the attribute to UTF-8 text, so the value is expected to be JSON.
// Two shapes are supported, so a publisher chooses display vs. runtime:
//   - SkillDef[] — [{ name, description, inputSchema, execution? }, …] → hosted runs
//     (merged into metadata_json.attributes.skills, which the Conversation Service
//     turns into callable tools for agentId-mode runs)
//   - string[]   — skill names → marketplace display (the `skills` column)
// Anything else (malformed JSON, non-array, empty, mixed array) is ignored.

export type ParsedSkillsAttribute =
  | { kind: 'defs'; defs: Record<string, unknown>[] }
  | { kind: 'names'; names: string[] }

/** A skill def is any object carrying a non-empty string `name`. */
function isSkillDef(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === 'object' && v !== null && !Array.isArray(v) &&
    typeof (v as Record<string, unknown>).name === 'string' &&
    Boolean((v as Record<string, unknown>).name)
  )
}

/** Parse the UTF-8 `skills` attribute value (see the shape notes above). */
export function parseSkillsAttribute(raw: string | null | undefined): ParsedSkillsAttribute | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null

  if (parsed.every((v) => typeof v === 'string' && v)) {
    return { kind: 'names', names: parsed as string[] }
  }
  if (parsed.every(isSkillDef)) {
    return { kind: 'defs', defs: parsed as Record<string, unknown>[] }
  }
  return null
}
