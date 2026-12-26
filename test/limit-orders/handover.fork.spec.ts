// Handover rehearsal on a chain-207 fork (spec §9.3, T8; ticket #77). The live VinuSafe (Safe v1.4.1, 2-of-3) and the
// Deployer EOA are impersonated on a local Hardhat fork; nothing is signed with a real key and nothing reaches chain 207.
// Every step uses deploy.ts (its whole send mode, runDeploy), safe-acceptance.ts and handover-lib.ts, the code #45 runs.
// Each test forks the latest chain-207 block (or LO_FORK_BLOCK) afresh, after checking the upstream chain id, through
// shared/fork.ts. Opt-in: LO_FORK=1.
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { time } from '@nomicfoundation/hardhat-network-helpers'
import { BigNumber, Contract, utils } from 'ethers'
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'
import { LIVE, describeFork, forkUpstream, impersonate, unfork, withSetupRetries } from './shared/fork'
import {
  EXPECTED, SELECTORS, SafeTxFile, artifactInfo, codeChecks, creationData, deploy, localSafeTxHash, runtimeMatches, safeTxHash, stateChecks,
} from '../../scripts/limit-orders/handover-lib'
import { runDeploy } from '../../scripts/limit-orders/deploy'
import { runSafeAcceptance } from '../../scripts/limit-orders/safe-acceptance'
import { StrictReader, eip1193Transport } from '../../scripts/limit-orders/strict-rpc'

// What the rehearsal needs from VinuSafe (Safe v1.4.1) to sign and execute as its owners would.
const SAFE_ABI = [
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
  'function approveHash(bytes32 hashToApprove)',
  'function approvedHashes(address owner, bytes32 hash) view returns (uint256)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address payable refundReceiver, bytes signatures) payable returns (bool)',
  'event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)',
]

/// Signatures for a Safe transaction whose hash every listed owner approved with approveHash, or that one of them
/// executes (v = 1, r = owner, sorted by owner address): the format Safe v1.4.1 checks in checkNSignatures.
function approvedHashSignatures(owners: string[]): string {
  return utils.hexConcat(
    [...owners]
      .sort((a, b) => (BigNumber.from(a).lt(BigNumber.from(b)) ? -1 : 1))
      .map((o) => utils.hexConcat([utils.hexZeroPad(o, 32), utils.hexZeroPad('0x00', 32), '0x01']))
  )
}

describeFork('LimitOrderSettlement handover rehearsal on a chain-207 fork (§9.3, T8)', function () {
  this.timeout(600_000)
  this.retries(2) // the public RPC keeps ~10 blocks (about 90 s) of state; a retry forks afresh

  let deployer: SignerWithAddress
  let safe: Contract
  let owners: SignerWithAddress[]
  let tmp: string
  let chainId: number // the fork's local chain id, passed explicitly: the CLI itself refuses anything but 207
  let approved: string // the creation bytecode hash this checkout compiles, standing in for the audited one
  // The validator's reads go through the same strict reader the CLI uses, here over the in-process fork. It refuses
  // eth_getLogs, so every run in this file also shows that the handover reads no event logs.
  const fork = eip1193Transport(network.provider)
  const rd = new StrictReader({
    request: (method, params) => (method === 'eth_getLogs' ? Promise.reject(new Error('the handover reads no event logs')) : fork.request(method, params)),
  })

  // The bytecode hash this rehearsal ran with, and its commit: §9.3 step 1 compares the audit report's hash with it.
  before(async () => {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim()
    console.log(`    rehearsed creation bytecode hash ${(await artifactInfo()).bytecodeHash} at commit ${commit}`)
  })
  // A test that passed only on a retry is named, so a run's record can tell it from a first-time pass.
  afterEach(function () {
    const attempt = (this.currentTest as any)?.currentRetry() ?? 0
    if (attempt > 0) console.log(`    retried: "${this.currentTest!.title}", attempt ${attempt + 1}`)
  })

  // Setup failures are retried inside withSetupRetries (mocha does not retry a failed hook).
  beforeEach(async () => {
    await withSetupRetries(async () => {
      await forkUpstream()
      chainId = (await ethers.provider.getNetwork()).chainId
      deployer = await impersonate(EXPECTED.deployer)
      safe = new ethers.Contract(EXPECTED.vinuSafe, SAFE_ABI, ethers.provider)
      const ownerAddrs: string[] = await safe.getOwners()
      expect(ownerAddrs.length).to.equal(3)
      expect(await safe.getThreshold()).to.equal(2)
      expect(await safe.VERSION()).to.equal('1.4.1')
      owners = await Promise.all(ownerAddrs.map((a) => impersonate(a)))
    })
    approved = (await artifactInfo()).bytecodeHash
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-handover-'))
  })
  afterEach(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }))
  after(async () => unfork())

  // deploy.ts, whole, as #45 runs it. Only the chain id differs here: the script refuses anything but 207, and the fork's
  // local chain id is another, so the reader's and the signer's answers to that one question are replaced.
  async function deployScript(env: Record<string, string>, loadSigner = true) {
    const lines: string[] = []
    const as207 = new StrictReader({ request: (method, params) => (method === 'eth_chainId' ? Promise.resolve('0xcf') : rd.transport.request(method, params)) })
    const signer = Object.assign(Object.create(Object.getPrototypeOf(deployer)), deployer, { getChainId: async () => 207 })
    await runDeploy({
      env: { LO_APPROVED_BYTECODE_HASH: approved, ...env },
      signer: async () => (loadSigner ? signer : expect.fail('loaded a signer')), reader: () => as207, source: () => 'the fork', networkName: 'vinu', log: (line) => lines.push(line),
    })
    return lines.join('\n')
  }

  async function sendMode(env: Record<string, string> = {}) {
    const log = await deployScript({ LO_DEPLOY_SEND: '1', ...env })
    const [, nominated] = log.match(/^step 3: nominated 0x\w+ in (0x\w{64}) \(block \d+\)$/m)!
    const [, address, txHash] = log.match(/^next: .* LO_SETTLEMENT=(0x\w{40}) LO_DEPLOY_TX=(0x\w{64}) /m)!
    return { log, nominated, address, txHash }
  }

  // §9.3 steps 1-3.
  async function stepsOneToThree() {
    const d = await sendMode({ LO_DEPLOY_NONCE: String(await ethers.provider.getTransactionCount(deployer.address)) })
    // The transaction on chain is the audited creation with the live wiring.
    expect((await ethers.provider.getTransaction(d.txHash)).data).to.equal(await creationData())
    expect([EXPECTED.router, EXPECTED.wvc, EXPECTED.factory]).to.deep.equal([LIVE.ROUTER, LIVE.WVC, LIVE.FACTORY])
    const settlement = await ethers.getContractAt('LimitOrderSettlement', d.address)
    const r = await ethers.provider.getTransactionReceipt(d.nominated)
    const started = r.logs.filter((x) => x.topics[0] === settlement.interface.getEventTopic('OwnershipTransferStarted'))
    expect(started.length).to.equal(1)
    const ev = settlement.interface.parseLog(started[0]).args
    expect([ev.previousOwner, ev.newOwner]).to.deep.equal([EXPECTED.deployer, EXPECTED.vinuSafe])
    return { d, settlement }
  }

  // A Safe transaction executed the way the 2-of-3 signs it: owner 1 approves the hash, owner 2 executes.
  async function safeExec(tx: SafeTxFile, beforeExecute?: () => Promise<void>) {
    const hash = await safeTxHash(rd, tx)
    expect(localSafeTxHash(tx), 'the locally computed hash is the live VinuSafe\'s').to.equal(hash)
    await (await safe.connect(owners[0]).approveHash(hash)).wait()
    expect(await safe.approvedHashes(owners[0].address, hash)).to.equal(1)
    if (beforeExecute) await beforeExecute()
    const sigs = approvedHashSignatures([owners[0].address, owners[1].address])
    const r = await (
      await safe.connect(owners[1]).execTransaction(tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, sigs)
    ).wait()
    const success = r.logs.filter((x: any) => x.address === safe.address && x.topics[0] === safe.interface.getEventTopic('ExecutionSuccess'))
    expect(success.length, 'ExecutionSuccess').to.equal(1)
    expect(safe.interface.parseLog(success[0]).args.txHash).to.equal(hash)
    return r
  }

  async function order(recipient: string, amountIn: BigNumber, keeperFee: BigNumber) {
    return { tokenIn: LIVE.WVC, tokenOut: LIVE.USDT, recipient, amountIn, minAmountOut: 1, minFillIn: 0, keeperFee, deadline: (await time.latest()) + 86400, nativeIn: true }
  }

  // Order 1's owner cancels it and gets `amount` back, to the wei, and the contract is left empty (§9.4 step 2).
  async function expectFullRefund(settlement: Contract, address: string, owner: SignerWithAddress, amount: BigNumber) {
    const before = await ethers.provider.getBalance(owner.address)
    const rc = await (await settlement.connect(owner).cancelOrder(1)).wait()
    expect((await ethers.provider.getBalance(owner.address)).sub(before).add(rc.gasUsed.mul(rc.effectiveGasPrice))).to.equal(amount)
    expect(await settlement.escrowedToken(LIVE.WVC)).to.equal(0)
    expect(await settlement.escrowedNative()).to.equal(0)
    expect(await (await ethers.getContractAt('WETH9', LIVE.WVC)).balanceOf(address)).to.equal(0)
    expect(await settlement.statusOf(1)).to.equal(3) // Cancelled
  }

  function plainSafeTx(base: SafeTxFile, data: string, nonce: BigNumber): SafeTxFile {
    return { ...base, data, nonce: nonce.toString(), safeTxHash: undefined }
  }

  it('runs §9.3 steps 1-5 end to end: deploy, reads, nominate, validated Safe acceptance, role reads, unpause', async () => {
    const { d, settlement } = await stepsOneToThree()

    // Immutables recovered from the runtime code are the step-1 constructor arguments.
    const rt = await runtimeMatches(rd, d.address, await rd.block())
    expect(rt.ok).to.equal(true)
    const words = Object.values(rt.immutables).map((w) => utils.hexDataSlice(w, 12).toLowerCase())
    for (const a of [LIVE.ROUTER, LIVE.WVC, LIVE.FACTORY]) expect(words).to.include(a.toLowerCase())

    // Step 4: generate the Safe file from the committed template, then validate it as #45 would.
    const out = path.join(tmp, 'accept.json')
    const gen = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out })
    expect(gen.problems).to.deep.equal([])
    expect(gen.ok).to.equal(true)
    expect(gen.callOk).to.equal(true) // eth_call of acceptOwnership() from VinuSafe
    const file: SafeTxFile = JSON.parse(fs.readFileSync(out, 'utf8'))
    expect(file).to.include({ to: d.address, value: '0', data: SELECTORS.acceptOwnership, operation: 0, nonce: (await safe.nonce()).toString() })
    const again = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, safeTx: out })
    expect(again.ok).to.equal(true)

    // Pre-accept check (T8) immediately before owner 2 executes, then the acceptance itself.
    let preAccept: any
    const r = await safeExec(file, async () => {
      preAccept = await stateChecks(rd, d.address, d.txHash, 'pre-accept')
      expect(preAccept.problems).to.deep.equal([])
    })
    const transferred = r.logs.filter((x: any) => x.address === d.address && x.topics[0] === settlement.interface.getEventTopic('OwnershipTransferred'))
    expect(transferred.length).to.equal(1)
    const ev = settlement.interface.parseLog(transferred[0]).args
    expect([ev.previousOwner, ev.newOwner]).to.deep.equal([EXPECTED.deployer, EXPECTED.vinuSafe])

    // Post-acceptance reads through the acceptance block.
    const post = await stateChecks(rd, d.address, d.txHash, 'post-accept', r.blockNumber)
    expect(post.problems).to.deep.equal([])
    expect((await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, phase: 'post-accept' })).ok).to.equal(true)
    // The pre-accept run repeated after acceptance (LO_PHASE forgotten) stops, naming the ownership it found.
    const forgot = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, safeTx: out })
    expect(forgot.ok).to.equal(false)
    expect(forgot.problems).to.include.members(['owner() != Deployer EOA', 'pendingOwner() != VinuSafe'])

    // Ownership and role reads: the Safe owns it, the deployer has no power left, renounce stays disabled.
    expect(await settlement.owner()).to.equal(EXPECTED.vinuSafe)
    expect(await settlement.pendingOwner()).to.equal(ethers.constants.AddressZero)
    await expect(settlement.connect(deployer).unpause()).to.be.revertedWithCustomError(settlement, 'OwnableUnauthorizedAccount')
    await expect(settlement.connect(deployer).transferOwnership(deployer.address)).to.be.revertedWithCustomError(settlement, 'OwnableUnauthorizedAccount')
    const safeSigner = await impersonate(EXPECTED.vinuSafe)
    await expect(settlement.connect(safeSigner).renounceOwnership()).to.be.revertedWithCustomError(settlement, 'RenounceDisabled')

    // Step 5: unpause, as a separate Safe transaction with the next nonce.
    const r5 = await safeExec(plainSafeTx(file, SELECTORS.unpause, await safe.nonce()))
    expect(r5.logs.some((x: any) => x.address === d.address && x.topics[0] === settlement.interface.getEventTopic('Unpaused'))).to.equal(true)
    expect(await settlement.paused()).to.equal(false)
  })

  it('passes after the deployer unpaused and re-paused with no order placed: the state is clean, and no log is read', async () => {
    const { d, settlement } = await stepsOneToThree()
    const out = path.join(tmp, 'accept.json')
    expect((await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out })).ok).to.equal(true)

    // The deployer toggles pause. The reads show no order was ever placed (nextOrderId == 1) and the contract paused,
    // and pause and unpause change nothing else, so nothing is at risk (spec §9.3 step 4, issue #77: event logs are not
    // part of the checks). An unpause that is not undone is caught by paused() (the last two tests).
    const nonce = await safe.nonce()
    await (await settlement.connect(deployer).unpause()).wait()
    await (await settlement.connect(deployer).pause()).wait()
    expect(await settlement.paused()).to.equal(true)
    expect(await settlement.nextOrderId()).to.equal(1)

    const check = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, safeTx: out })
    expect(check.problems).to.deep.equal([])
    expect(check.ok).to.equal(true)
    expect(check.state).to.deep.include({ owner: EXPECTED.deployer, pendingOwner: EXPECTED.vinuSafe, paused: true, nextOrderId: 1 })
    // Validation sends nothing: the deployer still owns it and the Safe nonce is unchanged.
    expect(await settlement.owner()).to.equal(EXPECTED.deployer)
    expect(await safe.nonce()).to.equal(nonce)
  })

  it('rejects a reverting acceptance, an altered or unhashed file, a wrong owner, a forged or wrong deploy transaction, a wrong address and a contract that is not the artifact', async () => {
    // Before nomination the validator stops on the acceptance that reverts and the missing nomination, and writes no
    // file.
    const d = await deploy(deployer)
    const early = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out: path.join(tmp, 'early.json') })
    expect(early.ok).to.equal(false)
    expect(early.callOk).to.equal(false)
    expect(early.problems).to.have.length(2)
    expect(early.problems[0]).to.match(/^eth_call of acceptOwnership\(\) from VinuSafe failed /)
    expect(early.problems[1]).to.equal('pendingOwner() != VinuSafe')
    expect(fs.existsSync(path.join(tmp, 'early.json')), 'a failed file is never written').to.equal(false)

    // Without send mode, deploy.ts only checks that deployment: it loads no signer and sends nothing.
    const deployerNonce = await ethers.provider.getTransactionCount(deployer.address)
    expect(await deployScript({ LO_RESUME_DEPLOY_TX: d.txHash }, false)).to.match(new RegExp(`\\ncheck only: ${d.address}, deployed in ${d.txHash} \\(block \\d+\\), passes step 2 on this RPC\\. Nothing was sent, `))
    expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(deployerNonce)

    // In send mode it continues from that deployment, as after a failed read: it deploys nothing and nominates VinuSafe.
    const n = await sendMode({ LO_RESUME_DEPLOY_TX: d.txHash })
    expect([n.address, n.txHash]).to.deep.equal([d.address, d.txHash])
    expect(n.log).to.contain('nothing is deployed')
    expect(await ethers.provider.getTransactionCount(deployer.address), 'one transaction: the nomination').to.equal(deployerNonce + 1)
    // Repeating a new deployment at a nonce already used is refused.
    await sendMode({ LO_DEPLOY_NONCE: String(deployerNonce) }).then(() => expect.fail('deployed twice'), (e) => expect(e.message).to.match(/^refusing to send: LO_DEPLOY_NONCE \d+ is not the Deployer EOA's next nonce/))
    // Continuing once more sends nothing: VinuSafe is already nominated.
    await sendMode({ LO_RESUME_DEPLOY_TX: d.txHash }).then(() => expect.fail('nominated twice'), (e) => expect(e.message).to.match(/already has VinuSafe nominated/))
    expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(deployerNonce + 1)
    const out = path.join(tmp, 'accept.json')
    const gen = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out })
    expect(gen.ok).to.equal(true)
    const altered: [string, Partial<SafeTxFile>, RegExp][] = [
      ['to', { to: LIVE.WVC }, /^to: /],
      ['data', { data: SELECTORS.unpause }, /^data: /],
      ['operation', { operation: 1 }, /^operation 1 != 0 \(CALL\)$/],
      ['safeTxHash', { safeTxHash: utils.hexZeroPad('0x01', 32) }, /^safeTxHash is not the hash of the file's fields$/],
      ['no safeTxHash', { safeTxHash: undefined }, /safeTxHash missing/],
      ['chainId', { chainId: chainId + 1 }, /^chainId /],
      ['nonce', { nonce: '999999' }, /^safeTxHash is not the hash of the file's fields$/],
    ]
    for (const [label, change, re] of altered) {
      const f = path.join(tmp, `${label}.json`)
      fs.writeFileSync(f, JSON.stringify({ ...gen.tx!, ...change }))
      const r = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, safeTx: f })
      expect(r.ok, label).to.equal(false)
      expect(r.problems.some((p) => re.test(p)), `${label}: ${r.problems}`).to.equal(true)
    }

    // The same artifact owned by someone other than the Deployer EOA, nominating VinuSafe.
    const [other] = await ethers.getSigners()
    const o = await deploy(other)
    await (await (await ethers.getContractAt('LimitOrderSettlement', o.address)).connect(other).transferOwnership(EXPECTED.vinuSafe)).wait()
    const wrongOwner = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: o.address, deployTx: o.txHash })
    expect(wrongOwner.ok).to.equal(false)
    expect(wrongOwner.problems).to.include('owner() != Deployer EOA')
    expect(wrongOwner.problems).to.include(`deploy transaction sent by ${other.address}, not the Deployer EOA`)

    // Forged creation code from the Deployer EOA (T8): init code that returns the audited runtime byte for byte, the
    // immutables included, without running the audited constructor. The runtime check passes; the deploy-transaction
    // check does not. (Init: PUSH2 len, DUP1, PUSH2 13, PUSH1 0, CODECOPY, PUSH1 0, RETURN, then the runtime.)
    const runtime = await ethers.provider.getCode(d.address)
    const init = '0x61' + utils.hexDataLength(runtime).toString(16).padStart(4, '0') + '8061000d600039' + '6000f3' + runtime.slice(2)
    const fr = await (await deployer.sendTransaction({ data: init })).wait()
    expect(await ethers.provider.getCode(fr.contractAddress)).to.equal(runtime)
    expect(await codeChecks(rd, fr.contractAddress, await rd.block()), 'the runtime check alone passes').to.deep.equal([])
    const forged = await stateChecks(rd, fr.contractAddress, fr.transactionHash, 'pre-accept')
    expect(forged.problems).to.include('deploy transaction input != audited creation code + expected constructor arguments')
    expect(forged.problems.join('; ')).to.match(/DEPLOY_BLOCK\(\) \d+ != the deploy transaction's block \d+/)
    // Its runtime carries the first deployment's DEPLOY_BLOCK, not its own creation block.
    expect(forged.problems).to.include("the runtime's DEPLOY_BLOCK immutable != the expected deploy block")

    // The right settlement with the wrong transaction (here the nomination).
    const wrongTx = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: n.nominated })
    expect(wrongTx.ok).to.equal(false)
    expect(wrongTx.problems).to.include('deploy transaction is not a contract creation')

    // Another contract's address with this deployment's transaction: nothing links the two.
    const notIt = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: LIVE.ROUTER, deployTx: d.txHash })
    expect(notIt.ok).to.equal(false)
    expect(notIt.problems).to.include.members([`deploy transaction created ${d.address}, not ${LIVE.ROUTER}`, 'runtime code differs from the artifact'])
    // Code that is not the artifact at an address its own creation made, from the Deployer EOA.
    const junk = await (await deployer.sendTransaction({ data: '0x600160005360016000f3' })).wait()
    const junkCheck = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: junk.contractAddress, deployTx: junk.transactionHash })
    expect(junkCheck.ok).to.equal(false)
    expect(junkCheck.problems).to.include('runtime code differs from the artifact')
  })

  it('aborts before acceptance on a stale Safe nonce: the file must be regenerated', async () => {
    const { d } = await stepsOneToThree()
    const out = path.join(tmp, 'accept.json')
    const gen = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out })
    expect(gen.ok).to.equal(true)
    // Another Safe transaction executes first (a no-op self-call with value 0).
    await safeExec({ ...gen.tx!, to: EXPECTED.vinuSafe, data: '0x', safeTxHash: undefined })
    const stale = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, safeTx: out })
    expect(stale.ok).to.equal(false)
    expect(stale.problems).to.have.length(1)
    expect(stale.problems[0]).to.match(/^nonce \d+ != VinuSafe\.nonce\(\) \d+: regenerate the file$/)
    // The superseded file is never overwritten: the operator removes it, then generates again.
    const again = { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out }
    await runSafeAcceptance(rd, again).then(() => expect.fail('overwrote the stale file'), (e) => expect(e.message).to.match(/already exists/))
    fs.rmSync(out)
    expect((await runSafeAcceptance(rd, again)).ok).to.equal(true)
  })

  it('aborts before acceptance on an unpaused contract with an order placed: the deployer pauses it, the owner cancels, abandon', async () => {
    const { d, settlement } = await stepsOneToThree()
    const out = path.join(tmp, 'accept.json')
    const check = { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash }
    expect((await runSafeAcceptance(rd, { ...check, out })).ok).to.equal(true)
    const nonce = await safe.nonce()

    // Before anyone signs, the deployer's key unpauses the contract and a trader places an order.
    const [trader] = await ethers.getSigners()
    const amountIn = utils.parseEther('1')
    const fee = utils.parseEther('0.01')
    await (await settlement.connect(deployer).unpause()).wait()
    await (await settlement.connect(trader).placeOrder(await order(trader.address, amountIn, fee), { value: amountIn.add(fee) })).wait()

    // The run immediately before signing stops on both, so nothing is signed or executed.
    const stop = await runSafeAcceptance(rd, { ...check, safeTx: out })
    expect(stop.ok).to.equal(false)
    expect(stop.problems).to.deep.equal(['paused() != true', 'nextOrderId() == 2, expected 1'])
    expect(await settlement.owner()).to.equal(EXPECTED.deployer)
    expect(await safe.nonce()).to.equal(nonce)

    // Recovery: the Safe does not own it yet, so the Deployer EOA pauses it, and it is verified...
    await expect(settlement.connect(await impersonate(EXPECTED.vinuSafe)).pause()).to.be.revertedWithCustomError(settlement, 'OwnableUnauthorizedAccount')
    await (await settlement.connect(deployer).pause()).wait()
    expect(await settlement.paused()).to.equal(true)
    // ...the order's owner cancels while paused and gets every wei back...
    await expectFullRefund(settlement, d.address, trader, amountIn.add(fee))
    // ...and the paused, empty deployment still fails the check, so it is abandoned.
    const after = await runSafeAcceptance(rd, { ...check, safeTx: out })
    expect(after.ok).to.equal(false)
    expect(after.problems).to.deep.equal(['nextOrderId() == 2, expected 1'])
  })

  it('catches a state change injected between the pre-accept check and acceptance, then recovers: Safe pause, owner cancels, abandon', async () => {
    const { d, settlement } = await stepsOneToThree()
    const out = path.join(tmp, 'accept.json')
    const gen = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out })
    expect(gen.ok).to.equal(true)

    // The compromised deployer acts after the pre-accept check passes, before owner 2's execution is mined: it
    // unpauses and an order is placed (here by a victim trader who saw the contract live).
    const [victim] = await ethers.getSigners()
    const amountIn = utils.parseEther('1')
    const fee = utils.parseEther('0.01')
    const r = await safeExec(gen.tx!, async () => {
      const pre = await stateChecks(rd, d.address, d.txHash, 'pre-accept')
      expect(pre.problems).to.deep.equal([])
      await (await settlement.connect(deployer).unpause()).wait()
      await (
        await settlement.connect(victim).placeOrder(await order(victim.address, amountIn, fee), { value: amountIn.add(fee) })
      ).wait()
    })

    // The acceptance went through, but the post-acceptance state check at the acceptance block catches it.
    expect(await settlement.owner()).to.equal(EXPECTED.vinuSafe)
    const post = await stateChecks(rd, d.address, d.txHash, 'post-accept', r.blockNumber)
    expect(post.problems).to.include('paused() != true')
    expect(post.problems).to.include('nextOrderId() == 2, expected 1')
    const cli = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, phase: 'post-accept' })
    expect(cli.ok).to.equal(false)

    // Recovery: the Safe executes pause() and it is verified...
    const rp = await safeExec(plainSafeTx(gen.tx!, SELECTORS.pause, await safe.nonce()))
    expect(rp.logs.some((x: any) => x.address === d.address && x.topics[0] === settlement.interface.getEventTopic('Paused'))).to.equal(true)
    expect(await settlement.paused()).to.equal(true)
    // ...the injected order's owner cancels while paused and gets every wei back (§9.4 step 2)...
    await expectFullRefund(settlement, d.address, victim, amountIn.add(fee))
    // ...and the deployment is abandoned: paused, empty, owned by the Safe, nothing left to publish.
    expect(await settlement.paused()).to.equal(true)
  })

  it('catches an unpause alone injected before acceptance (no order placed)', async () => {
    const { d, settlement } = await stepsOneToThree()
    const gen = await runSafeAcceptance(rd, { approvedBytecodeHash: approved, chainId, settlement: d.address, deployTx: d.txHash, out: path.join(tmp, 'accept.json') })
    const r = await safeExec(gen.tx!, async () => {
      expect((await stateChecks(rd, d.address, d.txHash, 'pre-accept')).problems).to.deep.equal([])
      await (await settlement.connect(deployer).unpause()).wait()
    })
    const post = await stateChecks(rd, d.address, d.txHash, 'post-accept', r.blockNumber)
    expect(post.problems).to.include('paused() != true')
    expect(post.problems).to.not.include('nextOrderId() == 2, expected 1')
    await safeExec(plainSafeTx(gen.tx!, SELECTORS.pause, await safe.nonce()))
    expect(await settlement.paused()).to.equal(true)
  })
})
