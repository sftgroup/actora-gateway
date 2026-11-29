// ---------------------------------------------------------------------------
// Actora Gateway — 稳定币注册表（x402 结算资产）
// ---------------------------------------------------------------------------
// 与 AA 无关：只提供各结算链的 USDC 地址与精度，供 x402 报价 / 验款使用。
// 地址表来自 @keelcodes/sdk/aa 的内置常量（纯静态表，不涉及任何 AA 运行时）。
// ---------------------------------------------------------------------------

export type SettlementChain = 'bsc' | 'ethereum' | 'base'

let keelSdk: any = null

function loadKeelSdk(): any {
  if (!keelSdk) keelSdk = require('@keelcodes/sdk/aa')
  return keelSdk
}

export function isSettlementChain(chain: string): chain is SettlementChain {
  return chain === 'bsc' || chain === 'ethereum' || chain === 'base'
}

/** 该链稳定币精度（BSC 的 Binance-Peg USDC 是 18 位，其余 6 位）。 */
export function stablecoinDecimals(chain: SettlementChain): number {
  return Number(loadKeelSdk().KEEL_USDC_DECIMALS[chain])
}

/** 该链的 USDC（按次定价的唯一结算资产）。 */
export function usdcFor(chain: SettlementChain): { address: string; decimals: number; symbol: 'USDC' } {
  const sdk = loadKeelSdk()
  const address = sdk.KEEL_USDC?.[chain]
  if (!address) throw new Error(`USDC address is not configured for chain "${chain}"`)
  return {
    address: String(address).toLowerCase(),
    decimals: stablecoinDecimals(chain),
    symbol: 'USDC',
  }
}
