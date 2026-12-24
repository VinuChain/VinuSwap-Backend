// Handover artefacts that need no fork (spec §9.3): the committed standard-JSON verification input reproduces the
// artifact's bytecode under solc 0.8.26, and the Safe acceptance template has the fields step 4 requires.
// The fork rehearsal of the whole handover is handover.fork.spec.ts.
import fs from 'fs'
import { expect } from 'chai'
import { artifacts } from 'hardhat'
import { OUT, standardInput } from '../../scripts/limit-orders/verify-input'
import { TEMPLATE_PATH, SELECTORS, EXPECTED } from '../../scripts/limit-orders/handover-lib'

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
})
