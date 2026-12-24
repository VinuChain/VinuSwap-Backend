// Handover artefacts that need no fork (spec §9.3): the committed standard-JSON verification input reproduces the
// artifact's bytecode under solc 0.8.26, the Safe acceptance template has the fields step 4 requires, and the
// acceptance simulation tells a revert (abandon) from an RPC failure (run again), the deploy-transaction check tells a
// wrong LO_DEPLOY_TX (check it) from a wrong deployment (abandon), the state checks keep what they decided through a
// later RPC failure, and the operator advice follows that order.
// The fork rehearsal of the whole handover is handover.fork.spec.ts.
import fs from 'fs'
import { expect } from 'chai'
import { artifacts, ethers } from 'hardhat'
import { BigNumber, utils } from 'ethers'
import { OUT, standardInput } from '../../scripts/limit-orders/verify-input'
import { TEMPLATE_PATH, SELECTORS, EXPECTED, SAFE_ABI, LOG_CHUNK, creationData, deployTxChecks, simulateAcceptance, stateChecks, validateSafeTx } from '../../scripts/limit-orders/handover-lib'
import { advice, runSafeAcceptance } from '../../scripts/limit-orders/safe-acceptance'
import { ProviderError } from 'hardhat/internal/core/providers/errors'
import { HardhatError } from 'hardhat/internal/core/errors'
import { ERRORS } from 'hardhat/internal/core/errors-list'
import { deployStack } from './shared/fixture'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const solc = require('solc')

describe('LimitOrderSettlement handover artefacts', function () {
  this.timeout(600_000)

  it('the committed standard-JSON input is what scripts/limit-orders/verify-input.ts generates', async () => {
    const committed = JSON.parse(fs.readFileSync(OUT, 'utf8'))
    expect(committed).to.deep.equal(await standardInput())
    expect(committed.compilerVersion).to.equal('v0.8.26+commit.8a97fa7a')
    expect(committed.input.settings.evmVersion).to.equal('shanghai')
    expect(committed.input.settings.optimizer).to.deep.equal({ enabled: true, runs: 200 })
  })

  it('recompiling the committed input with solc 0.8.26 reproduces the artifact byte for byte', async () => {
    expect(solc.version()).to.match(/^0\.8\.26\+commit\.8a97fa7a/)
    const committed = JSON.parse(fs.readFileSync(OUT, 'utf8'))
    const out = JSON.parse(solc.compile(JSON.stringify(committed.input)))
    const errors = (out.errors || []).filter((e: any) => e.severity === 'error')
    expect(errors, JSON.stringify(errors)).to.deep.equal([])
    const c = out.contracts['contracts/limit-orders/LimitOrderSettlement.sol'].LimitOrderSettlement
    const art = await artifacts.readArtifact('LimitOrderSettlement')
    expect('0x' + c.evm.bytecode.object).to.equal(art.bytecode)
    expect('0x' + c.evm.deployedBytecode.object).to.equal(art.deployedBytecode)
    expect(c.abi).to.deep.equal(art.abi)
  })

  it('the Safe acceptance template is a value-0 CALL of acceptOwnership() from VinuSafe with no refund', () => {
    const t = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'))
    expect(t.chainId).to.equal(207)
    expect(t.safe).to.equal(EXPECTED.vinuSafe)
    expect(t.data).to.equal(SELECTORS.acceptOwnership)
    expect(t).to.include({ value: '0', operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0' })
    expect(t.gasToken).to.equal('0x0000000000000000000000000000000000000000')
    expect(t.refundReceiver).to.equal('0x0000000000000000000000000000000000000000')
    expect(t.nonceRule).to.match(/VinuSafe\.nonce\(\)/)
  })

  it('the acceptance simulation reports a revert as a state problem and a transport failure as an RPC problem', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // A real revert on this network: VinuSafe is not the pending owner yet.
    const reverted = await simulateAcceptance(ethers.provider, at)
    expect(reverted.callOk).to.equal(false)
    expect(reverted.stateProblem).to.match(/reverts: /)
    expect(reverted.rpcProblem).to.equal(undefined)
    // A real success once VinuSafe is nominated.
    await (await s.settlement.connect(s.owner).transferOwnership(EXPECTED.vinuSafe)).wait()
    expect(await simulateAcceptance(ethers.provider, at)).to.deep.equal({ callOk: true })
    // A node's revert as Hardhat's HTTP provider raises it: chain 207's answer to a reverting eth_call (read live
    // through the proxy: {"code":-32000,"message":"execution reverted"}), and geth's code-3 form with a reason.
    const reject = (e: unknown) => ({ send: async () => Promise.reject(e) })
    const chain207 = Object.assign(new ProviderError('execution reverted', -32000), { data: undefined })
    expect((await simulateAcceptance(reject(chain207), at)).stateProblem).to.match(/reverts: execution reverted$/)
    const geth = Object.assign(new ProviderError('execution reverted: Ownable2Step: caller is not the new owner', 3), { data: '0x08c379a0' })
    expect((await simulateAcceptance(reject(geth), at)).stateProblem).to.match(/reverts: execution reverted: /)
    // Non-empty return data is a state problem too; a result that is not byte data is a malformed response.
    expect((await simulateAcceptance({ send: async () => '0x01' }, at)).stateProblem).to.match(/returned 0x01, expected 0x/)
    for (const bad of [null, undefined, '0x1', 'reverted', 1]) {
      const r = await simulateAcceptance({ send: async () => bad }, at)
      expect(r.stateProblem, String(bad)).to.equal(undefined)
      expect(r.rpcProblem, String(bad)).to.match(/could not run \(malformed result\)/)
    }
    // Errors that mention a revert without being one: a gateway body inside HH110, and a -32000 that is not the
    // node's revert answer. Hardhat's real rate-limit error (-32005) is an RPC problem as well.
    const notReverts = [
      new HardhatError(ERRORS.NETWORK.INVALID_JSON_RESPONSE, { response: '<html>upstream: execution reverted</html>' }),
      new ProviderError('upstream request failed: execution reverted upstream', -32000),
      new ProviderError('Too Many Requests error received from rpc.example', -32005),
      // A gateway's JSON-RPC error relayed by Hardhat's HTTP provider (so _isProviderError is set) in VM wording.
      new ProviderError('revert: upstream gateway rejected the request', -32603),
    ]
    for (const e of notReverts) {
      const r = await simulateAcceptance(reject(e), at)
      expect(r.stateProblem, e.message).to.equal(undefined)
      expect(r.rpcProblem, e.message).to.match(/could not run/)
    }
    // Transport failures as ethers v5's fetchJson raises them prove nothing about the deployment: run again.
    const web = new utils.Logger('web/5.8.0')
    const requestBody = JSON.stringify({ method: 'eth_call', params: [{ to: at, data: SELECTORS.acceptOwnership }, 'latest'], id: 1, jsonrpc: '2.0' })
    const failures = [
      web.makeError('bad response', utils.Logger.errors.SERVER_ERROR, { status: 429, body: '{"error":"too many requests"}', requestBody, requestMethod: 'POST', url: 'https://rpc.example' }),
      web.makeError('timeout', utils.Logger.errors.TIMEOUT, { requestBody, requestMethod: 'POST', timeout: 120000, url: 'https://rpc.example' }),
    ]
    for (const e of failures) {
      const r = await simulateAcceptance({ send: async () => Promise.reject(e) }, at)
      expect(r.callOk).to.equal(false)
      expect(r.stateProblem, (e as any).code).to.equal(undefined)
      expect(r.rpcProblem).to.match(new RegExp(`could not run \\(${(e as any).code}\\)`))
    }
  })

  it('a deploy transaction that is not this settlement\'s creation is an input problem; a wrong creation is a state problem', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // Its own creation: shown to have created `at`, so the sender and the input (local addresses and owner, not the
    // chain-207 constructor arguments) are state problems, and the block is known.
    const own = await deployTxChecks(ethers.provider, at, s.settlement.deployTransaction.hash)
    expect(own.inputProblems).to.deep.equal([])
    expect(own.block).to.equal((await s.settlement.deployTransaction.wait()).blockNumber)
    expect(own.problems).to.include(`deploy transaction sent by ${s.owner.address}, not the Deployer EOA`)
    expect(own.problems).to.include('deploy transaction input != audited creation code + expected constructor arguments')
    // Another contract's creation, a call, and an unknown hash prove nothing about `at`.
    const other = await deployTxChecks(ethers.provider, at, s.tokenA.deployTransaction.hash)
    expect(other).to.deep.equal({ problems: [], inputProblems: [`deploy transaction created ${s.tokenA.address}, not ${at}`] })
    const call = (await (await s.settlement.connect(s.owner).pause()).wait()).transactionHash
    expect((await deployTxChecks(ethers.provider, at, call)).inputProblems).to.deep.equal(['deploy transaction is not a contract creation'])
    const unknown = utils.hexZeroPad('0x01', 32)
    expect((await deployTxChecks(ethers.provider, at, unknown)).inputProblems).to.deep.equal([`deploy transaction ${unknown} not found`])
    // A missing or malformed hash is refused before any check runs.
    for (const bad of [undefined, '', '0x1234']) {
      await deployTxChecks(ethers.provider, at, bad as any).then(
        () => expect.fail(`accepted ${bad}`),
        (e) => expect(e.message).to.match(/set LO_DEPLOY_TX/)
      )
    }
  })

  it('the operator advice puts a decided state problem before input, RPC and file problems', () => {
    const r = (x: object) => ({ ok: false, problems: ['x'], ...x })
    expect(advice({ ok: true, problems: [] }, false)).to.equal(undefined)
    expect(advice(r({ stateProblems: ['1 Unpaused/OrderPlaced log(s)'], rpcProblems: ['429'] }), false)).to.match(/^PRE-ACCEPT CHECK FAILED/)
    expect(advice(r({ stateProblems: ['paused() != true'], inputProblems: ['not found'] }), true)).to.match(/^POST-ACCEPTANCE CHECK FAILED/)
    expect(advice(r({ inputProblems: ['not found'], rpcProblems: ['429'], fileProblems: ['nonce'] }), false)).to.match(/^AN INPUT DOES NOT MATCH/)
    expect(advice(r({ rpcProblems: ['429'], fileProblems: ['nonce'] }), false)).to.match(/^A CHECK COULD NOT RUN/)
    expect(advice(r({ fileProblems: ['nonce'] }), false)).to.match(/^THE SAFE FILE IS WRONG OR STALE/)
  })

  // A scripted chain-207 view: the audited runtime at AT, created by TX from the Deployer EOA with the audited input in
  // block 100, and read answers each test overrides. A function answer may throw, as an RPC failure would.
  const AT = '0x00000000000000000000000000000000000000A7'
  const TX = utils.hexZeroPad('0x07', 32)
  const timeout = () => Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
  async function chain(over: Record<string, any> = {}) {
    const art = await artifacts.readArtifact('LimitOrderSettlement')
    const lo = new utils.Interface(art.abi)
    const safeI = new utils.Interface(SAFE_ABI)
    const a: Record<string, any> = {
      tx: { hash: TX, from: EXPECTED.deployer, to: null, data: await creationData() },
      receipt: { contractAddress: AT, status: 1, blockNumber: 100 },
      code: art.deployedBytecode,
      blockNumber: 150,
      ROUTER: EXPECTED.router, WVC: EXPECTED.wvc, FACTORY: EXPECTED.factory, DEPLOY_BLOCK: 100,
      owner: EXPECTED.deployer, pendingOwner: EXPECTED.vinuSafe, paused: true, nextOrderId: 1,
      logs: () => [], nonce: 5, safeTxHash: utils.hexZeroPad('0x5afe', 32), acceptance: '0x',
      ...over,
    }
    const v = (k: string, ...args: any[]) => (typeof a[k] === 'function' ? a[k](...args) : a[k])
    const counts: Record<string, number> = {}
    const provider: any = {
      _isProvider: true,
      counts,
      getTransaction: async () => v('tx'),
      getTransactionReceipt: async () => v('receipt'),
      getCode: async () => ((counts.getCode = (counts.getCode ?? 0) + 1), v('code')),
      getBlockNumber: async () => v('blockNumber'),
      getLogs: async (f: any) => v('logs', f),
      send: async (_m: string, params: unknown[]) => ((counts.simulations = (counts.simulations ?? 0) + 1), (provider.lastSend = params), v('acceptance')),
      call: async (t: any) => {
        if (utils.getAddress(t.to) === EXPECTED.vinuSafe) {
          const f = safeI.getFunction(t.data.slice(0, 10))
          return safeI.encodeFunctionResult(f, [v(f.name === 'nonce' ? 'nonce' : 'safeTxHash')])
        }
        const f = lo.getFunction(t.data.slice(0, 10))
        return lo.encodeFunctionResult(f, [v(f.name)])
      },
    }
    return provider
  }

  it('the state checks keep every decided problem through a later RPC failure, and the CLI advice acts on it', async () => {
    // The scripted chain passes as it stands, so each case below changes only what it tests.
    expect((await stateChecks(await chain(), AT, TX, 'pre-accept')).problems).to.deep.equal([])
    // A creation-input mismatch, then a log scan that times out (post-accept, through the CLI): abandon and pause.
    const accepted = { owner: EXPECTED.vinuSafe, pendingOwner: ethers.constants.AddressZero }
    const forgedThenTimeout = await chain({ ...accepted, tx: { hash: TX, from: EXPECTED.deployer, to: null, data: '0x00' }, logs: () => { throw timeout() } })
    const cli = await runSafeAcceptance(forgedThenTimeout, { settlement: AT, deployTx: TX, phase: 'post-accept' })
    expect(cli.stateProblems).to.deep.equal(['deploy transaction input != audited creation code + expected constructor arguments'])
    expect(cli.rpcProblems!.join('; ')).to.match(/a read failed.*\(TIMEOUT\)/)
    expect(advice(cli, true)).to.match(/^POST-ACCEPTANCE CHECK FAILED/)
    // An unpaused contract and a log in the first chunk, then the next chunk fails: both are kept (paused() is read
    // before the scan).
    const log = { address: AT, topics: [], data: '0x' }
    const chunks = await chain({ ...accepted, blockNumber: 100 + 2 * LOG_CHUNK, paused: false, logs: (f: any) => { if (f.fromBlock === 100) return [log]; throw timeout() } })
    const c = await stateChecks(chunks, AT, TX, 'post-accept')
    expect(c.stateProblems).to.deep.equal(['paused() != true', '1 Unpaused/OrderPlaced log(s) since the deploy block'])
    expect(c.rpcProblems).to.have.length(1)
    // A getter that fails after a decided problem keeps it: DEPLOY_BLOCK then owner(), ROUTER() then WVC(), and an
    // owner that is neither role then pendingOwner() (post-accept, through the CLI: pause and abandon).
    const lateGetter = await stateChecks(await chain({ DEPLOY_BLOCK: 99, owner: () => { throw timeout() } }), AT, TX, 'pre-accept')
    expect(lateGetter.stateProblems).to.deep.equal(["DEPLOY_BLOCK() 99 != the deploy transaction's block 100"])
    expect(lateGetter.rpcProblems).to.have.length(1)
    const wiring = await stateChecks(await chain({ ROUTER: EXPECTED.wvc, WVC: () => { throw timeout() } }), AT, TX, 'pre-accept')
    expect(wiring).to.deep.include({ stateProblems: ['ROUTER()'] })
    expect(wiring.rpcProblems).to.have.length(1)
    const stranger = await runSafeAcceptance(await chain({ owner: EXPECTED.router, pendingOwner: () => { throw timeout() } }), { settlement: AT, deployTx: TX, phase: 'post-accept' })
    expect(stranger.stateProblems).to.deep.equal(['owner() != VinuSafe'])
    expect(advice(stranger, true)).to.match(/^POST-ACCEPTANCE CHECK FAILED/)
  })

  it('the state checks link the address to its creation before judging its code, and name the phase', async () => {
    const art = await artifacts.readArtifact('LimitOrderSettlement')
    // A wrong LO_SETTLEMENT: the creation made another address, so the code there proves nothing and is not read.
    const other = await chain({ receipt: { contractAddress: EXPECTED.router, status: 1, blockNumber: 100 } })
    const wrong = await stateChecks(other, AT, TX, 'pre-accept')
    expect(wrong).to.deep.include({ stateProblems: [], rpcProblems: [], inputProblems: [`deploy transaction created ${EXPECTED.router}, not ${AT}`] })
    expect(other.counts.getCode ?? 0).to.equal(0)
    // Nor is the acceptance simulated there: a revert from another contract proves nothing about the deployment.
    const file = { ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), to: AT, nonce: '5', safeTxHash: utils.hexZeroPad('0x5afe', 32) }
    const revertsThere = await chain({ receipt: { contractAddress: EXPECTED.router, status: 1, blockNumber: 100 }, acceptance: () => { throw new ProviderError('execution reverted', -32000) } })
    const v = await validateSafeTx(revertsThere, file, AT, { deployTx: TX })
    expect(v).to.deep.include({ stateProblems: [], callOk: false })
    expect(advice(v, false)).to.match(/^AN INPUT DOES NOT MATCH/)
    // The code is read once: a second, lagging answer cannot turn into "runtime code differs".
    let codeReads = 0
    const lagging = await chain({ code: () => (codeReads++ === 0 ? art.deployedBytecode : '0x') })
    expect((await stateChecks(lagging, AT, TX, 'pre-accept')).problems).to.deep.equal([])
    expect(lagging.counts.getCode).to.equal(1)
    // No code yet after a good creation: the node is behind. After a reverted creation: a state problem.
    const behind = await stateChecks(await chain({ code: '0x' }), AT, TX, 'pre-accept')
    expect(behind.stateProblems).to.deep.equal([])
    expect(behind.rpcProblems.join('; ')).to.match(/node is behind/)
    const reverted = await stateChecks(await chain({ code: '0x', receipt: { contractAddress: AT, status: 0, blockNumber: 100 } }), AT, TX, 'pre-accept')
    expect(reverted).to.deep.include({ stateProblems: ['deploy transaction reverted'], rpcProblems: [] })
    // Other code at an address the creation is shown to have made: a state problem.
    const notIt = await stateChecks(await chain({ code: '0x6000' }), AT, TX, 'pre-accept')
    expect(notIt.stateProblems).to.deep.equal(['runtime code differs from the artifact'])
    // Ownership showing the other phase is a wrong LO_PHASE (or a node that is behind), not a state problem.
    const done = await stateChecks(await chain({ owner: EXPECTED.vinuSafe, pendingOwner: ethers.constants.AddressZero }), AT, TX, 'pre-accept')
    expect(done.stateProblems).to.deep.equal([])
    expect(done.inputProblems.join('; ')).to.match(/LO_PHASE=post-accept/)
    const notYet = await stateChecks(await chain(), AT, TX, 'post-accept')
    expect(notYet.stateProblems).to.deep.equal([])
    expect(notYet.inputProblems.join('; ')).to.match(/has not executed/)
    expect(advice({ ok: false, problems: ['x'], inputProblems: notYet.inputProblems }, true)).to.match(/LO_PHASE/)
    const notNominated = await stateChecks(await chain({ pendingOwner: ethers.constants.AddressZero }), AT, TX, 'pre-accept')
    expect(notNominated.stateProblems).to.deep.equal([])
    expect(notNominated.inputProblems.join('; ')).to.match(/step 3 \(nominate VinuSafe\) has not executed/)
    // Through the whole validator: after a clean acceptance, or before the nomination, the acceptance reverts, so it
    // is not simulated and the advice is to check the inputs, never to abandon.
    const reverting = () => { throw new ProviderError('execution reverted', -32000) }
    for (const over of [{ owner: EXPECTED.vinuSafe, pendingOwner: ethers.constants.AddressZero }, { pendingOwner: ethers.constants.AddressZero }]) {
      const p = await chain({ ...over, acceptance: reverting })
      const r = await validateSafeTx(p, file, AT, { deployTx: TX })
      expect(r).to.deep.include({ stateProblems: [], callOk: false })
      expect(p.counts.simulations ?? 0).to.equal(0)
      expect(advice(r, false)).to.match(/^AN INPUT DOES NOT MATCH/)
    }
    // When it does run, it runs at the block the state was read at.
    const clean = await chain()
    expect((await validateSafeTx(clean, file, AT, { deployTx: TX })).ok).to.equal(true)
    expect(clean.lastSend[1]).to.equal(utils.hexValue(150))
  })

  it('validation fails with a regenerate-file problem when the Safe nonce moves while the checks run', async () => {
    const safeTxHash = utils.hexZeroPad('0x5afe', 32)
    const file = { ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), to: AT, nonce: '5', safeTxHash }
    expect((await validateSafeTx(await chain(), file, AT, { deployTx: TX })).ok).to.equal(true)
    let reads = 0
    const moving = await chain({ nonce: () => BigNumber.from(reads++ === 0 ? 5 : 6) })
    const r = await validateSafeTx(moving, file, AT, { deployTx: TX })
    expect(r.ok).to.equal(false)
    expect(r.fileProblems).to.deep.equal(['VinuSafe.nonce() moved from 5 to 6 during validation: regenerate the file'])
    expect(advice(r, false)).to.match(/^THE SAFE FILE IS WRONG OR STALE/)
    // A field ethers cannot encode is a file problem found before any request, not an RPC failure.
    for (const bad of [{ nonce: undefined }, { nonce: 'invalid' }, { data: '0x7' }]) {
      const v = await validateSafeTx(await chain(), { ...file, ...bad }, AT, { deployTx: TX })
      expect(v.rpcProblems, JSON.stringify(bad)).to.deep.equal([])
      expect(v.fileProblems.join('; ')).to.match(/is not (a decimal integer string|hex byte data)/)
      expect(advice(v, false)).to.match(/^THE SAFE FILE IS WRONG OR STALE/)
    }
  })
})
