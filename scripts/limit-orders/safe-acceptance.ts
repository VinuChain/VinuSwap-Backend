// Generates and validates VinuSafe's acceptOwnership() transaction for a deployed LimitOrderSettlement (spec §9.3
// step 4). Read-only: it signs and sends nothing.
//
//   LO_SETTLEMENT=0x... LO_DEPLOY_TX=0x... npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu
//       fills docs/limit-orders/handover/accept-ownership.template.json with `to` = LO_SETTLEMENT and the current
//       VinuSafe nonce, validates it, and only if it passes writes it to LO_SAFE_TX_OUT (default
//       docs/limit-orders/handover/accept-ownership.<address>.json).
//   LO_SETTLEMENT=0x... LO_DEPLOY_TX=0x... LO_SAFE_TX=<file> npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu
//       validates an existing file only (an empty LO_SAFE_TX is refused). Run it again immediately before the owners
//       sign, and again after execution with LO_PHASE=post-accept for the post-acceptance checks. LO_PHASE is
//       pre-accept (the default) or post-accept; any other value is refused. LO_RPC_URL repeats a validation of the same
//       file, or the post-accept run, against a second RPC; never generate a second file that way
//       (docs/limit-orders/handover/README.md).
//
// LO_DEPLOY_TX is the deployment's transaction hash, which deploy.ts prints: every phase checks that this transaction
// created the settlement from the audited creation code (handover-lib's deployTxChecks). LO_APPROVED_BYTECODE_HASH,
// required in every phase as deploy.ts requires it, is the creation bytecode hash the audit (#28) approved: the run
// refuses a checkout whose compiled hash differs, so "audited" means that hash, and the output prints it.
//
// Two outcomes, as §9.3 step 4 has: PASS, or STOP with the reasons (exit code 1). Every difference stops it, and so
// does every read that fails or that strict-rpc.ts cannot vouch for. It refuses any RPC whose chain id is not 207. It
// cannot detect an RPC that lies consistently: docs/limit-orders/handover/README.md says what the operator does.
import fs from 'fs'
import path from 'path'
import { ethers } from 'hardhat'
import { CHAIN_ID, SafeTxFile, TEMPLATE_PATH as TEMPLATE, artifactInfo, buildSafeTx, isTxHash, networkReader, safeFileProblems, stateChecks, validateSafeTx } from './handover-lib'
import { StrictReader, safeCode } from './strict-rpc'

export interface RunOptions {
  settlement: string
  deployTx: string // the deployment's transaction hash, from deploy.ts
  safeTx?: string // validate this file instead of generating one
  out?: string // where to write a generated file
  phase?: 'pre-accept' | 'post-accept'
  chainId?: number // the chain the file must name: 207 (the default); the fork rehearsal passes its local chain id
  requireChainId?: number // refuse an RPC whose chain id differs, checked after the local checks (the CLI passes 207)
  approvedBytecodeHash?: string // refuse a checkout whose creation bytecode hash differs, before any request (the CLI requires it)
}

export interface RunResult {
  ok: boolean
  mode?: 'generated' | 'validated' | 'post-accept' // what this run checked
  problems: string[] // every difference found; any one stops the handover
  file?: string // the Safe transaction file validated, or written after it passed
  tx?: SafeTxFile
  safeTxHash?: string
  safeNonce?: string
  callOk?: boolean // eth_call of the acceptance from VinuSafe succeeded
  state?: unknown
  bytecodeHash?: string // keccak256 of this checkout's creation bytecode, the code every check compares with
}

/// The script's whole behaviour, callable from the fork rehearsal. Returns ok = false on any failed check.
export async function runSafeAcceptance(r: StrictReader, opts: RunOptions): Promise<RunResult> {
  const { bytecodeHash } = await artifactInfo()
  if (opts.approvedBytecodeHash !== undefined && opts.approvedBytecodeHash.toLowerCase() !== bytecodeHash.toLowerCase()) {
    throw new Error(`this checkout's creation bytecode hash ${bytecodeHash} != LO_APPROVED_BYTECODE_HASH ${opts.approvedBytecodeHash || '(empty)'}: check out and compile the audited commit`)
  }
  return { ...(await run(r, opts)), bytecodeHash }
}

async function run(r: StrictReader, opts: RunOptions): Promise<RunResult> {
  const { settlement } = opts
  if (!settlement || !ethers.utils.isAddress(settlement)) throw new Error('set LO_SETTLEMENT to the deployed settlement address')
  if (!isTxHash(opts.deployTx)) throw new Error('set LO_DEPLOY_TX to the deployment transaction hash that deploy.ts printed')
  if (opts.safeTx === '') throw new Error('LO_SAFE_TX is set but empty: name the file to validate, or unset it to generate one')
  const chainId = opts.chainId ?? CHAIN_ID
  const post = opts.phase === 'post-accept'
  // Only the Safe file needs the template: the deciding post-accept checks never depend on it.
  const template: SafeTxFile | undefined = post ? undefined : JSON.parse(fs.readFileSync(TEMPLATE, 'utf8'))
  const validating = opts.safeTx !== undefined && !post
  let tx: SafeTxFile | undefined
  let file: string | undefined
  if (validating) {
    // Everything that needs no RPC is checked before the first request.
    file = opts.safeTx
    tx = JSON.parse(fs.readFileSync(file!, 'utf8'))
    const schema = safeFileProblems(tx, template, settlement, chainId)
    if (schema.length) return { ok: false, mode: 'validated', problems: schema, file, callOk: false }
  }
  if (opts.requireChainId !== undefined) {
    const connected = await r.chainId()
    if (connected !== opts.requireChainId) throw new Error(`connected to chain ${connected}; this script runs against chain ${opts.requireChainId} only`)
  }

  if (post) {
    const checked = await stateChecks(r, settlement, opts.deployTx, 'post-accept')
    return { ok: checked.problems.length === 0, mode: 'post-accept', problems: checked.problems, state: checked.reads }
  }

  // A generated file is validated at the snapshot it was built at, so a latest block that goes back stops it too.
  const snapshot = validating ? undefined : await r.block()
  if (!validating) tx = await buildSafeTx(r, template, settlement, chainId, snapshot)
  const result = await validateSafeTx(r, tx, template, settlement, { chainId, deployTx: opts.deployTx, snapshot })
  if (!validating && result.ok) {
    // Written only once it passes, so signers never see a file that failed validation.
    file = opts.out || path.join(path.dirname(TEMPLATE), `accept-ownership.${ethers.utils.getAddress(settlement)}.json`)
    fs.writeFileSync(file, JSON.stringify(tx, null, 2) + '\n')
  }
  return { ...result, mode: validating ? 'validated' : 'generated', file, tx }
}

// The fixable kinds of reason per phase (§9.3 step 4); any other reason means following §9.3 step 4's failure path.
const RERUN = {
  pre: 'Only if every reason is a wrong input, a stale file, a failed request, a node that is behind or a step not yet run, fix that and run again, and act only on a run that passes.',
  post: 'Only if every reason is a wrong input, a failed request or a node that is behind, fix that and run again, and act only on a run that passes.',
}
const FAILURE = {
  pre: 'Otherwise follow §9.3 step 4: if the reasons show the contract unpaused or an order placed, the Deployer EOA first pauses it and checks paused() == true, and any order follows §9.4 steps 2-3; then abandon this deployment and restart from step 1.',
  post: 'Otherwise follow §9.3 step 4: pause from the Safe if unpaused, §9.4 for any order, then abandon.',
}

/// What the operator must do after a run: nothing more if it passed, otherwise stop. The reasons say why; §9.3 step 4
/// says what follows (fix an input and run again, or abandon the deployment).
export function advice(result: RunResult, post: boolean): string | undefined {
  if (result.ok) return undefined
  return post
    ? `STOP: a post-acceptance check failed. Do not publish and do not unpause. ${RERUN.post} ${FAILURE.post}`
    : `STOP: a pre-accept check failed. Do not sign or execute. ${RERUN.pre} ${FAILURE.pre}`
}

/// What the operator must do when a run did not complete: the same rule over the error and the problems it lists.
export function errorAdvice(post: boolean): string {
  return post
    ? `STOP: the check did not complete. Do not publish and do not unpause. The error and the problems it lists, found before it failed, are the reasons: a listed paused() != true means pause from the Safe now. ${RERUN.post} ${FAILURE.post}`
    : `STOP: the check did not complete. Do not sign or execute. The error and the problems it lists, found before it failed, are the reasons. ${RERUN.pre} ${FAILURE.pre}`
}

async function main() {
  const phase = process.env.LO_PHASE ?? 'pre-accept' // only an unset LO_PHASE means the default; an empty one is refused
  if (phase !== 'pre-accept' && phase !== 'post-accept') throw new Error(`LO_PHASE=${phase}: set pre-accept (the default) or post-accept`)
  const post = phase === 'post-accept'
  const approved = process.env.LO_APPROVED_BYTECODE_HASH
  if (!approved) throw new Error('set LO_APPROVED_BYTECODE_HASH to the creation bytecode hash the audit (#28) approved, as deploy.ts requires')
  const reader = networkReader()
  const result = await runSafeAcceptance(reader, {
    requireChainId: CHAIN_ID,
    approvedBytecodeHash: approved,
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
    // The message only, never the error object and its cause chain (handover-lib, signerCall).
    const code = safeCode(e)
    console.error(`${e?.message ?? String(e)}${code !== undefined ? ` (code ${code})` : ''}`)
    console.error(errorAdvice(process.env.LO_PHASE === 'post-accept'))
    process.exitCode = 1
  })
}
