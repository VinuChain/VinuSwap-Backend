// Generates and validates VinuSafe's acceptOwnership() transaction for a deployed LimitOrderSettlement (spec §9.3
// step 4). Read-only: it signs and sends nothing.
//
//   LO_SETTLEMENT=0x... LO_DEPLOY_TX=0x... npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu
//       fills docs/limit-orders/handover/accept-ownership.template.json with `to` = LO_SETTLEMENT and the current
//       VinuSafe nonce, validates it, and only if it passes writes it to LO_SAFE_TX_OUT (default
//       docs/limit-orders/handover/accept-ownership.<address>.json).
//   LO_SETTLEMENT=0x... LO_DEPLOY_TX=0x... LO_SAFE_TX=<file> npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu
//       validates an existing file only. Run it again immediately before the owners sign, and again after execution
//       with LO_PHASE=post-accept for the post-acceptance checks. LO_PHASE is pre-accept (the default) or post-accept;
//       any other value is refused.
//
// LO_DEPLOY_TX is the deployment's transaction hash, which deploy.ts prints: every phase checks that this transaction
// created the settlement from the audited creation code (handover-lib's deployTxChecks).
//
// It refuses any network whose chain id is not 207. Exit code 1 on any failed check.
import fs from 'fs'
import path from 'path'
import { ethers } from 'hardhat'
import { providers } from 'ethers'
import { CHAIN_ID, SafeTxFile, TEMPLATE_PATH as TEMPLATE, buildSafeTx, isTxHash, stateChecks, validateSafeTx } from './handover-lib'

export interface RunOptions {
  settlement: string
  deployTx: string // the deployment's transaction hash, from deploy.ts
  safeTx?: string // validate this file instead of generating one
  out?: string // where to write a generated file
  phase?: 'pre-accept' | 'post-accept'
  chainId?: number // the chain the file must name: 207 (the default); the fork rehearsal passes its local chain id
}

export interface RunResult {
  ok: boolean
  problems: string[]
  fileProblems?: string[] // the file is wrong or stale: regenerate it
  inputProblems?: string[] // an input does not match this deployment (LO_SETTLEMENT/LO_DEPLOY_TX, LO_PHASE): fix it and run again
  stateProblems?: string[] // the deployment is not in the §9.3 state: abandon it
  rpcProblems?: string[] // a check could not run (timeout, rate limit): nothing was decided, run it again
  file?: string // the Safe transaction file validated, or written after it passed
  tx?: SafeTxFile
  safeTxHash?: string
  safeNonce?: string
  callOk?: boolean // eth_call of the acceptance from VinuSafe succeeded
  state?: unknown
}

/// The script's whole behaviour, callable from the fork rehearsal. Returns ok = false on any failed check.
export async function runSafeAcceptance(provider: providers.JsonRpcProvider, opts: RunOptions): Promise<RunResult> {
  const { settlement } = opts
  if (!settlement || !ethers.utils.isAddress(settlement)) throw new Error('set LO_SETTLEMENT to the deployed settlement address')
  if (!isTxHash(opts.deployTx)) throw new Error('set LO_DEPLOY_TX to the deployment transaction hash that deploy.ts printed')
  const chainId = opts.chainId ?? CHAIN_ID

  if (opts.phase === 'post-accept') {
    const post = await stateChecks(provider, settlement, opts.deployTx, 'post-accept')
    return { ok: post.problems.length === 0, problems: post.problems, inputProblems: post.inputProblems, stateProblems: post.stateProblems, rpcProblems: post.rpcProblems, state: post.reads }
  }

  let tx: SafeTxFile
  let file: string | undefined
  if (opts.safeTx) {
    file = opts.safeTx
    tx = JSON.parse(fs.readFileSync(file, 'utf8'))
  } else {
    const template: SafeTxFile = JSON.parse(fs.readFileSync(TEMPLATE, 'utf8'))
    tx = await buildSafeTx(provider, template, settlement, chainId)
  }
  const result = await validateSafeTx(provider, tx, settlement, { chainId, deployTx: opts.deployTx })
  if (!opts.safeTx && result.ok) {
    // Written only once it passes, so signers never see a file that failed validation.
    file = opts.out || path.join(path.dirname(TEMPLATE), `accept-ownership.${ethers.utils.getAddress(settlement)}.json`)
    fs.writeFileSync(file, JSON.stringify(tx, null, 2) + '\n')
  }
  return { ...result, file, tx }
}

const RETRY = 'A CHECK COULD NOT RUN (an RPC call failed): it decided nothing. Do not sign or publish. Run it again, and act only on a run that completes.'
/// What the operator must do after a failed run, or undefined if it passed. A decided state problem wins: a failed RPC
/// call or a wrong input elsewhere in the same run does not undo it.
export function advice(result: RunResult, post: boolean): string | undefined {
  if (result.ok) return undefined
  if (result.stateProblems?.length && post) {
    return 'POST-ACCEPTANCE CHECK FAILED: do not publish. Pause from the Safe if unpaused, let owners cancel any order (§9.4), and abandon this deployment (§9.3 step 4).'
  }
  if (result.stateProblems?.length) return 'PRE-ACCEPT CHECK FAILED: do not execute. Abandon this deployment and restart from §9.3 step 1.'
  if (result.inputProblems?.length) return CHECK_INPUT
  if (result.rpcProblems?.length) return RETRY
  return 'THE SAFE FILE IS WRONG OR STALE: do not sign it. Regenerate it (run again without LO_SAFE_TX), then validate the new file.'
}

const CHECK_INPUT = 'AN INPUT DOES NOT MATCH THIS DEPLOYMENT (see the input problems above): that proves nothing about the deployment. Do not sign or publish. Check LO_SETTLEMENT and LO_DEPLOY_TX against what deploy.ts printed and LO_PHASE against the handover step (or wait for the node to catch up), then run again.'

async function main() {
  const { chainId } = await ethers.provider.getNetwork()
  if (chainId !== CHAIN_ID) throw new Error(`connected to chain ${chainId}; this script runs against chain ${CHAIN_ID} only`)
  const phase = process.env.LO_PHASE ?? 'pre-accept' // only an unset LO_PHASE means the default; an empty one is refused
  if (phase !== 'pre-accept' && phase !== 'post-accept') throw new Error(`LO_PHASE=${phase}: set pre-accept (the default) or post-accept`)
  const post = phase === 'post-accept'
  const result = await runSafeAcceptance(ethers.provider, {
    settlement: process.env.LO_SETTLEMENT as string,
    deployTx: process.env.LO_DEPLOY_TX as string,
    safeTx: process.env.LO_SAFE_TX,
    out: process.env.LO_SAFE_TX_OUT,
    phase,
  })
  console.log(JSON.stringify(result, null, 2))
  const a = advice(result, post)
  if (a) {
    console.error(a)
    process.exitCode = 1
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e)
    console.error('THE CHECK DID NOT COMPLETE: it decided nothing. Do not sign or publish. Fix the error above (an input, a file, or the RPC connection) and run again; act only on a run that completes.')
    process.exitCode = 1
  })
}
