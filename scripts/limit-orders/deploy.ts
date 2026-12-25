// LimitOrderSettlement deployment, spec §9.3 steps 1-3 (owner ticket #45, after the audit in #28).
//
//   npx hardhat run scripts/limit-orders/deploy.ts --network vinu      # dry run: step 1 only, sends nothing, needs no key
//   LO_DEPLOY_SEND=1 LO_DEPLOY_NONCE=<n> LO_APPROVED_BYTECODE_HASH=0x... npx hardhat run ... --network vinu
//                                                                      # steps 1-3: deploy from the Deployer EOA, check the
//                                                                      # reads, then nominate VinuSafe (transferOwnership)
//   LO_DEPLOY_SEND=1 LO_RESUME_DEPLOY_TX=0x... LO_APPROVED_BYTECODE_HASH=0x... npx hardhat run ... --network vinu
//                                                                      # continue from a deployment that is on chain:
//                                                                      # deploys nothing, checks it, then nominates
//   LO_RESUME_DEPLOY_TX=0x... LO_APPROVED_BYTECODE_HASH=0x... npx hardhat run ... --network vinu
//                                                                      # only checks that deployment: sends nothing,
//                                                                      # needs no key, and accepts LO_RPC_URL
//
// Send mode refuses to broadcast unless the chain id is 207 and the local creation bytecode's keccak256 equals
// LO_APPROVED_BYTECODE_HASH: the hash the audit (#28) will approve, taken from the audit's report and never from this
// script's output, which only shows what this checkout compiles to. The constructor arguments are fixed by
// handover-lib's EXPECTED, with initialOwner the Deployer EOA, which step 1 checks. It also refuses LO_RPC_URL, so its
// checks read the same network the signer sends to, a signer whose own chain id is not 207, and an account with a
// transaction still pending. LO_DEPLOY_NONCE is deployerNonce.latest from a dry run: a new deployment is sent at that
// nonce or not at all, so repeating a command that already deployed cannot make a second contract. It is not used when
// continuing from a deployment. LO_RPC_URL is only for the runs that send nothing: a dry run, a check of a deployment,
// and repeating safe-acceptance.ts's validation (docs/limit-orders/handover/README.md). A check, and a dry run with
// LO_RPC_URL, load no signer: they depend neither on the network's own RPC nor on the key that is configured.
//
// Step 4 (the Safe's acceptOwnership) is scripts/limit-orders/safe-acceptance.ts. The rehearsal of all four steps on a
// chain-207 fork is test/limit-orders/handover.fork.spec.ts.
import { Signer } from 'ethers'
import { ethers, network } from 'hardhat'
import { CHAIN_ID, EXPECTED, STEP2_NEXT, checkDeployment, deploy, errorText, networkReader, nominate, preDeployComparison, resumeDeployment, rpcSource, signerCall } from './handover-lib'
import { StrictReader } from './strict-rpc'

export interface Nonces {
  latest: number // the account's next nonce
  pending: number // higher than latest when the node holds a transaction from it that is not mined
}

/// Why send mode must not broadcast, or undefined to go on. Called as each value becomes known; a value not yet known
/// is left out.
export function refuseSend(o: { rpcUrl?: string; chainId?: number; signerChainId?: number; approved?: string; bytecodeHash?: string; nonces?: Nonces; deployNonce?: string }): string | undefined {
  if (o.rpcUrl !== undefined) return 'LO_RPC_URL is set: unset it, so the checks read the network the signer sends to'
  if (o.chainId !== undefined && o.chainId !== CHAIN_ID) return `chain ${o.chainId} is not ${CHAIN_ID}`
  if (o.signerChainId !== undefined && o.signerChainId !== CHAIN_ID) return `the signer's chain ${o.signerChainId} is not ${CHAIN_ID}`
  if (o.bytecodeHash !== undefined && (!o.approved || o.approved.toLowerCase() !== o.bytecodeHash.toLowerCase())) {
    return `creation bytecode hash ${o.bytecodeHash} != LO_APPROVED_BYTECODE_HASH ${o.approved || '(unset)'}: take the approved hash from the audit's report (#28), never from this output`
  }
  if (o.nonces && o.nonces.pending !== o.nonces.latest) {
    return `the Deployer EOA has a transaction that is not mined (next nonce ${o.nonces.latest}, ${o.nonces.pending} with pending ones). Look it up on an explorer first. If it is a deployment or a nomination, follow the row for its hash in README step 1's table. Otherwise wait until it is mined, then run again; a new deployment needs a new dry run`
  }
  if (o.nonces && o.deployNonce !== undefined && o.deployNonce !== String(o.nonces.latest)) {
    return `LO_DEPLOY_NONCE ${o.deployNonce || '(unset)'} is not the Deployer EOA's next nonce ${o.nonces.latest}. If an earlier run may have sent a deployment, look it up on an explorer first and follow the row for a deployment hash in README step 1's table. Only for a new deployment, take deployerNonce.latest from a new dry run (README step 1)`
  }
  return undefined
}

// The send can hang before any hash is known (handover-lib's sendStep): what to do then.
export const HANG_BEFORE_HASH = "If this hangs or is interrupted before a hash is printed, it may have been broadcast: do not run send mode again; check the Deployer EOA's latest nonce and transactions on an explorer first (README step 1)."

function stopIf(why: string | undefined, what = 'send') {
  if (why) throw new Error(`refusing to ${what}: ${why}`)
}

export interface DeployRun {
  env: Record<string, string | undefined>
  signer: () => Promise<Signer | undefined>
  reader: () => StrictReader // called only after the environment is accepted
  source: () => string // which RPC the reader reads, without its URL
  networkName: string
  log: (line: string) => void
}

/// The script's whole behaviour, callable from the tests. Any refusal or failure throws.
export async function runDeploy(o: DeployRun): Promise<void> {
  const { env, log } = o
  const send = env.LO_DEPLOY_SEND === '1'
  const resume = env.LO_RESUME_DEPLOY_TX
  if (send) stopIf(refuseSend({ rpcUrl: env.LO_RPC_URL }))
  // Loading a signer asks the network's own RPC, which may be the one in doubt.
  const keyless = !send && (resume !== undefined || env.LO_RPC_URL !== undefined)
  const signer = keyless ? undefined : await signerCall('loading the signer', o.signer)
  if (send && !signer) throw new Error('no signer configured for this network')
  const deployer = signer ? await signerCall("the signer's address", () => signer.getAddress()) : EXPECTED.deployer
  const reader = o.reader() // every check reads through strict-rpc.ts
  const nonces = async (): Promise<Nonces> => ({ latest: await reader.nonce(deployer, 'latest'), pending: await reader.nonce(deployer, 'pending') })
  const chainId = await reader.chainId()
  log(`network ${o.networkName}, chainId ${chainId}, deployer ${deployer}${signer ? '' : ` (no signer ${keyless ? 'loaded' : 'configured'}: the expected Deployer EOA)`}, reading from ${o.source()}`)

  const cmp = await preDeployComparison(reader, deployer)
  const before = await nonces()
  log('step 1: comparison')
  log(JSON.stringify({ ...cmp, vinuSafe: EXPECTED.vinuSafe, deployerNonce: before }, null, 2))

  const show = (reads: Record<string, unknown>) => log(JSON.stringify(reads, null, 2))
  if (!send && resume !== undefined) {
    stopIf(refuseSend({ chainId, approved: env.LO_APPROVED_BYTECODE_HASH, bytecodeHash: cmp.bytecodeHash }), 'check')
    const found = await resumeDeployment(reader, resume)
    await checkDeployment(reader, found, EXPECTED.deployer, show)
    log(`check only: ${found.address}, deployed in ${found.txHash} (block ${found.block}), passes step 2 on this RPC. Nothing was sent, and VinuSafe is not nominated yet. If another RPC found a problem, the two disagree: nominate nothing until an explorer or #45's own node shows which is right, then follow the row for a deployment hash in README step 1's table.`)
    return
  }
  if (!send || !signer) {
    log("dry run: nothing sent. bytecodeHash is this checkout's own: compare it with the audit's report (#28), and use the report's value as LO_APPROVED_BYTECODE_HASH. For a new deployment, set LO_DEPLOY_SEND=1 and LO_DEPLOY_NONCE to deployerNonce.latest as well.")
    return
  }
  stopIf(
    refuseSend({
      rpcUrl: env.LO_RPC_URL,
      chainId,
      signerChainId: await signerCall("the signer's chain id", () => signer.getChainId()),
      approved: env.LO_APPROVED_BYTECODE_HASH,
      bytecodeHash: cmp.bytecodeHash,
      nonces: before,
      ...(resume === undefined ? { deployNonce: env.LO_DEPLOY_NONCE ?? '' } : {}),
    })
  )

  let d: { address: string; txHash: string; block: number; nonce?: number }
  if (resume !== undefined) {
    d = await resumeDeployment(reader, resume)
    log(`step 2: continuing from ${d.address}, deployed in ${d.txHash} (block ${d.block}); nothing is deployed`)
  } else {
    // A line before each send, and each hash as soon as its transaction is sent, before its receipt (README step 1).
    log(`step 2: sending the deployment, nonce ${before.latest}. ${HANG_BEFORE_HASH}`)
    d = await deploy(signer, (s) => log(`step 2: sent the deployment of ${s.address} in ${s.txHash} (nonce ${s.nonce}); record this hash and nonce now`), before.latest)
    log(`step 2: deployed ${d.address} in ${d.txHash} (block ${d.block})`)
  }
  // Any failure from here on names the transaction it follows and what to do next (STEP2_NEXT, STEP3_CHECK).
  await checkDeployment(reader, d, deployer, show)
  let nonce: number
  try {
    const now = await nonces()
    stopIf(refuseSend({ nonces: now }))
    if (d.nonce !== undefined && now.latest <= d.nonce) throw new Error(`the node is behind: it gives next nonce ${now.latest}, and the deployment used ${d.nonce}`)
    nonce = now.latest
    log(`step 3: sending the nomination of ${EXPECTED.vinuSafe} to ${d.address}, nonce ${nonce}. ${HANG_BEFORE_HASH}`)
  } catch (e: any) {
    throw Object.assign(new Error(`the nomination of ${d.address} (${d.txHash}) was not sent: ${e?.message ?? e}. ${STEP2_NEXT}`), { code: e?.code, cause: e })
  }
  const n = await nominate(signer, d.address, reader, (s) => log(`step 3: sent the nomination in ${s.txHash} (nonce ${s.nonce}); record this hash and nonce now`), nonce)
  log(`step 3: nominated ${EXPECTED.vinuSafe} in ${n.txHash} (block ${n.block})`)
  log(`next: LO_APPROVED_BYTECODE_HASH=${env.LO_APPROVED_BYTECODE_HASH} LO_SETTLEMENT=${d.address} LO_DEPLOY_TX=${d.txHash} npx hardhat run scripts/limit-orders/safe-acceptance.ts --network ${o.networkName}`)
}

if (require.main === module) {
  runDeploy({
    env: process.env,
    signer: async () => (await ethers.getSigners())[0],
    reader: () => networkReader(),
    source: () => rpcSource().source,
    networkName: network.name,
    log: (line) => console.log(line),
  }).catch((e) => {
    // The message only, never the error object and its cause chain: signer-path errors are made safe in handover-lib.
    console.error(errorText(e))
    process.exitCode = 1
  })
}
