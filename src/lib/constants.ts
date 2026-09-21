// ---------------------------------------------------------------------------
// Actora Gateway — shared constants
// ---------------------------------------------------------------------------

/** address(0) — native token / ETH sentinel (payToken, asset, etc.). */
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

/** Billing period → seconds for x402 subscription periods. */
export const PERIOD_SECONDS: Record<string, number> = {
  day: 86_400,
  week: 604_800,
  month: 2_592_000, // 30 days (matches on-chain _periodToSeconds)
  year: 31_536_000, // 365 days
}

/** Known ERC20 token symbols for platform-fee display (per chain). */
export const KNOWN_ERC20_SYMBOLS: Record<string, string> = {
  '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238': 'USDC', // Sepolia USDC
}

