// Handover artefacts that need no fork (spec §9.3): the committed standard-JSON verification input reproduces the
// artifact's bytecode under solc 0.8.26, the Safe acceptance template has the fields step 4 requires, and the
// acceptance simulation tells a revert (abandon) from an RPC failure (run again).
// The fork rehearsal of the whole handover is handover.fork.spec.ts.
import fs from 'fs'
import { expect } from 'chai'
import { artifacts, ethers } from 'hardhat'
import { utils } from 'ethers'
import { OUT, standardInput } from '../../scripts/limit-orders/verify-input'
import { TEMPLATE_PATH, SELECTORS, EXPECTED, simulateAcceptance } from '../../scripts/limit-orders/handover-lib'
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
    // A node's JSON-RPC revert (geth style) and non-empty return data are state problems too.
    const geth = Object.assign(new Error('execution reverted'), { code: 3, data: '0x118cdaa7' })
    expect((await simulateAcceptance({ send: async () => Promise.reject(geth) }, at)).stateProblem).to.match(/reverts: execution reverted/)
    expect((await simulateAcceptance({ send: async () => '0x01' }, at)).stateProblem).to.match(/returned 0x01, expected 0x/)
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
})
