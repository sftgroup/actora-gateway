// ---------------------------------------------------------------------------
// Actora Gateway — Money / unit conversion
// ---------------------------------------------------------------------------

import { config } from '../config'

/** Native token (内部测试币) decimals — 1 token = 10^18 wei. */
export const TOKEN_DECIMALS = 18
export const WEI_PER_TOKEN = 10n ** 18n

/** USD price → wei, using FIAT_TOKEN_USD_PRICE as the token/USD rate. */
export function usdToWei(usd: number): bigint {
  return BigInt(Math.round((usd / config.fiatTokenUsdPrice) * Number(WEI_PER_TOKEN)))
}
