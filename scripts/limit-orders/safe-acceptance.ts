// Generates and validates VinuSafe's acceptOwnership() transaction for a deployed LimitOrderSettlement (spec §9.3
// step 4). Read-only: it signs and sends nothing.
//
//   LO_SETTLEMENT=0x... npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu
//       fills docs/limit-orders/handover/accept-ownership.template.json with `to` = LO_SETTLEMENT and the current
//       VinuSafe nonce, writes it to LO_SAFE_TX_OUT (default docs/limit-orders/handover/accept-ownership.<address>.json)
//       and validates it.
//   LO_SETTLEMENT=0x... LO_SAFE_TX=<file> npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu
//       validates an existing file only. Run it again immediately before the owners sign, and again after execution
//       with LO_PHASE=post-accept for the post-acceptance checks.
//
// Exit code 1 on any failed check.
import fs from 'fs'
import path from 'path'
import { ethers } from 'hardhat'
import { providers } from 'ethers'
import { SafeTxFile, TEMPLATE_PATH as TEMPLATE, buildSafeTx, stateChecks, validateSafeTx } from './handover-lib'

export interface RunOptions {
  settlement: string
  safeTx?: string // validate this file instead of generating one
  out?: string // where to write a generated file
  phase?: 'pre-accept' | 'post-accept'
}

export interface RunResult {
  ok: boolean
  problems: string[]
  file?: string // the Safe transaction file generated or validated
  tx?: SafeTxFile
  safeTxHash?: string
  safeNonce?: string
  callOk?: boolean // eth_call of the acceptance from VinuSafe succeeded
  state?: unknown
}

/// The script's whole behaviour, callable from the fork rehearsal. Returns ok = false on any failed check.
export async function runSafeAcceptance(provider: providers.Provider, opts: RunOptions): Promise<RunResult> {
  const { settlement } = opts
  if (!settlement || !ethers.utils.isAddress(settlement)) throw new Error('set LO_SETTLEMENT to the deployed settlement address')
  const { chainId } = await provider.getNetwork()

  if (opts.phase === 'post-accept') {
    const post = await stateChecks(provider, settlement, 'post-accept')
    return { ok: post.problems.length === 0, problems: post.problems, state: post.reads }
  }

  let tx: SafeTxFile
  let file: string
  if (opts.safeTx) {
    file = opts.safeTx
    tx = JSON.parse(fs.readFileSync(file, 'utf8'))
  } else {
    const template: SafeTxFile = JSON.parse(fs.readFileSync(TEMPLATE, 'utf8'))
    tx = await buildSafeTx(provider, template, settlement, chainId)
    file = opts.out || path.join(path.dirname(TEMPLATE), `accept-ownership.${ethers.utils.getAddress(settlement)}.json`)
    fs.writeFileSync(file, JSON.stringify(tx, null, 2) + '\n')
  }
  // The file must name the chain it is validated against (207 for #45; the local chain id in the fork rehearsal).
  const result = await validateSafeTx(provider, tx, settlement, { chainId })
  return { ...result, file, tx }
}

async function main() {
  const result = await runSafeAcceptance(ethers.provider, {
    settlement: process.env.LO_SETTLEMENT as string,
    safeTx: process.env.LO_SAFE_TX,
    out: process.env.LO_SAFE_TX_OUT,
    phase: process.env.LO_PHASE === 'post-accept' ? 'post-accept' : 'pre-accept',
  })
  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) {
    if (process.env.LO_PHASE === 'post-accept') {
      console.error('POST-ACCEPTANCE CHECK FAILED: do not publish. Pause from the Safe if unpaused, let owners cancel any order (§9.4), and abandon this deployment (§9.3 step 4).')
    } else {
      console.error('PRE-ACCEPT CHECK FAILED: do not execute. Abandon this deployment and restart from §9.3 step 1.')
    }
    process.exitCode = 1
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
}
