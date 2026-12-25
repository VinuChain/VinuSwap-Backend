// LimitOrderSettlement deployment, spec §9.3 steps 1-3 (owner ticket #45, after the audit in #28).
//
//   npx hardhat run scripts/limit-orders/deploy.ts --network vinu      # step 1 only: prints the comparison, sends nothing
//   LO_DEPLOY_SEND=1 LO_APPROVED_BYTECODE_HASH=0x... npx hardhat run scripts/limit-orders/deploy.ts --network vinu
//                                                                      # steps 1-3: deploy from the Deployer EOA, check the
//                                                                      # reads, then nominate VinuSafe (transferOwnership)
//
// Send mode refuses to broadcast unless the chain id is 207 and the local creation bytecode's keccak256 equals
// LO_APPROVED_BYTECODE_HASH, the hash the audit (#28) and the rehearsal approved. The constructor arguments are fixed by
// handover-lib's EXPECTED, with initialOwner the Deployer EOA, which step 1 checks. It also refuses LO_RPC_URL, so its
// checks read the same network the signer sends to, and a signer whose own chain id is not 207. LO_RPC_URL is only for
// repeating safe-acceptance.ts's read-only validation (docs/limit-orders/handover/README.md).
//
// Step 4 (the Safe's acceptOwnership) is scripts/limit-orders/safe-acceptance.ts. The rehearsal of all four steps on a
// chain-207 fork is test/limit-orders/handover.fork.spec.ts.
import { ethers, network } from 'hardhat'
import { CHAIN_ID, EXPECTED, checkDeployment, deploy, errorText, networkReader, nominate, preDeployComparison, signerCall } from './handover-lib'

/// Why send mode must not broadcast, or undefined to go on. Called as each value becomes known; a value not yet known
/// is left out.
export function refuseSend(o: { rpcUrl?: string; chainId?: number; signerChainId?: number; approved?: string; bytecodeHash?: string }): string | undefined {
  if (o.rpcUrl !== undefined) return 'LO_RPC_URL is set: unset it, so the checks read the network the signer sends to'
  if (o.chainId !== undefined && o.chainId !== CHAIN_ID) return `chain ${o.chainId} is not ${CHAIN_ID}`
  if (o.signerChainId !== undefined && o.signerChainId !== CHAIN_ID) return `the signer's chain ${o.signerChainId} is not ${CHAIN_ID}`
  if (o.bytecodeHash !== undefined && (!o.approved || o.approved.toLowerCase() !== o.bytecodeHash.toLowerCase())) {
    return `creation bytecode hash ${o.bytecodeHash} != LO_APPROVED_BYTECODE_HASH ${o.approved || '(unset)'}`
  }
  return undefined
}

// The send can hang before any hash is known (handover-lib's sendStep): what to do then.
export const HANG_BEFORE_HASH = "If this hangs or is interrupted before a hash is printed, it may have been broadcast: do not run send mode again; check the Deployer EOA's latest nonce and transactions on an explorer first (README step 1)."

function stopIf(why: string | undefined) {
  if (why) throw new Error(`refusing to send: ${why}`)
}

async function main() {
  const send = process.env.LO_DEPLOY_SEND === '1'
  if (send) stopIf(refuseSend({ rpcUrl: process.env.LO_RPC_URL }))
  const [signer] = await signerCall('loading the signer', () => ethers.getSigners())
  if (!signer) throw new Error('no signer configured for this network')
  const deployer = await signerCall("the signer's address", () => signer.getAddress())
  const reader = networkReader() // every check reads through strict-rpc.ts
  const chainId = await reader.chainId()
  console.log(`network ${network.name}, chainId ${chainId}, deployer ${deployer}`)

  const cmp = await preDeployComparison(reader, deployer)
  console.log('step 1: comparison')
  console.log(JSON.stringify({ ...cmp, vinuSafe: EXPECTED.vinuSafe }, null, 2))

  if (!send) {
    console.log('dry run: nothing sent. Set LO_DEPLOY_SEND=1 and LO_APPROVED_BYTECODE_HASH to deploy and nominate.')
    return
  }
  stopIf(
    refuseSend({
      rpcUrl: process.env.LO_RPC_URL,
      chainId,
      signerChainId: await signerCall("the signer's chain id", () => signer.getChainId()),
      approved: process.env.LO_APPROVED_BYTECODE_HASH,
      bytecodeHash: cmp.bytecodeHash,
    })
  )

  // A line before each send, and each hash as soon as its transaction is sent, before its receipt (README step 1).
  console.log(`step 2: sending the deployment. ${HANG_BEFORE_HASH}`)
  const d = await deploy(signer, (s) => console.log(`step 2: sent the deployment of ${s.address} in ${s.txHash}; record this hash now`))
  console.log(`step 2: deployed ${d.address} in ${d.txHash} (block ${d.block})`)
  // Any failure from here on names the transaction it follows and what to do next (STEP2_ABANDON, STEP3_CHECK).
  await checkDeployment(reader, d, deployer, (reads) => console.log(JSON.stringify(reads, null, 2)))

  console.log(`step 3: sending the nomination of ${EXPECTED.vinuSafe} to ${d.address}. ${HANG_BEFORE_HASH}`)
  const n = await nominate(signer, d.address, reader, (s) => console.log(`step 3: sent the nomination in ${s.txHash}; record this hash now`))
  console.log(`step 3: nominated ${EXPECTED.vinuSafe} in ${n.txHash} (block ${n.block})`)
  console.log(`next: LO_APPROVED_BYTECODE_HASH=${process.env.LO_APPROVED_BYTECODE_HASH} LO_SETTLEMENT=${d.address} LO_DEPLOY_TX=${d.txHash} npx hardhat run scripts/limit-orders/safe-acceptance.ts --network ${network.name}`)
}

if (require.main === module) {
  main().catch((e) => {
    // The message only, never the error object and its cause chain: signer-path errors are made safe in handover-lib.
    console.error(errorText(e))
    process.exitCode = 1
  })
}
