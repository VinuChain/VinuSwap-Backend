// The keeper's fee floor for expensive tokens (spec §8.1): FILL_GAS(h) is a baseline for ordinary fills, and a fill
// that costs more is priced by the floor's `charged` term, from its own estimate. These cases use a token whose
// balanceOf burns gas, so a one-hop fill reaches the capped limit L = MAX_FILL_GAS = 1,000,000.
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { BigNumber, utils } from 'ethers'
import { createPool, defaultParams, deployStack, encodePath, place } from './shared/fixture'
import { Tx, charged, executedGas, keeperLimit, lowestPassingGas } from './shared/gas'
import report from '../../docs/limit-orders/gas-report.json'

const MAX_FILL_GAS = 1_000_000
const FILL_GAS_1 = report.derived.FILL_GAS['1']
const PAYOUT_SLACK = report.derived.PAYOUT_SLACK
const GAS_PRICE = utils.parseUnits('41', 'gwei')

// §8.1: x = est - PAYOUT_SLACK, charged from x and the limit L the keeper sends, floor = max(charged, BASE_GAS(h)) x
// gasPrice x 1.2. tokenIn is not WVC here, so BASE_GAS(1) = FILL_GAS(1).
function floorFee(est: number): { L: number; chargedGas: number; fee: BigNumber } {
  const L = keeperLimit(est)
  const chargedGas = charged(est - PAYOUT_SLACK, L)
  const gas = Math.max(chargedGas, FILL_GAS_1)
  return { L, chargedGas, fee: GAS_PRICE.mul(gas).mul(12).add(9).div(10) }
}

async function expensiveStack(burn: number) {
  const s = await deployStack()
  const exp = await (await ethers.getContractFactory('LOExpensiveBalanceToken')).deploy(burn)
  await createPool(s, s.tokenA, exp)
  const path = encodePath([s.tokenA.address, exp.address])
  const order = async (keeperFee: BigNumber) => {
    const id = await place(s, await defaultParams(s, { tokenOut: exp.address, minAmountOut: 1, keeperFee }))
    const tx: Tx = { from: s.keeper.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('fill', [id, utils.parseEther('1'), path]) }
    return { id, tx }
  }
  return { s, exp, order }
}

describe('LimitOrderSettlement keeper fee floor for expensive tokens (§8.1)', function () {
  this.timeout(300_000)

  it('charged() and keeperLimit() match hand-computed §8.1 vectors, and every committed gas-report row satisfies them', () => {
    // charged = x + floor((L - x) / 10), worked by hand.
    expect(charged(762_551, 1_000_000)).to.equal(786_295) // 762,551 + floor(237,449 / 10) = 762,551 + 23,744
    expect(charged(100, 100)).to.equal(100)
    expect(charged(99, 100)).to.equal(99) // floor(1 / 10) = 0
    expect(charged(90, 100)).to.equal(91)
    expect(charged(0, 10)).to.equal(1)
    // L = min(ceil(1.25 est), 1,000,000).
    expect(keeperLimit(4)).to.equal(5)
    expect(keeperLimit(5)).to.equal(7) // ceil(6.25)
    expect(keeperLimit(799_999)).to.equal(999_999) // ceil(999,998.75)
    expect(keeperLimit(800_000)).to.equal(1_000_000)
    expect(keeperLimit(800_001)).to.equal(1_000_000) // capped
    // The committed rows, checked in integer arithmetic independent of the helpers.
    for (const f of report.fills) {
      const x = BigInt(f.x)
      const L = BigInt(f.L)
      expect(BigInt(f.charged), `${f.name}: charged`).to.equal(x + (L - x) / 10n)
      const est = BigInt(f.est)
      const ceil125 = (est * 125n + 99n) / 100n
      expect(BigInt(f.L), `${f.name}: L`).to.equal(ceil125 < 1_000_000n ? ceil125 : 1_000_000n)
      expect(BigInt(f.slack), `${f.name}: slack`).to.equal(est - x)
    }
  })

  it('prices a capped fill by its charged gas, so a fee at the floor covers the keeper and the FILL_GAS baseline would not', async () => {
    const { s, order } = await expensiveStack(125_000)
    // The keeper evaluates an order from its own estimate. A probe order sets the fee the trader would need.
    const probe = await order(utils.parseEther('1'))
    const need = floorFee(await lowestPassingGas(probe.tx))
    expect(need.L, 'sent at the capped limit').to.equal(MAX_FILL_GAS)
    expect(need.chargedGas, 'the charged term, not FILL_GAS(1), sets the floor').to.be.gt(FILL_GAS_1)

    // An order paying only the FILL_GAS(1) baseline is below the floor: the keeper skips it.
    const baselineFee = GAS_PRICE.mul(FILL_GAS_1).mul(12).div(10)
    expect(baselineFee).to.be.lt(need.fee)

    // An order paying the floor passes the keeper's check on its own estimate and is filled at L.
    const { id, tx } = await order(need.fee)
    const f = floorFee(await lowestPassingGas(tx))
    expect(need.fee, 'fee clears the floor recomputed for this order').to.be.gte(f.fee)
    const before = await ethers.provider.getBalance(s.keeper.address)
    const sent = await s.keeper.sendTransaction({ to: tx.to, data: tx.data, gasLimit: f.L, gasPrice: GAS_PRICE })
    const r = await sent.wait()
    expect(await s.settlement.statusOf(id)).to.equal(2) // Filled

    // The keeper is never paid below cost: the fee covers chain 207's charged gas (x from the trace, the 10% penalty
    // on the unused limit, no refunds), and the keeper's VC balance on this network did not fall.
    const x = await executedGas(r.transactionHash)
    const cost = GAS_PRICE.mul(charged(x, f.L))
    expect(need.fee).to.be.gte(cost)
    expect(baselineFee, 'the baseline alone would have paid below cost').to.be.lt(cost)
    expect((await ethers.provider.getBalance(s.keeper.address)).sub(before)).to.equal(need.fee.sub(r.gasUsed.mul(GAS_PRICE)))
  })

  it('reverts a fill whose real use outgrows the capped L, settling nothing, once its estimate is above MAX_FILL_GAS', async () => {
    const { s, exp, order } = await expensiveStack(125_000)
    const fee = utils.parseEther('1')
    const { id, tx } = await order(fee)
    const L = keeperLimit(await lowestPassingGas(tx))
    expect(L).to.equal(MAX_FILL_GAS)

    // The token gets dearer between the keeper's estimate and its transaction: the fill now needs more than L.
    await exp.setBurn(200_000)
    const est = await lowestPassingGas(tx, 3_000_000)
    expect(est, 'est > MAX_FILL_GAS: §8.1 has the keeper drop it (keeper selection is #29); sent anyway at L').to.be.gt(MAX_FILL_GAS)

    const orderBefore = await s.settlement.getOrder(id)
    const escrowed = await s.settlement.escrowedToken(s.tokenA.address)
    const escrowedVC = await s.settlement.escrowedNative()
    const out = await exp.balanceOf(s.trader.address)
    const keeperVC = await ethers.provider.getBalance(s.keeper.address)
    // Hardhat mines the reverted transaction and reports its hash in the error.
    const hash: string = await network.provider
      .send('eth_sendTransaction', [{ ...tx, gas: utils.hexValue(L), gasPrice: utils.hexValue(GAS_PRICE) }])
      .catch((e: any) => e?.data?.txHash ?? e?.transactionHash)
    const r = await ethers.provider.getTransactionReceipt(hash)
    expect(r.status, 'out of gas: the whole fill reverts').to.equal(0)

    // Nothing settled: the order, the escrow and the recipient are untouched, and the keeper received no fee (it only
    // paid for the reverted transaction).
    expect(await s.settlement.statusOf(id)).to.equal(1) // Open
    expect(await s.settlement.getOrder(id)).to.deep.equal(orderBefore)
    expect(await s.settlement.remainingIn(id)).to.equal(utils.parseEther('1'))
    expect(await s.settlement.escrowedToken(s.tokenA.address)).to.equal(escrowed)
    expect(await s.settlement.escrowedNative()).to.equal(escrowedVC)
    expect(await exp.balanceOf(s.trader.address)).to.equal(out)
    expect(keeperVC.sub(await ethers.provider.getBalance(s.keeper.address))).to.equal(r.gasUsed.mul(GAS_PRICE))
  })
})
