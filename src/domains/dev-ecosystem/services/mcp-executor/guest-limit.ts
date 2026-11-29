// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor guest rate limiting
// ---------------------------------------------------------------------------

/** 游客调用按 IP 限速，防止陌生人刷爆 Agent 开发者的 BYOK 额度。 */
export const GUEST_CHAT_RPM = 10
export const GUEST_WINDOW_MS = 60_000
export const guestHits = new Map<string, number[]>()

export function guestRateLimited(ip: string | undefined): { limited: boolean; retryAfter: number } {
  const key = ip || 'guest'
  const now = Date.now()
  const recent = (guestHits.get(key) ?? []).filter((t) => now - t < GUEST_WINDOW_MS)
  if (recent.length >= GUEST_CHAT_RPM) {
    const retryAfter = Math.max(1, Math.ceil((GUEST_WINDOW_MS - (now - recent[0])) / 1000))
    guestHits.set(key, recent)
    return { limited: true, retryAfter }
  }
  recent.push(now)
  guestHits.set(key, recent)
  return { limited: false, retryAfter: 0 }
}
