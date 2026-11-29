// 下沉到 shared（P3-2a）：token 估算纯函数，零 DB、零领域状态，
// 供 G3（mcp-executor 按载荷估算）与 G4（tenant-quota 配额判定）共享。
// 原 services/tenant-quota.ts 仅 re-export 本文件的 estimateTokens。

/** 粗略 token 估算（4 字符 ≈ 1 token）：MCP 代理没有上游 usage，只能按载荷估。 */
export function estimateTokens(...parts: string[]): number {
  const chars = parts.reduce((sum, p) => sum + p.length, 0)
  return Math.ceil(chars / 4)
}
