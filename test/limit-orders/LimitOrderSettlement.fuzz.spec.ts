// Property and invariant tests for LimitOrderSettlement (spec §5.2 I1-I6, §5.4 arithmetic).
//
// 1. The §5.4 property test, ported from docs/limit-orders/evidence/fill_math_model.py: 200,000 random orders with
//    random legal fills, checked in BigInt exactly as the model does; then the contract's own LimitOrderMath is
//    checked against the model on 20,000 of those fill points (legal and illegal).
// 2. Stateful invariant fuzzing: seeded random sequences of placements, fills (legal and illegal amounts, one- and
//    two-hop paths), cancels (owner and stranger, before and after the deadline), pauses, ownership moves, time
//    jumps, forced VC and token donations, checked against a ghost model after every step. A legal fill of at least
//    MIN_EXEC must succeed (the one predicted exception is T18's EscrowViolation), and is checked against the
//    recipient's, the keeper's and the router's balances. Each run opens with a fixed sequence (a partial and a final
//    fill on a one-hop and on a two-hop order) through the same checked path, so every seed exercises each fill kind.
//    With the default seeds, a final check requires the random sequences (beyond the opening) to add every fill kind,
//    so a candidate-selection bug that stops them filling fails. LO_FUZZ_RUNS and LO_FUZZ_STEPS scale it (defaults
//    4 x 50, each a positive integer); LO_FUZZ_SEED picks the first seed (a non-negative integer); setting any of
//    the three skips that final check, and a malformed value stops the file before any test is registered.
//    LO_MATH_TRIALS (a positive integer, default 200,000) scales part 1; unset, part 1 also requires all 20,000
//    differential points.
//    The model keeps its own paused flag and owner (it never adopts the contract's), checked with pendingOwner after
//    every step, and each fill and cancel is mined at the timestamp the model predicted its deadline check with.
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { time } from '@nomicfoundation/hardhat-network-helpers'
import { Contract, constants, utils } from 'ethers'
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'
import { E18, Stack, Status, createPool, deployStack, encodePath } from './shared/fixture'

// The smallest legal chunk a fill that must succeed sends. Smaller chunks are legal for the settlement but can lose all
// output to pool fee rounding (one unit rounds to zero at the first hop), so the pool reverts; the §5.4 arithmetic at
// those sizes is covered by the model and the 20,000-point differential check above.
const MIN_EXEC = 10_000n

describe('LimitOrderSettlement properties (§5.4) and invariants (§5.2)', function () {
  this.timeout(3_600_000)

  it('ports the §5.4 property test: 200,000 random orders, every fill rule and rounding property holds', async () => {
    // Exact port of fill_math_model.py (same distributions, same assertions), in BigInt.
    const trials = envInt('LO_MATH_TRIALS', 200_000, 1)
    const { fills, points } = mathModel(trials, 207n, 20_000)
    expect(fills).to.be.gte(trials)
    if (process.env.LO_MATH_TRIALS === undefined) {
      expect(fills).to.be.gt(trials) // partial-fill orders take more than one fill
      expect(points.length, 'differential points').to.equal(20_000)
    } else expect(points.length, 'differential points').to.be.gt(0)
    // The explicit cases of the model.
    const explicit: { rem: bigint; minFillIn: bigint; fillIn: bigint; ok: boolean; why: string }[] = [
      { rem: 100n, minFillIn: 0n, fillIn: 50n, ok: false, why: 'all-or-nothing forbids a partial fill' },
      { rem: 100n, minFillIn: 30n, fillIn: 20n, ok: false, why: 'below minFillIn' },
      { rem: 100n, minFillIn: 30n, fillIn: 80n, ok: false, why: 'leaves 20 of dust' },
      { rem: 30n, minFillIn: 30n, fillIn: 30n, ok: true, why: 'final remainder equal to minFillIn' },
      { rem: 100n, minFillIn: 30n, fillIn: 0n, ok: false, why: 'zero fill' },
      { rem: 100n, minFillIn: 30n, fillIn: 101n, ok: false, why: 'more than the remainder' },
    ]
    for (const e of explicit) expect(legal(e.rem, e.minFillIn, e.fillIn), `model: ${e.why}`).to.equal(e.ok)

    // Differential: the contract's LimitOrderMath gives the model's legality, req and fee on 20,000 of those fill
    // points (legal and illegal amounts), sampled across the whole uint128 range.
    const h = await (await ethers.getContractFactory('LimitOrderMathHarness')).deploy()
    const checked = await h.evaluate(
      explicit.map(({ rem, minFillIn, fillIn }) => ({ amountIn: rem, minAmountOut: 1n, keeperFee: 0n, keeperFeePaid: 0n, rem, minFillIn, fillIn }))
    )
    explicit.forEach((e, i) => expect(checked[i].legal, `contract: ${e.why}`).to.equal(e.ok))
    for (let i = 0; i < points.length; i += 500) {
      const chunk = points.slice(i, i + 500)
      const out = await h.evaluate(chunk.map((p) => p.input))
      chunk.forEach((p, j) => {
        expect(out[j].legal, `point ${i + j} legal`).to.equal(p.legal)
        if (p.legal) {
          expect(out[j].req.toString(), `point ${i + j} req`).to.equal(p.req.toString())
          expect(out[j].fee.toString(), `point ${i + j} fee`).to.equal(p.fee.toString())
        }
      })
    }
    console.log(`      model: ${trials} orders, ${fills} fills; contract math matched on ${points.length} points`)
  })

  const runs = envInt('LO_FUZZ_RUNS', 4, 1)
  const steps = envInt('LO_FUZZ_STEPS', 50, 1)
  const seed0 = envInt('LO_FUZZ_SEED', 20261224, 0)
  if (!Number.isSafeInteger(seed0 + runs)) throw new Error('LO_FUZZ_SEED + LO_FUZZ_RUNS must stay a safe integer')
  const random = { oneHop: 0, multiHop: 0, partial: 0, final: 0, runs: 0 }
  for (let run = 0; run < runs; run++) {
    it(`keeps I1-I6 and the ghost model through a random sequence (seed ${seed0 + run}, ${steps} steps)`, async () => {
      const { stats, opening } = await fuzzRun(seed0 + run, steps)
      for (const k of ['oneHop', 'multiHop', 'partial', 'final'] as const) random[k] += stats[k] - opening[k]
      random.runs++
    })
  }
  const customised = ['LO_FUZZ_RUNS', 'LO_FUZZ_STEPS', 'LO_FUZZ_SEED'].some((k) => process.env[k] !== undefined)
  it('refuses a malformed LO_FUZZ_RUNS, LO_FUZZ_STEPS, LO_FUZZ_SEED or LO_MATH_TRIALS instead of checking less', () => {
    const name = 'LO_FUZZ_TEST_ONLY'
    try {
      for (const bad of ['', 'abc', '1.5', '-1', '0', ' 4', '4x', '1e3', '9007199254740993']) {
        process.env[name] = bad
        expect(() => envInt(name, 4, 1), `"${bad}"`).to.throw(`${name} must be a whole number >= 1, got "${bad}"`)
      }
      process.env[name] = '0'
      expect(envInt(name, 7, 0)).to.equal(0)
      process.env[name] = '12'
      expect(envInt(name, 7, 1)).to.equal(12)
      delete process.env[name]
      expect(envInt(name, 7, 1)).to.equal(7)
    } finally {
      delete process.env[name]
    }
  })
  ;(customised ? it.skip : it)('the default seeds\' random sequences, beyond the opening, add every fill kind', () => {
    expect(random.runs, 'every default seed ran').to.equal(runs)
    for (const k of ['oneHop', 'multiHop', 'partial', 'final'] as const) expect(random[k], `random ${k} fills`).to.be.gt(0)
  })
})

// A whole-number environment setting of at least `min`, or `fallback` when unset. Anything else (empty, "abc", "1.5",
// "0" where 1 is the minimum, past 2^53) stops the run, so a typo cannot silently register no fuzz runs.
function envInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be a whole number >= ${min}, got "${raw}"`)
  return n
}

// ----------------------------------------------------------------------------------------------- §5.4 model

const U128 = (1n << 128n) - 1n

interface Point {
  input: { amountIn: bigint; minAmountOut: bigint; keeperFee: bigint; keeperFeePaid: bigint; rem: bigint; minFillIn: bigint; fillIn: bigint }
  legal: boolean
  req: bigint
  fee: bigint
}

// fill_math_model.py, line for line: random orders filled by random legal chunks; asserts per-fill price >= limit,
// fees sum exactly to keeperFee, the sum of minimums stays in [minOut, minOut + fills - 1], and an open remainder
// never drops below minFillIn. Collects up to `keep` fill points (each tried candidate, legal or not).
function mathModel(trials: number, seed: bigint, keep: number) {
  const rnd = new Rng(seed)
  const randint = (lo: bigint, hi: bigint) => rnd.big(lo, hi)
  const choice = <T>(xs: T[]) => xs[rnd.int(xs.length)]
  const points: Point[] = []
  const record = (amountIn: bigint, minOut: bigint, fee: bigint, paid: bigint, rem: bigint, minFill: bigint, fillIn: bigint) => {
    if (points.length >= keep) return
    const ok = legal(rem, minFill, fillIn)
    points.push({
      input: { amountIn, minAmountOut: minOut, keeperFee: fee, keeperFeePaid: paid, rem, minFillIn: minFill, fillIn },
      legal: ok,
      req: ok ? ceilDiv(minOut * fillIn, amountIn) : 0n,
      fee: ok ? (fillIn === rem ? fee - paid : (fee * fillIn) / amountIn) : 0n,
    })
  }
  let fillsTotal = 0
  for (let t = 0; t < trials; t++) {
    const amountIn = choice([randint(1n, 10n ** 6n), randint(1n, U128)])
    const minOut = choice([randint(1n, 10n ** 6n), randint(1n, U128)])
    const fee = choice([0n, randint(1n, 10n ** 4n), randint(1n, U128)])
    const minFill = choice([0n, randint(1n, amountIn)])
    let filled = 0n
    let paid = 0n
    let outSum = 0n
    let n = 0
    if (!(minOut * amountIn < 1n << 256n)) throw new Error('uint128*uint128 overflowed uint256')
    while (filled < amountIn) {
      const rem = amountIn - filled
      if (!(minFill === 0n || rem >= minFill)) throw new Error('open remainder below minFillIn')
      const cands = [rem, randint(1n, rem), randint(1n, rem), randint(1n, rem)]
      for (const c of cands.slice(1)) record(amountIn, minOut, fee, paid, rem, minFill, c)
      const fillIn = cands.slice(1).find((c) => legal(rem, minFill, c)) ?? rem
      if (!legal(rem, minFill, fillIn)) throw new Error('whole remainder must be legal')
      record(amountIn, minOut, fee, paid, rem, minFill, fillIn)
      const req = ceilDiv(minOut * fillIn, amountIn)
      const f = fillIn === rem ? fee - paid : (fee * fillIn) / amountIn
      if (!(req * amountIn >= minOut * fillIn)) throw new Error('price below limit')
      if (!(f >= 0n && paid + f <= fee)) throw new Error('fees exceed keeperFee')
      filled += fillIn
      paid += f
      outSum += req
      n++
    }
    if (paid !== fee) throw new Error('fees must sum exactly to keeperFee')
    if (!(minOut <= outSum && outSum <= minOut + BigInt(n) - 1n)) throw new Error('sum of minimums out of range')
    fillsTotal += n
  }
  return { fills: fillsTotal, points }
}

// ----------------------------------------------------------------------------------------------- fuzzing

class Rng {
  constructor(private s: bigint) {}
  next(): bigint {
    // xorshift64*
    let x = this.s
    x ^= x >> 12n
    x ^= (x << 25n) & 0xffffffffffffffffn
    x ^= x >> 27n
    this.s = x
    return (x * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn
  }
  int(n: number): number {
    return Number(this.next() % BigInt(n))
  }
  big(lo: bigint, hi: bigint): bigint {
    const span = hi - lo + 1n
    let r = 0n
    for (let i = 0; i < 4; i++) r = (r << 64n) | this.next()
    return lo + (r % span)
  }
  pick<T>(xs: T[]): T {
    return xs[this.int(xs.length)]
  }
}

interface Ghost {
  id: number
  owner: string
  recipient: string
  tokenIn: string
  tokenOut: string
  amountIn: bigint
  minAmountOut: bigint
  minFillIn: bigint
  keeperFee: bigint
  deadline: number
  nativeIn: boolean
  filledIn: bigint
  feePaid: bigint
  received: bigint // sum of OrderFilled.amountOut
  status: number
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
const legal = (rem: bigint, minFill: bigint, f: bigint) =>
  f > 0n && f <= rem && (minFill === 0n ? f === rem : f >= minFill && (rem - f === 0n || rem - f >= minFill))

async function fuzzRun(seed: number, steps: number) {
  const s: Stack = await deployStack()
  // Fund every actor explicitly: each run's pools take 2,000 VC from the LP, and default balances differ between
  // networks (10,000 VC on Hardhat, 1,000 VC under solidity-coverage).
  for (const a of [s.lp, s.trader, s.keeper, s.stranger, s.owner, ...s.others.slice(0, 4)]) {
    await network.provider.send('hardhat_setBalance', [a.address, utils.hexValue(E18.mul(1_000_000))])
  }
  const rng = new Rng(BigInt(seed) * 0x9e3779b97f4a7c15n + 1n)
  await createPool(s, s.tokenA, s.tokenB)
  await createPool(s, s.tokenA, s.wvc)
  await createPool(s, s.tokenB, s.wvc)
  const tokens: Contract[] = [s.tokenA, s.tokenB, s.wvc]
  const traders: SignerWithAddress[] = [s.trader, s.others[0], s.others[1]]
  const keepers: SignerWithAddress[] = [s.keeper, s.others[2]]
  let owner: SignerWithAddress = s.owner
  // The model's own admin state: deployStack leaves the settlement unpaused and owned by s.owner.
  let modelPaused = false
  const c = s.settlement
  const ghosts: Ghost[] = []
  const stats = { oneHop: 0, multiHop: 0, partial: 0, final: 0, escrowViolations: 0 }

  const sym = (a: string) => tokens.find((t) => t.address === a)!
  const pathFor = (g: Ghost): string => {
    const other = tokens.find((t) => t.address !== g.tokenIn && t.address !== g.tokenOut)!
    return rng.int(3) === 0
      ? encodePath([g.tokenIn, other.address, g.tokenOut])
      : encodePath([g.tokenIn, g.tokenOut])
  }

  async function check(label: string) {
    // I1 and exact escrow accounting against the ghost model.
    for (const t of tokens) {
      const expected = ghosts.filter((g) => g.status === Status.Open && g.tokenIn === t.address).reduce((a, g) => a + g.amountIn - g.filledIn, 0n)
      const escrow = BigInt((await c.escrowedToken(t.address)).toString())
      expect(escrow, `${label}: escrowedToken`).to.equal(expected)
      expect(BigInt((await t.balanceOf(c.address)).toString()) >= escrow, `${label}: I1 ${t.address}`).to.equal(true)
    }
    // I2.
    const native = ghosts.filter((g) => g.status === Status.Open).reduce((a, g) => a + g.keeperFee - g.feePaid, 0n)
    expect(BigInt((await c.escrowedNative()).toString()), `${label}: escrowedNative`).to.equal(native)
    expect(BigInt((await ethers.provider.getBalance(c.address)).toString()) >= native, `${label}: I2`).to.equal(true)
    // I3 and I5 per order, and the stored order equals the ghost.
    const now = await time.latest()
    for (const g of ghosts) {
      const o = await c.getOrder(g.id)
      expect(o.status, `${label}: status ${g.id}`).to.equal(g.status)
      expect(BigInt(o.filledIn.toString()), `${label}: filledIn ${g.id}`).to.equal(g.filledIn)
      expect(BigInt(o.keeperFeePaid.toString()), `${label}: feePaid ${g.id}`).to.equal(g.feePaid)
      expect(g.filledIn <= g.amountIn && g.feePaid <= g.keeperFee, `${label}: I3 bounds ${g.id}`).to.equal(true)
      if (g.status === Status.Filled) {
        expect(g.filledIn === g.amountIn && g.feePaid === g.keeperFee, `${label}: I3 filled ${g.id}`).to.equal(true)
        expect(g.received >= g.minAmountOut, `${label}: I5 filled ${g.id}`).to.equal(true)
      }
      expect(g.received >= ceilDiv(g.minAmountOut * g.filledIn, g.amountIn), `${label}: I5 ${g.id}`).to.equal(true)
      const st = await c.statusOf(g.id)
      expect(st, `${label}: statusOf ${g.id}`).to.equal(g.status === Status.Open && now > g.deadline ? Status.Expired : g.status)
    }
    expect((await c.nextOrderId()).toNumber(), `${label}: nextOrderId`).to.equal(ghosts.length + 1)
    // Admin state equals the model's own, after every step (no action but an admin one may move it).
    expect(await c.paused(), `${label}: paused`).to.equal(modelPaused)
    expect(await c.owner(), `${label}: owner`).to.equal(owner.address)
    expect(await c.pendingOwner(), `${label}: pendingOwner`).to.equal(constants.AddressZero)
  }

  // A reverted action must leave every observable unchanged (§5.8: "no partial state is written").
  async function snapshotAll(): Promise<string> {
    const parts: string[] = []
    for (const t of tokens) parts.push((await t.balanceOf(c.address)).toString(), (await c.escrowedToken(t.address)).toString())
    parts.push((await c.escrowedNative()).toString(), (await ethers.provider.getBalance(c.address)).toString())
    for (const g of ghosts) parts.push(JSON.stringify((await c.getOrder(g.id)).map((x: any) => x.toString())))
    parts.push(String(await c.paused()), await c.owner(), await c.pendingOwner())
    return parts.join('|')
  }

  // The action must revert with exactly the custom error the model predicts: a provider or encoding failure, or any
  // other revert, fails the run instead of passing as a revert.
  async function expectRevertUnchanged(label: string, error: string, send: () => Promise<any>) {
    const before = await snapshotAll()
    await expect(send(), `${label}: expected ${error}`).to.be.revertedWithCustomError(c, error)
    expect(await snapshotAll(), `${label}: state changed by a revert`).to.equal(before)
  }

  // A legal fill of at least MIN_EXEC: it must succeed, except T18 (§5.4): when the router holds at least the WVC
  // the first hop owes, it pays from that VC, so a WVC-input plain fill reverts EscrowViolation (keepers batch
  // refundETH()). The success branch checks the event, I4 and I5 against balances, and the keeper's fee.
  async function legalFill(g: Ghost, fillIn: bigint, path: string, keeper: SignerWithAddress, label: string) {
    const rem = g.amountIn - g.filledIn
    const strayVC = BigInt((await ethers.provider.getBalance(s.router.address)).toString()) >= fillIn
    if (g.tokenIn === s.wvc.address && strayVC) {
      await expectRevertUnchanged(`${label}: T18`, 'EscrowViolation', () => c.connect(keeper).fill(g.id, fillIn, path, { gasLimit: 2_000_000 }))
      stats.escrowViolations++
    } else {
      const tIn = sym(g.tokenIn)
      const tOut = sym(g.tokenOut)
      const bal = async (t: Contract, who: string) => BigInt((await t.balanceOf(who)).toString())
      const inBefore = await bal(tIn, c.address)
      const outBefore = await bal(tOut, c.address)
      const rcptBefore = await bal(tOut, g.recipient)
      // The router's holding of each token, its VC counted with WVC (§5.4: it may pay a WVC hop from stray VC).
      const routerHeld = () =>
        Promise.all(tokens.map(async (t) => (await bal(t, s.router.address)) + (t === s.wvc ? BigInt((await ethers.provider.getBalance(s.router.address)).toString()) : 0n)))
      const routerBefore = await routerHeld()
      const keeperBefore = BigInt((await ethers.provider.getBalance(keeper.address)).toString())
      const expectFee = fillIn === rem ? g.keeperFee - g.feePaid : (g.keeperFee * fillIn) / g.amountIn
      const req = ceilDiv(g.minAmountOut * fillIn, g.amountIn)
      // The views compute exactly what fill uses.
      expect(BigInt((await c.requiredOut(g.id, fillIn)).toString()), `${label}: requiredOut`).to.equal(req)
      expect(BigInt((await c.feeFor(g.id, fillIn)).toString()), `${label}: feeFor`).to.equal(expectFee)
      // A legal fill on these deep pools must succeed: any revert fails the run.
      const receipt = await (await c.connect(keeper).fill(g.id, fillIn, path, { gasLimit: 2_000_000 })).wait()
      const ev = receipt.events!.find((e: any) => e.event === 'OrderFilled')!
      const amountOut = BigInt(ev.args!.amountOut.toString())
      expect(BigInt(ev.args!.fee.toString())).to.equal(expectFee)
      // I5 from balances: the recipient received amountOut, at least req.
      expect((await bal(tOut, g.recipient)) - rcptBefore, `${label}: I5 recipient delta`).to.equal(amountOut)
      expect(amountOut >= req, `${label}: amountOut >= req`).to.equal(true)
      // I4: exact debit of tokenIn, no debit of tokenOut, router's holdings (intermediates included) unchanged.
      expect(inBefore - (await bal(tIn, c.address)), `${label}: I4 debit`).to.equal(fillIn)
      expect((await bal(tOut, c.address)) >= outBefore, `${label}: I4 tokenOut`).to.equal(true)
      expect(await routerHeld(), `${label}: I4 router`).to.deep.equal(routerBefore)
      // The keeper (an EOA) received exactly the fee in VC.
      const gasCost = BigInt(receipt.gasUsed.mul(receipt.effectiveGasPrice).toString())
      expect(BigInt((await ethers.provider.getBalance(keeper.address)).toString()) - keeperBefore + gasCost, `${label}: keeper fee`).to.equal(expectFee)
      g.filledIn += fillIn
      g.feePaid += expectFee
      g.received += amountOut
      if (g.filledIn === g.amountIn) g.status = Status.Filled
      if (ethers.utils.hexDataLength(path) > 43) stats.multiHop++
      else stats.oneHop++
      if (fillIn === rem) stats.final++
      else stats.partial++
    }
  }

  // Fixed opening: a partial and then a final fill on a one-hop and on a two-hop order, through legalFill, so every
  // seed exercises each fill kind.
  for (const hops of [1, 2]) {
    const amountIn = 10n ** 18n
    const deadline = (await time.latest()) + 86400
    const params = { tokenIn: s.tokenA.address, tokenOut: s.tokenB.address, recipient: s.trader.address, amountIn, minAmountOut: amountIn / 2n, minFillIn: amountIn / 4n, keeperFee: 10n ** 15n, deadline, nativeIn: false }
    await s.tokenA.mint(s.trader.address, amountIn)
    await s.tokenA.connect(s.trader).approve(c.address, amountIn)
    await (await c.connect(s.trader).placeOrder(params, { value: params.keeperFee })).wait()
    const g: Ghost = { id: ghosts.length + 1, owner: s.trader.address, ...params, filledIn: 0n, feePaid: 0n, received: 0n, status: Status.Open }
    ghosts.push(g)
    const path = hops === 1 ? encodePath([s.tokenA.address, s.tokenB.address]) : encodePath([s.tokenA.address, s.wvc.address, s.tokenB.address])
    for (const kind of ['partial', 'final']) {
      const label = `seed ${seed} opening ${hops}-hop ${kind}`
      await legalFill(g, amountIn / 2n, path, s.keeper, label)
      await check(label)
    }
  }
  const opening = { ...stats }

  for (let step = 0; step < steps; step++) {
    const action = rng.int(100)
    const label = `seed ${seed} step ${step}`
    const paused = modelPaused
    const open = ghosts.filter((g) => g.status === Status.Open)

    if (action < 25) {
      // ---- place
      const trader = rng.pick(traders)
      const tIn = rng.pick(tokens)
      const tOut = rng.pick(tokens.filter((t) => t !== tIn))
      const nativeIn = tIn === s.wvc && rng.int(2) === 0
      const amountIn = rng.int(4) === 0 ? rng.big(1n, 1000n) : rng.big(10n ** 12n, 10n ** 18n)
      const minAmountOut = rng.big(1n, amountIn / 2n + 1n) // at most ~0.5 price: fillable on 1:1 pools
      // All-or-nothing, a small minFillIn (partial fills are legal), or any minFillIn.
      const minFillIn = rng.pick([0n, rng.big(1n, amountIn / 4n + 1n), rng.big(1n, amountIn)])
      const keeperFee = rng.pick([0n, rng.big(1n, 10n ** 15n)])
      const deadline = (await time.latest()) + 60 + rng.int(30 * 86400)
      const params = { tokenIn: tIn.address, tokenOut: tOut.address, recipient: rng.pick([trader.address, s.stranger.address]), amountIn, minAmountOut, minFillIn, keeperFee, deadline, nativeIn }
      const value = nativeIn ? amountIn + keeperFee : keeperFee
      if (!nativeIn) {
        if (tIn === s.wvc) await s.wvc.connect(trader).deposit({ value: amountIn })
        else await tIn.mint(trader.address, amountIn)
        await tIn.connect(trader).approve(c.address, amountIn)
      }
      if (paused) {
        await expectRevertUnchanged(`${label} place while paused`, 'EnforcedPause', () => c.connect(trader).placeOrder(params, { value }))
        if (!nativeIn) await tIn.connect(trader).approve(c.address, 0)
      } else {
        await (await c.connect(trader).placeOrder(params, { value })).wait()
        ghosts.push({ id: ghosts.length + 1, owner: trader.address, recipient: params.recipient, tokenIn: tIn.address, tokenOut: tOut.address, amountIn, minAmountOut, minFillIn, keeperFee, deadline, nativeIn, filledIn: 0n, feePaid: 0n, received: 0n, status: Status.Open })
        expect(await tIn.allowance(trader.address, c.address)).to.equal(0)
      }
    } else if (action < 70 && ghosts.length > 0) {
      // ---- fill (an open order and a legal amount most of the time)
      const g = open.length > 0 && rng.int(5) !== 0 ? rng.pick(open) : rng.pick(ghosts)
      const keeper = rng.pick(keepers)
      const rem = g.amountIn - g.filledIn
      // Legal chunks below MIN_EXEC are left out: the pool may round them to nothing (see MIN_EXEC).
      const all = [rem, g.minFillIn, rem - g.minFillIn, rem / 2n, rng.big(0n, rem + 1n)].filter((x) => x >= 0n)
      const executable = all.filter((x) => !legal(rem, g.minFillIn, x) || x >= MIN_EXEC)
      const cands = executable.length > 0 ? executable : [0n]
      const legalCands = cands.filter((x) => legal(rem, g.minFillIn, x))
      const fillIn = legalCands.length > 0 && rng.int(4) !== 0 ? rng.pick(legalCands) : rng.pick(cands)
      const path = pathFor(g)
      // The fill is mined at exactly `now` (it always sends with a gas limit, so it is mined even when it reverts).
      const now = (await time.latest()) + 1
      await network.provider.send('evm_setNextBlockTimestamp', [now])
      const ok = !paused && g.status === Status.Open && now <= g.deadline && legal(rem, g.minFillIn, fillIn)
      if (!ok) {
        // §5.4 check order: paused, then not Open, then expired, then the amount.
        const error = paused ? 'EnforcedPause' : g.status !== Status.Open ? 'OrderNotOpen' : now > g.deadline ? 'OrderExpired' : 'InvalidFillAmount'
        await expectRevertUnchanged(`${label} illegal fill`, error, () => c.connect(keeper).fill(g.id, fillIn, path, { gasLimit: 2_000_000 }))
      } else {
        await legalFill(g, fillIn, path, keeper, label)
      }
    } else if (action < 82 && ghosts.length > 0) {
      // ---- cancel (owner or stranger)
      const g = open.length > 0 && rng.int(4) !== 0 ? rng.pick(open) : rng.pick(ghosts)
      const byOwner = rng.int(2) === 0
      const caller = byOwner ? traders.find((t) => t.address === g.owner)! : s.stranger
      // Mined at exactly `now` (sent with a gas limit, so a reverting cancel is mined too).
      const now = (await time.latest()) + 1
      await network.provider.send('evm_setNextBlockTimestamp', [now])
      const ok = g.status === Status.Open && (byOwner || now > g.deadline)
      if (!ok) {
        // §5.5 check order: not Open, then a stranger before the deadline.
        const error = g.status !== Status.Open ? 'OrderNotOpen' : 'NotOrderOwner'
        await expectRevertUnchanged(`${label} illegal cancel`, error, () => c.connect(caller).cancelOrder(g.id, { gasLimit: 1_000_000 }))
      } else {
        const tIn = sym(g.tokenIn)
        const refundIn = g.amountIn - g.filledIn
        const refundFee = g.keeperFee - g.feePaid
        const vc = async (who: string) => BigInt((await ethers.provider.getBalance(who)).toString())
        const balBefore = BigInt((await tIn.balanceOf(c.address)).toString())
        const ownerTokenBefore = BigInt((await tIn.balanceOf(g.owner)).toString())
        const ownerVcBefore = await vc(g.owner)
        const settlementVcBefore = await vc(c.address)
        const receipt = await (await c.connect(caller).cancelOrder(g.id, { gasLimit: 1_000_000 })).wait()
        expect((await ethers.provider.getBlock(receipt.blockNumber)).timestamp, `${label}: cancel timestamp`).to.equal(now)
        const ev = receipt.events!.find((e: any) => e.event === 'OrderCancelled')!
        expect(BigInt(ev.args!.refundedIn.toString())).to.equal(refundIn)
        expect(BigInt(ev.args!.refundedFee.toString())).to.equal(refundFee)
        expect(balBefore - BigInt((await tIn.balanceOf(c.address)).toString()), `${label}: I4 cancel debit`).to.equal(refundIn)
        // Delivery, partial orders included: the owner (an EOA, so always paid in VC) gets the unpaid fee, plus the
        // remaining principal in VC for a nativeIn order or in tokenIn otherwise; the settlement's VC drops by the fee
        // (a nativeIn principal is unwrapped from its WVC escrow first).
        const gas = caller.address === g.owner ? BigInt(receipt.gasUsed.mul(receipt.effectiveGasPrice).toString()) : 0n
        expect((await vc(g.owner)) - ownerVcBefore + gas, `${label}: owner VC delivered`).to.equal(refundFee + (g.nativeIn ? refundIn : 0n))
        expect(BigInt((await tIn.balanceOf(g.owner)).toString()) - ownerTokenBefore, `${label}: owner tokenIn delivered`).to.equal(g.nativeIn ? 0n : refundIn)
        expect(settlementVcBefore - (await vc(c.address)), `${label}: settlement VC debit`).to.equal(refundFee)
        g.status = Status.Cancelled
      }
    } else if (action < 88) {
      // ---- admin: pause / unpause / ownership, by the owner or a stranger (I6: nothing else changes)
      // The model predicts each outcome: an authorised, valid action must succeed, anything else must revert with
      // its own error, and afterwards paused, owner and pendingOwner must equal the model.
      const before = await snapshotAll()
      const which = rng.int(4)
      const byOwner = rng.int(3) !== 0
      const who = byOwner ? owner : s.stranger
      if (which === 0) {
        if (!byOwner) await expect(c.connect(who).pause()).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
        else if (paused) await expect(c.connect(who).pause()).to.be.revertedWithCustomError(c, 'EnforcedPause')
        else {
          await (await c.connect(who).pause()).wait()
          modelPaused = true
        }
      } else if (which === 1) {
        if (!byOwner) await expect(c.connect(who).unpause()).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
        else if (!paused) await expect(c.connect(who).unpause()).to.be.revertedWithCustomError(c, 'ExpectedPause')
        else {
          await (await c.connect(who).unpause()).wait()
          modelPaused = false
        }
      } else if (which === 2) {
        const next = rng.pick([s.others[3], s.others[4]])
        if (!byOwner) await expect(c.connect(who).transferOwnership(next.address)).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
        else {
          await (await c.connect(who).transferOwnership(next.address)).wait()
          expect(await c.pendingOwner(), `${label}: pendingOwner`).to.equal(next.address)
          await (await c.connect(next).acceptOwnership()).wait()
          owner = next
        }
      } else {
        await expect(c.connect(who).renounceOwnership()).to.be.revertedWithCustomError(c, 'RenounceDisabled')
      }
      // check() below compares paused, owner and pendingOwner with the model.
      const after = await snapshotAll()
      // I6: nothing but paused / owner / pendingOwner may differ.
      expect(after.split('|').slice(0, -3).join('|'), `${label}: I6`).to.equal(before.split('|').slice(0, -3).join('|'))
    } else if (action < 93) {
      // ---- time jump (orders expire)
      await network.provider.send('evm_increaseTime', [rng.int(10 * 86400)])
      await network.provider.send('evm_mine', [])
    } else if (action < 96) {
      // ---- forced VC into the settlement and the router (ignored by the accounting)
      const target = rng.pick([c.address, s.router.address])
      const bal = await ethers.provider.getBalance(target)
      await network.provider.send('hardhat_setBalance', [target, utils.hexValue(bal.add(rng.big(1n, 10n ** 15n)))])
    } else {
      // ---- token donation to the settlement (unrecoverable, ignored by the accounting)
      const t = rng.pick([s.tokenA, s.tokenB])
      await t.mint(c.address, rng.big(1n, 10n ** 15n))
    }
    await check(label)
  }
  // The opening covers every fill kind on every seed (it throws otherwise); the final check above covers the random part.
  console.log(`      seed ${seed}: ${JSON.stringify(stats)} (opening ${JSON.stringify(opening)})`)
  return { stats, opening }
}
