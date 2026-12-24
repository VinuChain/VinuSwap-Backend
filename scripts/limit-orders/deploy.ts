// LimitOrderSettlement deployment, spec §9.3 steps 1-3 (owner ticket #45, after the audit in #28).
//
//   npx hardhat run scripts/limit-orders/deploy.ts --network vinu      # step 1 only: prints the comparison, sends nothing
//   LO_DEPLOY_SEND=1 LO_APPROVED_BYTECODE_HASH=0x... npx hardhat run scripts/limit-orders/deploy.ts --network vinu
//                                                                      # steps 1-3: deploy from the Deployer EOA, check the
//                                                                      # reads, then nominate VinuSafe (transferOwnership)
//
// Send mode refuses to broadcast unless the chain id is 207 and the local creation bytecode's keccak256 equals
// LO_APPROVED_BYTECODE_HASH, the hash the audit (#28) and the rehearsal approved. The constructor arguments are fixed by
// handover-lib's EXPECTED, with initialOwner the Deployer EOA, which step 1 checks.
//
// Step 4 (the Safe's acceptOwnership) is scripts/limit-orders/safe-acceptance.ts. The rehearsal of all four steps on a
// chain-207 fork is test/limit-orders/handover.fork.spec.ts.
import { ethers, network } from 'hardhat'
import { CHAIN_ID, EXPECTED, deploy, networkReader, nominate, postDeployReads, preDeployComparison } from './handover-lib'

async function main() {
  const [signer] = await ethers.getSigners()
  if (!signer) throw new Error('no signer configured for this network')
  const deployer = await signer.getAddress()
  const reader = networkReader() // every check reads through strict-rpc.ts
  const chainId = await reader.chainId()
  console.log(`network ${network.name}, chainId ${chainId}, deployer ${deployer}`)

  const cmp = await preDeployComparison(reader, deployer)
  console.log('step 1: comparison')
  console.log(JSON.stringify({ ...cmp, vinuSafe: EXPECTED.vinuSafe }, null, 2))

  if (process.env.LO_DEPLOY_SEND !== '1') {
    console.log('dry run: nothing sent. Set LO_DEPLOY_SEND=1 and LO_APPROVED_BYTECODE_HASH to deploy and nominate.')
    return
  }
  if (chainId !== CHAIN_ID) throw new Error(`refusing to send: chain ${chainId} is not ${CHAIN_ID}`)
  const approved = process.env.LO_APPROVED_BYTECODE_HASH
  if (!approved || approved.toLowerCase() !== cmp.bytecodeHash.toLowerCase()) {
    throw new Error(`refusing to send: creation bytecode hash ${cmp.bytecodeHash} != LO_APPROVED_BYTECODE_HASH ${approved ?? '(unset)'}`)
  }

  const d = await deploy(signer)
  console.log(`step 2: deployed ${d.address} in ${d.txHash} (block ${d.block})`)
  const post = await postDeployReads(reader, d.address, deployer)
  console.log(JSON.stringify(post.reads, null, 2))
  if (post.problems.length) throw new Error(`step 2 checks failed, do not nominate: ${post.problems.join('; ')}`)

  const n = await nominate(signer, d.address, reader)
  console.log(`step 3: nominated ${EXPECTED.vinuSafe} in ${n.txHash} (block ${n.block})`)
  console.log(`next: npx hardhat run scripts/limit-orders/safe-acceptance.ts --network ${network.name} with LO_SETTLEMENT=${d.address} LO_DEPLOY_TX=${d.txHash}`)
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
