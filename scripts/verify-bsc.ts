// 一次性验证脚本：确认 BSC 合约部署有效（2026-09-17）
// 运行：npx ts-node scripts/verify-bsc.ts
import { createPublicClient, http } from 'viem'

const RPC = process.env.RPC_URL_BSC || 'https://bsc-rpc.publicnode.com'
const ADDRS = {
  identityRegistry: (process.env.IDENTITY_REGISTRY_BSC || '0xeF96D883e1082E3e102d925c8190A13EEC1ffF33') as `0x${string}`,
  subscriptionManager: (process.env.SUBSCRIPTION_MANAGER_BSC || '0x6f18Aa693e5062Ef98bBA5A865F225f2e652DF6b') as `0x${string}`,
  a2aProtocol: (process.env.A2A_PROTOCOL_BSC || '0x842F0B9E85f5aBd9752B5ea20Cc888b94dBb5E16') as `0x${string}`,
  reputationRegistry: (process.env.REPUTATION_REGISTRY_BSC || '0xBaDB0F3956252DE6e31aE749245E8bA6Fda288ee') as `0x${string}`,
  configurationRegistry: (process.env.CONFIGURATION_REGISTRY_BSC || '0xd9B984cF591dc1C3663991e7D75c44C2bDE1a9BB') as `0x${string}`,
  multiEndpoint: (process.env.MULTI_ENDPOINT_BSC || '0x80Bc36634693d7935109f5cdbc95E64a9c1bdA6a') as `0x${string}`,
}

const abi = {
  totalAgents: { inputs: [], name: 'totalAgents', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
  platformFeeBps: { inputs: [], name: 'platformFeeBps', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
  owner: { inputs: [], name: 'owner', outputs: [{ type: 'address' }], stateMutability: 'view', type: 'function' },
  version: { inputs: [], name: 'version', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
  currentConfiguration: { inputs: [], name: 'currentConfiguration', outputs: [{ type: 'string' }], stateMutability: 'view', type: 'function' },
} as const

async function main() {
  const client = createPublicClient({ transport: http(RPC) })
  const block = await client.getBlockNumber()
  console.log(`BSC RPC OK — block: ${block}`)

  for (const [name, addr] of Object.entries(ADDRS)) {
    try {
      const code = await client.getCode({ address: addr })
      if (!code || code === '0x' || code === '0x0') {
        console.log(`✗ ${name} @ ${addr} — NO CONTRACT CODE`)
        continue
      }
      console.log(`✓ ${name} @ ${addr} — code present (${code.length / 2} bytes)`)
    } catch (e: any) {
      console.log(`✗ ${name} @ ${addr} — read failed: ${e.message}`)
    }
  }

  // 关键视图读取
  try {
    const total = await client.readContract({ address: ADDRS.identityRegistry, abi: [abi.totalAgents], functionName: 'totalAgents' })
    console.log(`IdentityRegistry.totalAgents = ${total}`)
  } catch (e: any) { console.log(`totalAgents failed: ${e.message}`) }

  try {
    const fee = await client.readContract({ address: ADDRS.subscriptionManager, abi: [abi.platformFeeBps], functionName: 'platformFeeBps' })
    console.log(`SubscriptionManager.platformFeeBps = ${fee}`)
  } catch (e: any) { console.log(`platformFeeBps failed: ${e.message}`) }
}

main().catch((e) => { console.error(e); process.exit(1) })
