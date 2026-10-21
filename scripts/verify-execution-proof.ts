#!/usr/bin/env tsx
// 第三方复算入口：node/tsx scripts/verify-execution-proof.ts <bundle.json> [expectedSigner]
// 退出码：0 = 验证通过；1 = 验证失败；2 = 参数错误。
import { readFileSync } from 'node:fs'
import type { Address } from 'viem'
import { verifyProofBundle, type ExecutionProofBundle } from '../src/services/execution-proof'

async function main(): Promise<void> {
  const [file, signer] = process.argv.slice(2)
  if (!file) {
    console.error('usage: npm run proof:verify -- <bundle.json> [expectedSigner]')
    process.exit(2)
  }

  const bundle = JSON.parse(readFileSync(file, 'utf8')) as ExecutionProofBundle
  const result = await verifyProofBundle(bundle, signer as Address | undefined)

  console.log(
    JSON.stringify(
      {
        ...result,
        tag: bundle.tag,
        signer: bundle.signer,
        requestHash: bundle.requestHash,
        manifestHash: bundle.manifestHash,
      },
      null,
      2,
    ),
  )
  process.exit(result.valid ? 0 : 1)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
