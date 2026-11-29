// ---------------------------------------------------------------------------
// Actora Gateway — On-Chain A2A Client (SDK)
// ---------------------------------------------------------------------------
// Single source of truth for the A2A protocol ABI: the @actora/sdk
// `A2AProtocol` wrapper. The worker only needs the read-only paths
// (`getAgentTasks`) — it never signs: top-level on-chain tasks are created by
// the user's own wallet, and sub-tasks run off-chain inline. Client cached
// per process.
// ---------------------------------------------------------------------------

import { createPublicClient, createWalletClient } from 'viem'
import type { Address } from 'viem'
import { A2AProtocol } from '@actora/sdk'
import type { A2ATaskStatus } from '@actora/sdk'
import { config } from '../../config'
import { rpcTransport } from '../chain-config'

export const A2A_STATUS_INDEX: Record<A2ATaskStatus, number> = {
  created: 0, accepted: 1, in_progress: 2, completed: 3, failed: 4,
}

let a2aReadonly: A2AProtocol | null = null

export function getA2AReadonly(): A2AProtocol {
  if (!a2aReadonly) {
    const publicClient = createPublicClient({ transport: rpcTransport('bsc') })
    // No account — never signs; only readContract paths are exercised.
    const walletClient = createWalletClient({ transport: rpcTransport('bsc') })
    a2aReadonly = new A2AProtocol({
      contractAddress: config.a2aProtocolBsc as Address,
      publicClient,
      walletClient,
    })
  }
  return a2aReadonly
}
