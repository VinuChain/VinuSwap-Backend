// Handover artefacts that need no fork (spec §9.3): the committed standard-JSON verification input reproduces the
// artifact's bytecode under solc 0.8.26, the Safe acceptance template has the fields step 4 requires, and the
// acceptance simulation tells a revert (abandon) from an RPC failure (run again), the deploy-transaction check tells a
// wrong LO_DEPLOY_TX (check it) from a wrong deployment (abandon), and the operator advice follows that order.
// The fork rehearsal of the whole handover is handover.fork.spec.ts.
import fs from 'fs'
import { expect } from 'chai'
import { artifacts, ethers } from 'hardhat'
import { utils } from 'ethers'
import { OUT, standardInput } from '../../scripts/limit-orders/verify-input'
import { TEMPLATE_PATH, SELECTORS, EXPECTED, deployTxChecks, simulateAcceptance } from '../../scripts/limit-orders/handover-lib'
import { advice } from '../../scripts/limit-orders/safe-acceptance'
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
    expect(advice(r({ inputProblems: ['not found'], rpcProblems: ['429'], fileProblems: ['nonce'] }), false)).to.match(/^LO_DEPLOY_TX DOES NOT NAME/)
    expect(advice(r({ rpcProblems: ['429'], fileProblems: ['nonce'] }), false)).to.match(/^A CHECK COULD NOT RUN/)
    expect(advice(r({ fileProblems: ['nonce'] }), false)).to.match(/^THE SAFE FILE IS WRONG OR STALE/)
  })
})
