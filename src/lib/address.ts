// ---------------------------------------------------------------------------
// Actora Gateway — EVM address helpers
// ---------------------------------------------------------------------------

/** True when `v` is a 20-byte 0x hex address (case-insensitive). */
export function isEvmAddress(v: unknown): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(String(v))
}
