// VC payouts (spec §5.9) and their threat T10, for both fill and cancelOrder.
// Unless a case says otherwise it runs at the LOWEST gas limit that passes the InsufficientPayoutGas check
// (an exact eth_call binary search against the pending block, then confirmed by mined transactions: that limit
// succeeds and one gas less reverts InsufficientPayoutGas), and checks
// the settlement still has at least 10,000 gas left when it returns (§5.9). Measurements are written to the file
// named by LO_PAYOUT_REPORT, if set, by a root-level after hook, but only when every test of both suites here (the
// payouts and the gas-search probes they rely on) passed and every case in scripts/limit-orders/report-cases.json is
// present (shared/report-guard.ts). The committed
// docs/limit-orders/gas-report-payout.json is published with `node scripts/limit-orders/write-report.js payout`.
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers'
import { BigNumber, Contract, utils } from 'ethers'
import { E18, Stack, createPool, defaultParams, deployStack, encodePath, increaseTime, place } from './shared/fixture'
import { PassTracker, reportCheck, writeReport } from './shared/report-guard'
import { Tx, frameSpare, lowestBy, lowestPassingGas, minedRevertData, probe, sendExact, structLogs } from './shared/gas'
import { ProviderError } from 'hardhat/internal/core/providers/errors'
import { HardhatError } from 'hardhat/internal/core/errors'
import { ERRORS } from 'hardhat/internal/core/errors-list'

const MIN_SPARE = 10_000
const Mode = { Accept: 0, Reject: 1, Burn: 2, ReturnBomb: 3, RevertBomb: 4 }
const results: Record<string, any> = {}
const tracker = new PassTracker()

// Root-level, so it runs after both suites (and only when the run selected some test of this file).
after(() => {
  const out = process.env.LO_PAYOUT_REPORT
  if (out) writeReport(out, results, [...tracker.notPassed(), ...reportCheck.payoutProblems(results)])
})

async function lowestGasCase(label: string, tx: Tx, settlementDepth: number) {
  const est = await lowestPassingGas(tx)
  // One gas below must fail the payout gas check, which is the only gas cliff on the path.
  const snap = await network.provider.send('evm_snapshot', [])
  const below = await sendExact(tx, est - 1)
  expect(below.status, `${label}: est-1 must revert`).to.equal(0)
  // The reason the MINED transaction reverted, from its trace (not a later simulation in another block context).
  expect((await minedRevertData(below.hash)).slice(0, 10), `${label}: est-1 reverts InsufficientPayoutGas`).to.equal(
    await selector('InsufficientPayoutGas')
  )
  await network.provider.send('evm_revert', [snap])
  const ok = await sendExact(tx, est)
  expect(ok.status, `${label}: succeeds at the lowest passing gas`).to.equal(1)
  const spare = await frameSpare(ok.hash, settlementDepth)
  expect(spare, `${label}: settlement spare gas`).to.be.gte(MIN_SPARE)
  results[label] = { gasLimit: est, settlementSpare: spare }
  return { hash: ok.hash, est, spare }
}

async function selector(name: string) {
  const f = await ethers.getContractFactory('LimitOrderSettlement')
  return f.interface.getSighash(f.interface.getError(name))
}

async function payoutStack() {
  const s = await deployStack()
  await createPool(s, s.tokenA, s.tokenB)
  const Actor = await ethers.getContractFactory('LOActor')
  const actor = await Actor.deploy()
  const burner = await (await ethers.getContractFactory('LOBurner')).deploy()
  return { ...s, actor, burner }
}
type PS = Stack & { actor: Contract; burner: Contract }

const FEE = utils.parseEther('0.03')

// The VC payout of `hash` fell back to WVC: exactly one NativePayoutWrapped(to, amount) from the settlement, and the
// payee's WVC balance rose by exactly `amount` in that transaction's block.
async function expectWrapped(s: Stack, hash: string, to: string, amount: BigNumber) {
  const r = await ethers.provider.getTransactionReceipt(hash)
  const topic = s.settlement.interface.getEventTopic('NativePayoutWrapped')
  const logs = r.logs.filter((l) => l.address === s.settlement.address && l.topics[0] === topic)
  expect(logs.length, 'one NativePayoutWrapped').to.equal(1)
  const ev = s.settlement.interface.parseLog(logs[0])
  expect(ev.args.to, 'wrapped payee').to.equal(to)
  expect(ev.args.amount, 'wrapped amount').to.equal(amount)
  const before = await s.wvc.balanceOf(to, { blockTag: r.blockNumber - 1 })
  const after = await s.wvc.balanceOf(to, { blockTag: r.blockNumber })
  expect(after.sub(before), 'payee WVC delta in that transaction').to.equal(amount)
}

async function wrappedEvent(s: Stack, hash: string): Promise<boolean> {
  const r = await ethers.provider.getTransactionReceipt(hash)
  return r.logs.some((l) => l.address === s.settlement.address && l.topics[0] === s.settlement.interface.getEventTopic('NativePayoutWrapped'))
}

// --- fill helpers: an order of tokenA, filled by `filler` (an LOActor forwarding, or an EOA).
async function placeAB(s: PS) {
  await place(s, await defaultParams(s, { minAmountOut: 1, keeperFee: FEE }))
  return s.settlement.interface.encodeFunctionData('fill', [(await s.settlement.nextOrderId()).sub(1), E18, encodePath([s.tokenA.address, s.tokenB.address])])
}
function viaActor(s: PS, from: string, data: string): Tx {
  return { from, to: s.actor.address, data: s.actor.interface.encodeFunctionData('exec', [s.settlement.address, data]) }
}

// --- cancel helpers: an order owned by `owner` (actor or EOA), cancelled after its deadline by a stranger.
async function placeOwnedByActor(s: PS, native: boolean, tokenIn?: Contract) {
  const token = tokenIn ?? s.tokenA
  const p = await defaultParams(s, native ? { tokenIn: s.wvc.address, nativeIn: true, keeperFee: FEE } : { tokenIn: token.address, keeperFee: FEE })
  const value = native ? E18.add(FEE) : FEE
  if (!native) {
    await token.mint(s.actor.address, p.amountIn)
    await s.actor.approve(token.address, s.settlement.address, p.amountIn)
  }
  await s.actor.connect(s.trader).exec(s.settlement.address, s.settlement.interface.encodeFunctionData('placeOrder', [p]), { value })
  const id = (await s.settlement.nextOrderId()).sub(1)
  return { id, p }
}

describe('VC payouts (§5.9, T10)', function () {
  this.timeout(300000)
  tracker.watch(this)

  for (const native of [false, true]) {
    const kind = native ? 'nativeIn' : 'ERC-20'

    describe(`cancelOrder of a ${kind} order`, () => {
      it('a payee that rejects VC gets WVC (lowest passing gas)', async () => {
        const s = await loadFixture(payoutStack)
        await s.actor.setMode(Mode.Reject)
        const { id, p } = await placeOwnedByActor(s, native)
        await increaseTime(2 * 86400)
        const tx = { from: s.stranger.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('cancelOrder', [id]) }
        const { hash } = await lowestGasCase(`cancel/${kind}/reject`, tx, 1)
        const amount = native ? E18.add(FEE) : FEE
        expect(await s.wvc.balanceOf(s.actor.address)).to.equal(native ? amount : FEE)
        await expectWrapped(s, hash, s.actor.address, native ? E18.add(FEE) : FEE)
        if (!native) expect(await s.tokenA.balanceOf(s.actor.address)).to.equal(p.amountIn)
      })

      it('a cold gas-burning payee with zero WVC balances gets WVC, with at least 10,000 gas to spare', async () => {
        const s = await loadFixture(payoutStack)
        await s.actor.setMode(Mode.Burn)
        const { id } = await placeOwnedByActor(s, native)
        await increaseTime(2 * 86400)
        expect(await s.wvc.balanceOf(s.actor.address)).to.equal(0)
        expect(await s.wvc.balanceOf(s.settlement.address)).to.equal(native ? E18 : 0)
        const tx = { from: s.stranger.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('cancelOrder', [id]) }
        const { hash } = await lowestGasCase(`cancel/${kind}/cold-burner`, tx, 1)
        await expectWrapped(s, hash, s.actor.address, native ? E18.add(FEE) : FEE)
        expect(await s.wvc.balanceOf(s.actor.address)).to.equal(native ? E18.add(FEE) : FEE)
      })

      it('an EOA with gas-burning EIP-7702 delegated code gets WVC', async () => {
        const s = await loadFixture(payoutStack)
        const eoa = s.others[5]
        const p = await defaultParams(s, native ? { tokenIn: s.wvc.address, nativeIn: true, keeperFee: FEE } : { keeperFee: FEE })
        const id = await place(s, p, eoa)
        await network.provider.send('hardhat_setCode', [eoa.address, '0xef0100' + s.burner.address.slice(2).toLowerCase()])
        await increaseTime(2 * 86400)
        const tx = { from: s.stranger.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('cancelOrder', [id]) }
        const { hash } = await lowestGasCase(`cancel/${kind}/7702-burner`, tx, 1)
        await expectWrapped(s, hash, eoa.address, native ? E18.add(FEE) : FEE)
        expect(await s.wvc.balanceOf(eoa.address)).to.equal(native ? E18.add(FEE) : FEE)
        await network.provider.send('hardhat_setCode', [eoa.address, '0x'])
      })

      it('an EOA payee always receives VC, at the lowest passing gas', async () => {
        const s = await loadFixture(payoutStack)
        const p = await defaultParams(s, native ? { tokenIn: s.wvc.address, nativeIn: true, keeperFee: FEE } : { keeperFee: FEE })
        const id = await place(s, p)
        await increaseTime(2 * 86400)
        const before = await ethers.provider.getBalance(s.trader.address)
        const tx = { from: s.stranger.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('cancelOrder', [id]) }
        const { hash } = await lowestGasCase(`cancel/${kind}/eoa`, tx, 1)
        expect(await wrappedEvent(s, hash)).to.equal(false)
        expect((await ethers.provider.getBalance(s.trader.address)).sub(before)).to.equal(native ? E18.add(FEE) : FEE)
      })

      it('a payee that reverts with 65,536 bytes gets WVC: with enough gas (payload produced) and at the lowest passing gas', async () => {
        const s = await loadFixture(payoutStack)
        await s.actor.setMode(Mode.RevertBomb)
        const a = await placeOwnedByActor(s, native)
        const b = await placeOwnedByActor(s, native)
        await increaseTime(2 * 86400)
        const rich = await s.settlement.connect(s.stranger).cancelOrder(a.id, { gasLimit: 3_000_000 })
        await expectWrapped(s, rich.hash, s.actor.address, native ? E18.add(FEE) : FEE)
        expect(await bombProduced(rich.hash, 'REVERT', 2)).to.equal(true)
        const tx = { from: s.stranger.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('cancelOrder', [b.id]) }
        const { hash } = await lowestGasCase(`cancel/${kind}/revert-bomb`, tx, 1)
        await expectWrapped(s, hash, s.actor.address, native ? E18.add(FEE) : FEE)
      })

      it('a payee that returns 65,536 bytes gets VC with enough gas (no return data copied), and WVC at the lowest passing gas', async () => {
        const s = await loadFixture(payoutStack)
        await s.actor.setMode(Mode.ReturnBomb)
        const a = await placeOwnedByActor(s, native)
        const b = await placeOwnedByActor(s, native)
        await increaseTime(2 * 86400)
        const vcBefore = await ethers.provider.getBalance(s.actor.address)
        const rich = await s.settlement.connect(s.stranger).cancelOrder(a.id, { gasLimit: 3_000_000 })
        expect(await wrappedEvent(s, rich.hash)).to.equal(false)
        expect((await ethers.provider.getBalance(s.actor.address)).sub(vcBefore)).to.equal(native ? E18.add(FEE) : FEE)
        expect(await bombProduced(rich.hash, 'RETURN', 2)).to.equal(true)
        expect(await copiesReturnDataAfterPayout(rich.hash, 1)).to.equal(false)
        const tx = { from: s.stranger.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('cancelOrder', [b.id]) }
        const { hash } = await lowestGasCase(`cancel/${kind}/return-bomb`, tx, 1)
        await expectWrapped(s, hash, s.actor.address, native ? E18.add(FEE) : FEE)
      })
    })
  }

  it('cancel of an ERC-20 order whose token has an expensive balanceOf, owned by a gas-burning contract, succeeds at the lowest passing gas', async () => {
    const s = await loadFixture(payoutStack)
    const exp = await (await ethers.getContractFactory('LOExpensiveBalanceToken')).deploy(200_000)
    await s.actor.setMode(Mode.Burn)
    const { id, p } = await placeOwnedByActor(s, false, exp)
    await increaseTime(2 * 86400)
    const tx = { from: s.stranger.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('cancelOrder', [id]) }
    const { hash } = await lowestGasCase('cancel/ERC-20/expensive-balanceOf-burner', tx, 1)
    await expectWrapped(s, hash, s.actor.address, FEE)
    expect(await exp.balanceOf(s.actor.address)).to.equal(p.amountIn)
    expect(await s.wvc.balanceOf(s.actor.address)).to.equal(FEE)
  })

  describe('fill (the payee is msg.sender)', () => {
    it('a filler contract that rejects VC gets WVC (lowest passing gas)', async () => {
      const s = await loadFixture(payoutStack)
      await s.actor.setMode(Mode.Reject)
      const data = await placeAB(s)
      const { hash } = await lowestGasCase('fill/reject', viaActor(s, s.keeper.address, data), 2)
      await expectWrapped(s, hash, s.actor.address, FEE)
      expect(await s.wvc.balanceOf(s.actor.address)).to.equal(FEE)
    })

    it('a gas-burning filler contract with zero WVC balances gets WVC (the fill payee is msg.sender, so it is warm)', async () => {
      const s = await loadFixture(payoutStack)
      await s.actor.setMode(Mode.Burn)
      const data = await placeAB(s)
      expect(await s.wvc.balanceOf(s.settlement.address)).to.equal(0)
      const { hash } = await lowestGasCase('fill/burner', viaActor(s, s.keeper.address, data), 2)
      await expectWrapped(s, hash, s.actor.address, FEE)
      expect(await s.wvc.balanceOf(s.actor.address)).to.equal(FEE)
    })

    it('a filling EOA with gas-burning EIP-7702 delegated code gets WVC', async () => {
      const s = await loadFixture(payoutStack)
      const data = await placeAB(s)
      const eoa = s.others[6]
      await network.provider.send('hardhat_setCode', [eoa.address, '0xef0100' + s.burner.address.slice(2).toLowerCase()])
      const { hash } = await lowestGasCase('fill/7702-burner', { from: eoa.address, to: s.settlement.address, data }, 1)
      await expectWrapped(s, hash, eoa.address, FEE)
      expect(await s.wvc.balanceOf(eoa.address)).to.equal(FEE)
      await network.provider.send('hardhat_setCode', [eoa.address, '0x'])
    })

    it('an EOA filler always receives VC, at the lowest passing gas', async () => {
      const s = await loadFixture(payoutStack)
      const data = await placeAB(s)
      const before = await ethers.provider.getBalance(s.keeper.address)
      const { hash } = await lowestGasCase('fill/eoa', { from: s.keeper.address, to: s.settlement.address, data }, 1)
      const r = await ethers.provider.getTransactionReceipt(hash)
      expect(await wrappedEvent(s, hash)).to.equal(false)
      expect((await ethers.provider.getBalance(s.keeper.address)).sub(before).add(r.gasUsed.mul(r.effectiveGasPrice))).to.equal(FEE)
    })

    it('a filler that reverts with 65,536 bytes gets WVC: with enough gas (payload produced) and at the lowest passing gas', async () => {
      const s = await loadFixture(payoutStack)
      await s.actor.setMode(Mode.RevertBomb)
      const d1 = await placeAB(s)
      const d2 = await placeAB(s)
      const rich = await s.actor.connect(s.keeper).exec(s.settlement.address, d1, { gasLimit: 3_000_000 })
      await expectWrapped(s, rich.hash, s.actor.address, FEE)
      expect(await bombProduced(rich.hash, 'REVERT', 3)).to.equal(true)
      const { hash } = await lowestGasCase('fill/revert-bomb', viaActor(s, s.keeper.address, d2), 2)
      await expectWrapped(s, hash, s.actor.address, FEE)
    })

    it('a filler that returns 65,536 bytes gets VC with enough gas (no return data copied), and WVC at the lowest passing gas', async () => {
      const s = await loadFixture(payoutStack)
      await s.actor.setMode(Mode.ReturnBomb)
      const d1 = await placeAB(s)
      const d2 = await placeAB(s)
      const before = await ethers.provider.getBalance(s.actor.address)
      const rich = await s.actor.connect(s.keeper).exec(s.settlement.address, d1, { gasLimit: 3_000_000 })
      expect(await wrappedEvent(s, rich.hash)).to.equal(false)
      expect((await ethers.provider.getBalance(s.actor.address)).sub(before)).to.equal(FEE)
      expect(await bombProduced(rich.hash, 'RETURN', 3)).to.equal(true)
      expect(await copiesReturnDataAfterPayout(rich.hash, 2)).to.equal(false)
      const { hash } = await lowestGasCase('fill/return-bomb', viaActor(s, s.keeper.address, d2), 2)
      await expectWrapped(s, hash, s.actor.address, FEE)
    })
  })
})

// True when the payee frame at `depth` executed `op` (RETURN or REVERT) with a 65,536-byte size.
async function bombProduced(hash: string, op: string, depth: number): Promise<boolean> {
  const logs = await structLogs(hash)
  return logs.some((l) => l.depth === depth && l.op === op && BigNumber.from('0x' + l.stack[l.stack.length - 2]).eq(65536))
}

// True when the settlement frame copies return data after its value-carrying payout CALL.
async function copiesReturnDataAfterPayout(hash: string, depth: number): Promise<boolean> {
  const logs = await structLogs(hash)
  const i = logs.findIndex((l) => l.depth === depth && l.op === 'CALL' && BigNumber.from('0x' + l.stack[l.stack.length - 3]).gt(0))
  expect(i).to.be.gte(0)
  return logs.slice(i + 1).some((l) => l.depth === depth && l.op === 'RETURNDATACOPY')
}

// The gas search behind every measurement here and in the gas report moves its bounds only on a conclusive answer.
describe('Gas search probes (spec §8.1 measurements)', function () {
  tracker.watch(this)
  it('counts only a revert or out-of-gas as a failure at that limit, stops on anything else, and confirms the boundary', async () => {
    const fails = (e: unknown) => probe(() => Promise.reject(e))
    const web = new utils.Logger('web/5.8.0')
    // Conclusive: the in-process network's revert (no code) and out-of-gas, and a node's answers (ethers wraps them).
    for (const e of [
      new Error('Transaction reverted without a reason string'),
      new Error('VM Exception while processing transaction: invalid opcode'),
      new ProviderError('Transaction ran out of gas', -32000),
      web.makeError('processing response error', utils.Logger.errors.SERVER_ERROR, { error: { code: -32000, message: 'out of gas' } }),
      web.makeError('processing response error', utils.Logger.errors.SERVER_ERROR, { error: { code: 3, message: 'execution reverted: x' } }),
    ]) expect(await fails(e), (e as Error).message).to.equal(false)
    // Inconclusive: the fork proxy's upstream failure, Hardhat's own error, an HTTP 429 and a timeout from ethers.
    for (const e of [
      new ProviderError('upstream 429: <html>429 Too Many Requests</html>', -32603),
      new HardhatError(ERRORS.NETWORK.INVALID_JSON_RESPONSE, { response: '<html>out of gas</html>' }),
      web.makeError('bad response', utils.Logger.errors.SERVER_ERROR, { status: 429, body: 'too many requests' }),
      web.makeError('timeout', utils.Logger.errors.TIMEOUT, { timeout: 120000 }),
      // A gateway's coded answer in VM wording, as ethers wraps it: not an execution failure.
      web.makeError('processing response error', utils.Logger.errors.SERVER_ERROR, { error: { code: -32000, message: 'revert: upstream unavailable' } }),
    ]) await fails(e).then(() => expect.fail(`counted ${(e as Error).message}`), (err) => expect(err.message).to.match(/^gas search stopped/))
    expect(await probe(async () => '0x')).to.equal(true)
    await probe(async () => null).then(() => expect.fail('accepted null'), (err) => expect(err.message).to.match(/malformed/))
    // The boundary is confirmed at both sides; an answer that does not reproduce stops the search.
    expect(await lowestBy(async (g) => g >= 50_000, 1_000_000)).to.equal(50_000)
    // The search ends at 50,000 only after probing it once, so the confirming call is the second probe of 50,000.
    const asked = new Set<number>()
    const flaky = async (g: number) => g >= 50_000 && !(g === 50_000 && asked.has(g)) && asked.add(g) !== undefined
    await lowestBy(flaky, 1_000_000).then(
      () => expect.fail('accepted a boundary that did not reproduce'),
      (err) => expect(err.message).to.match(/did not reproduce/)
    )
    // And when one gas below the result passes on the confirming call.
    const below = new Set<number>()
    const lowPasses = async (g: number) => g >= 50_000 || (g === 49_999 && below.has(g)) || (below.add(g), false)
    await lowestBy(lowPasses, 1_000_000).then(
      () => expect.fail('accepted a boundary whose predecessor passes'),
      (err) => expect(err.message).to.match(/did not reproduce/)
    )
  })
})
