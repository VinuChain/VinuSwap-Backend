// Gas report for spec §8.1 (FILL_GAS(h), PAYOUT_SLACK) on a chain-207 fork, plus placement and cancel costs.
//
//   VINUSWAP_RPC_URL=<a chain-207 RPC> node scripts/limit-orders/write-report.js gas
//
// publishes docs/limit-orders/gas-report.json (it runs this spec with LO_FORK=1 and LO_GAS_REPORT set to a fresh file).
//
// For every plain fill: est = the exact lowest passing gas limit (binary search with eth_call), L = the keeper's
// limit min(ceil(1.25 est), 1,000,000), the fill is mined at L, and x = the executed gas from the trace (the limit
// minus the gas left when execution ends, before refunds; never the receipt's gasUsed). charged = x + floor((L-x)/10).
// The fill is also mined at est to prove est passes, and PAYOUT_SLACK = the smallest est - x (so the keeper's
// x = est - PAYOUT_SLACK never understates the executed gas of the measured fills).
// Each scenario (test) forks the upstream block afresh, and its rows are measured in order on that fork, so a later
// row of a scenario includes the state its earlier rows left (reproducing it means replaying those first). Each
// fork-measured row records the upstream chain-207 block (number and hash) its fork started from; LO_FORK_BLOCK pins
// one block for the whole run. The live router's VC balance is set to 0 on the fork before measuring (shared/fork.ts
// liveStack: VC left in the router would make WVC-input fills revert, T18); each row records what it held
// (upstream.routerVc, wei). The report is written by a root-level
// after hook only when every test of both suites passed and every case in scripts/limit-orders/report-cases.json is
// present (shared/report-guard.ts).
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { BigNumber, utils } from 'ethers'
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'
import { FORK_ENABLED, ForkedUpstream, LIVE, Live, buy, freshLive, now, path, quote, unfork } from './shared/fork'
import { PassTracker, reportCheck, writeReport } from './shared/report-guard'
import { Tx, charged, executedGas, keeperLimit, lowestPassingGas, sendExact } from './shared/gas'
import { createPool, defaultParams, deployStack, place } from './shared/fixture'

const FEE = utils.parseEther('0.03')
const VC = (n: number | string) => utils.parseEther(String(n))
const MAX_FILL_GAS = 1_000_000

interface FillRow {
  name: string
  hops: number
  payee: string
  est: number
  L: number
  capped: boolean
  synthetic: boolean // a test token (the gas-burning one), not a live chain-207 token: never in FILL_GAS
  x: number
  charged: number
  slack: number
  xAtEst: number
  localBlock: number // the Hardhat block the fill was mined in at L
  upstream: ForkedUpstream | null // the chain-207 block the fork started from, with the router's VC there; null on a local pool
}
interface OtherRow {
  name: string
  est: number
  x: number
  upstream: ForkedUpstream | null
}
const fills: FillRow[] = []
const others: OtherRow[] = []
const tracker = new PassTracker()
let upstream: ForkedUpstream | null = null

async function snapshot(): Promise<string> {
  return network.provider.send('evm_snapshot', [])
}
async function revert(id: string) {
  await network.provider.send('evm_revert', [id])
}

// Measures one plain fill transaction as the keeper would send it.
async function measureFill(name: string, hops: number, payee: string, tx: Tx, synthetic = false): Promise<FillRow> {
  const est = await lowestPassingGas(tx, 1_500_000)
  const L = keeperLimit(est)
  const s0 = await snapshot()
  const atEst = await sendExact(tx, est)
  expect(atEst.status, `${name}: mined at est`).to.equal(1)
  const xAtEst = await executedGas(atEst.hash)
  await revert(s0)
  const atL = await sendExact(tx, L)
  expect(atL.status, `${name}: mined at L`).to.equal(1)
  const x = await executedGas(atL.hash)
  const row: FillRow = {
    name, hops, payee, est, L, capped: L === MAX_FILL_GAS, synthetic, x, charged: charged(x, L), slack: est - x, xAtEst,
    localBlock: (await ethers.provider.getTransactionReceipt(atL.hash)).blockNumber,
    upstream,
  }
  fills.push(row)
  return row
}

async function measureOther(name: string, tx: Tx) {
  const est = await lowestPassingGas(tx, 1_500_000)
  const r = await sendExact(tx, est)
  expect(r.status, name).to.equal(1)
  others.push({ name, est, x: await executedGas(r.hash), upstream })
}

async function placeTx(l: Live, from: SignerWithAddress, p: any): Promise<Tx> {
  const value = p.nativeIn ? BigNumber.from(p.amountIn).add(p.keeperFee) : BigNumber.from(p.keeperFee)
  if (!p.nativeIn) {
    const t = await ethers.getContractAt('LOTestToken', p.tokenIn)
    await (await t.connect(from).approve(l.settlement.address, p.amountIn)).wait()
  }
  return { from: from.address, to: l.settlement.address, data: l.settlement.interface.encodeFunctionData('placeOrder', [p]), value }
}

async function placeLive(l: Live, from: SignerWithAddress, p: any): Promise<BigNumber> {
  const id = await l.settlement.nextOrderId()
  const tx = await placeTx(l, from, p)
  const r = await sendExact(tx, 1_000_000)
  expect(r.status).to.equal(1)
  return id
}

function fillTx(l: Live, from: string, id: BigNumber, amount: BigNumber, p: string): Tx {
  return { from, to: l.settlement.address, data: l.settlement.interface.encodeFunctionData('fill', [id, amount, p]) }
}

const P1 = () => path([LIVE.WVC, LIVE.USDT], [3000])
const P1R = () => path([LIVE.USDT, LIVE.WVC], [3000])
const P2 = () => path([LIVE.USDT, LIVE.WVC, LIVE.VINU], [3000, 10000])
const P3 = (vir: string) => path([LIVE.VINU, LIVE.WVC, LIVE.USDT, vir], [10000, 3000, 3000])
const P_WVC_VINU = () => path([LIVE.WVC, LIVE.VINU], [10000])

const describeFork = FORK_ENABLED ? describe : describe.skip

describeFork('Gas report: fills on a chain-207 fork (§8.1)', function () {
  this.timeout(900_000)
  this.retries(2)
  tracker.watch(this)
  let l: Live

  // One fresh fork per scenario (test); the rows of one scenario are measured in order on that fork and share its
  // state. Setup failures are retried inside freshLive (mocha does not retry a failed hook); a retried test removes
  // its partial rows (the catch blocks below).
  beforeEach(async () => {
    ;({ upstream, l } = await freshLive())
  })

  async function nativeOrder(vc: BigNumber, overrides: any = {}) {
    const q = await quote(l, l.others[8], P1(), LIVE.WVC, vc)
    const p = {
      tokenIn: LIVE.WVC, tokenOut: LIVE.USDT, recipient: l.trader.address, amountIn: vc, minAmountOut: q.mul(90).div(100),
      minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: true, ...overrides,
    }
    return { id: await placeLive(l, l.trader, p), p }
  }

  it('h = 1: native WVC -> USDT, full fills of 1 and 50 VC, a partial first chunk, and a contract payee', async () => {
    const before = fills.length
    try {
      const small = await nativeOrder(VC(1))
      await measureFill('h1 native WVC->USDT, 1 VC, full', 1, 'EOA', fillTx(l, l.keeper.address, small.id, VC(1), P1()))
      const big = await nativeOrder(VC(50))
      await measureFill('h1 native WVC->USDT, 50 VC, full', 1, 'EOA', fillTx(l, l.keeper.address, big.id, VC(50), P1()))
      const part = await nativeOrder(VC(10), { minFillIn: VC(1) }) // minFillIn 0 would make it all-or-nothing
      await measureFill('h1 native WVC->USDT, 4 of 10 VC, partial', 1, 'EOA', fillTx(l, l.keeper.address, part.id, VC(4), P1()))
      // A contract payee with a plain receive() (the KeeperBatch stand-in until #29 measures the real one).
      const actor = await (await ethers.getContractFactory('LOActor')).deploy()
      const c = await nativeOrder(VC(1))
      const data = l.settlement.interface.encodeFunctionData('fill', [c.id, VC(1), P1()])
      await measureFill('h1 native WVC->USDT, 1 VC, full, contract payee', 1, 'contract', {
        from: l.keeper.address, to: actor.address, data: actor.interface.encodeFunctionData('exec', [l.settlement.address, data]),
      })
    } catch (e) {
      fills.splice(before)
      throw e
    }
  })

  it('h = 1: ERC-20 USDT -> WVC, full fill', async () => {
    const before = fills.length
    try {
      await buy(l, l.trader, P1(), VC(2))
      const amountIn = await l.usdt.balanceOf(l.trader.address)
      const q = await quote(l, l.trader, P1R(), LIVE.USDT, amountIn)
      const p = {
        tokenIn: LIVE.USDT, tokenOut: LIVE.WVC, recipient: l.trader.address, amountIn, minAmountOut: q.mul(90).div(100),
        minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: false,
      }
      const id = await placeLive(l, l.trader, p)
      await measureFill('h1 ERC-20 USDT->WVC, full', 1, 'EOA', fillTx(l, l.keeper.address, id, amountIn, P1R()))
    } catch (e) {
      fills.splice(before)
      throw e
    }
  })

  it('h = 2: ERC-20 USDT -> WVC -> VINU, partial then final fill', async () => {
    const before = fills.length
    try {
      await buy(l, l.trader, P1(), VC(5))
      const amountIn = (await l.usdt.balanceOf(l.trader.address)).div(2)
      const q = await quote(l, l.trader, P2(), LIVE.USDT, amountIn)
      const p = {
        tokenIn: LIVE.USDT, tokenOut: LIVE.VINU, recipient: l.trader.address, amountIn, minAmountOut: q.mul(85).div(100),
        minFillIn: amountIn.div(4), keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: false, // partial fills need minFillIn > 0
      }
      const id = await placeLive(l, l.trader, p)
      const half = amountIn.div(2)
      await measureFill('h2 ERC-20 USDT->WVC->VINU, first half', 2, 'EOA', fillTx(l, l.keeper.address, id, half, P2()))
      await measureFill('h2 ERC-20 USDT->WVC->VINU, final half', 2, 'EOA', fillTx(l, l.keeper.address, id, amountIn.sub(half), P2()))
    } catch (e) {
      fills.splice(before)
      throw e
    }
  })

  it('h = 3: ERC-20 VINU -> WVC -> USDT -> VIR, full fill', async () => {
    const before = fills.length
    try {
      await buy(l, l.trader, P_WVC_VINU(), VC(10))
      const amountIn = (await l.vinu.balanceOf(l.trader.address)).div(2)
      const q = await quote(l, l.trader, P3(l.vir), LIVE.VINU, amountIn)
      const p = {
        tokenIn: LIVE.VINU, tokenOut: l.vir, recipient: l.trader.address, amountIn, minAmountOut: q.mul(90).div(100),
        minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: false,
      }
      const id = await placeLive(l, l.trader, p)
      await measureFill('h3 ERC-20 VINU->WVC->USDT->VIR, full', 3, 'EOA', fillTx(l, l.keeper.address, id, amountIn, P3(l.vir)))
    } catch (e) {
      fills.splice(before)
      throw e
    }
  })

  it('placement and cancellation (informational)', async () => {
    const before = others.length
    try {
      const pn = {
        tokenIn: LIVE.WVC, tokenOut: LIVE.USDT, recipient: l.trader.address, amountIn: VC(1), minAmountOut: 1,
        minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: true,
      }
      await measureOther('placeOrder, native VC (first order: cold escrow slots)', await placeTx(l, l.trader, pn))
      await measureOther('placeOrder, native VC (second order)', await placeTx(l, l.trader, pn))
      await buy(l, l.trader, P1(), VC(1))
      const amt = await l.usdt.balanceOf(l.trader.address)
      const pe = { ...pn, tokenIn: LIVE.USDT, tokenOut: LIVE.WVC, amountIn: amt, nativeIn: false }
      await measureOther('placeOrder, ERC-20 USDT', await placeTx(l, l.trader, pe))
      const cancel = (id: number): Tx => ({ from: l.trader.address, to: l.settlement.address, data: l.settlement.interface.encodeFunctionData('cancelOrder', [id]) })
      await measureOther('cancelOrder, native VC (one payout of amountIn + fee)', cancel(1))
      await measureOther('cancelOrder, ERC-20 USDT (token refund + VC fee payout)', cancel(3))
    } catch (e) {
      others.splice(before)
      throw e
    }
  })

  after(async () => unfork())
})

describeFork('Gas report: a fill whose limit is capped at MAX_FILL_GAS (§8.1)', function () {
  this.timeout(900_000)
  tracker.watch(this)

  it('an expensive-token fill with est > 800,000 is sent at L = 1,000,000 and charged on that limit', async () => {
    await network.provider.request({ method: 'hardhat_reset', params: [] })
    upstream = null
    const s = await deployStack()
    // tokenOut's balanceOf burns gas; the settlement reads it before and after the swap, the pool reads it too.
    const exp = await (await ethers.getContractFactory('LOExpensiveBalanceToken')).deploy(125_000)
    await createPool(s, s.tokenA, exp)
    const p = await defaultParams(s, { tokenOut: exp.address, minAmountOut: 1 })
    const id = await place(s, p)
    const row = await measureFillLocal(s, id, BigNumber.from(p.amountIn), [s.tokenA.address, exp.address])
    expect(row.est).to.be.gt(800_000)
    expect(row.est).to.be.lte(MAX_FILL_GAS)
    expect(row.L).to.equal(MAX_FILL_GAS)
    expect(row.capped).to.equal(true)
  })

  async function measureFillLocal(s: any, id: BigNumber, amount: BigNumber, tokens: string[]) {
    const pth = utils.solidityPack(['address', 'uint24', 'address'], [tokens[0], 3000, tokens[1]])
    return measureFill('capped: expensive tokenOut balanceOf, h1, local pool', 1, 'EOA', {
      from: s.keeper.address, to: s.settlement.address, data: s.settlement.interface.encodeFunctionData('fill', [id, amount, pth]),
    }, true)
  }
})

// Root-level, so it runs after both suites (and only when the run selected some test of this file).
after(() => saveReport())

function saveReport() {
  const out = process.env.LO_GAS_REPORT
  if (!out) return
  // FILL_GAS(h) and PAYOUT_SLACK come from the real-token plain fills (§8.1), derived in report-check.js. The synthetic
  // row (a gas-burning test token) only checks the formula at L = MAX_FILL_GAS: expensive tokens are priced by the
  // floor's charged term, not by FILL_GAS. A real-token fill at the cap stops the report instead of being dropped.
  const { derived, problems } = reportCheck.deriveConstants(fills)
  const report = {
    generated: new Date().toISOString(),
    method: 'est = exact lowest passing limit (eth_call binary search, pending block); L = min(ceil(1.25 est), 1e6); x = executed gas from debug_traceTransaction at L; charged = x + floor((L - x) / 10); FILL_GAS(h) = ceil(1.1 * max charged over the real-token (synthetic: false) plain fills with h hops) rounded up to 1,000; the synthetic-token row checks the formula at the cap and is not in FILL_GAS, and a real-token fill at the cap stops the report; PAYOUT_SLACK = min(est - x) over the same real-token fills',
    fills,
    others,
    derived,
  }
  writeReport(out, report, [...tracker.notPassed(), ...problems, ...reportCheck.gasProblems(report)])
}
