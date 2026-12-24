// LimitOrderSettlement deployment, spec §9.3 steps 1-3 (owner ticket #45, after the audit in #28).
//
//   npx hardhat run scripts/limit-orders/deploy.ts --network vinu      # step 1 only: prints the comparison, sends nothing
//   LO_DEPLOY_SEND=1 npx hardhat run scripts/limit-orders/deploy.ts --network vinu
//                                                                      # steps 1-3: deploy from the Deployer EOA, check the
//                                                                      # reads, then nominate VinuSafe (transferOwnership)
//
// Step 4 (the Safe's acceptOwnership) is scripts/limit-orders/safe-acceptance.ts. The rehearsal of all four steps on a
// chain-207 fork is test/limit-orders/handover.fork.spec.ts.
import { ethers, network } from 'hardhat'
import { EXPECTED, deploy, nominate, postDeployReads, preDeployComparison } from './handover-lib'

async function main() {
  const [signer] = await ethers.getSigners()
  if (!signer) throw new Error('no signer configured for this network')
  const deployer = await signer.getAddress()
  const { chainId } = await ethers.provider.getNetwork()
  console.log(`network ${network.name}, chainId ${chainId}, deployer ${deployer}`)

  const cmp = await preDeployComparison(ethers.provider, deployer)
  console.log('step 1: comparison')
  console.log(JSON.stringify({ ...cmp, vinuSafe: EXPECTED.vinuSafe }, null, 2))

  if (process.env.LO_DEPLOY_SEND !== '1') {
    console.log('dry run: nothing sent. Set LO_DEPLOY_SEND=1 to deploy and nominate.')
    return
  }

  const d = await deploy(signer)
  console.log(`step 2: deployed ${d.address} in ${d.txHash} (block ${d.block})`)
  const post = await postDeployReads(ethers.provider, d.address, deployer)
  console.log(JSON.stringify(post.reads, null, 2))
  if (post.problems.length) throw new Error(`step 2 checks failed, do not nominate: ${post.problems.join('; ')}`)

  const n = await nominate(signer, d.address)
  console.log(`step 3: nominated ${EXPECTED.vinuSafe} in ${n.txHash} (block ${n.block})`)
  console.log(`next: npx hardhat run scripts/limit-orders/safe-acceptance.ts --network ${network.name} with LO_SETTLEMENT=${d.address}`)
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
