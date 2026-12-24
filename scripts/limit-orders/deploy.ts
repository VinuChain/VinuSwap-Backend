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
import { CHAIN_ID, EXPECTED, deploy, networkReader, nominate, postDeployReads, preDeployComparison } from './handover-lib'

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

/// What a step-2 STOP after a successful deployment means: send mode cannot resume, so a rerun would deploy again.
export const STEP2_ABANDON = 'Nothing was nominated. Do not run send mode again to retry: it deploys a new contract. Abandon this deployment (it is paused and empty) and restart from step 1.'

function stopIf(why: string | undefined) {
  if (why) throw new Error(`refusing to send: ${why}`)
}

async function main() {
  const send = process.env.LO_DEPLOY_SEND === '1'
  if (send) stopIf(refuseSend({ rpcUrl: process.env.LO_RPC_URL }))
  const [signer] = await ethers.getSigners()
  if (!signer) throw new Error('no signer configured for this network')
  const deployer = await signer.getAddress()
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
      signerChainId: await signer.getChainId(),
      approved: process.env.LO_APPROVED_BYTECODE_HASH,
      bytecodeHash: cmp.bytecodeHash,
    })
  )

  const d = await deploy(signer)
  console.log(`step 2: deployed ${d.address} in ${d.txHash} (block ${d.block})`)
  const post = await postDeployReads(reader, d.address, deployer, d.block).catch((e) => {
    throw Object.assign(new Error(`step 2 reads failed after deploying ${d.address} in ${d.txHash}: ${e?.message ?? e}. ${STEP2_ABANDON}`), { code: e?.code, cause: e })
  })
  console.log(JSON.stringify(post.reads, null, 2))
  if (post.problems.length) throw new Error(`step 2 checks failed for ${d.address} (${d.txHash}): ${post.problems.join('; ')}. ${STEP2_ABANDON}`)

  const n = await nominate(signer, d.address, reader)
  console.log(`step 3: nominated ${EXPECTED.vinuSafe} in ${n.txHash} (block ${n.block})`)
  console.log(`next: npx hardhat run scripts/limit-orders/safe-acceptance.ts --network ${network.name} with LO_SETTLEMENT=${d.address} LO_DEPLOY_TX=${d.txHash}`)
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
}
