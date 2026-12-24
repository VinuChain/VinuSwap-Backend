// Threat-model tests (spec §10, table T1-T19) for LimitOrderSettlement, on the local VinuSwap stack.
// The chain-207 fork versions live in LimitOrderSettlement.fork.spec.ts; the payout cases (T10) in payout.spec.ts.
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers'
import { BigNumber, Contract, constants, utils } from 'ethers'
import {
  E18,
  Stack,
  createPool,
  defaultParams,
  deployStack,
  encodePath,
  latestTimestamp,
  place,
} from './shared/fixture'

const Status = { None: 0, Open: 1, Filled: 2, Cancelled: 3, Expired: 4 }

async function errorSelector(name: string): Promise<string> {
  const f = await ethers.getContractFactory('LimitOrderSettlement')
  return f.interface.getSighash(f.interface.getError(name))
}

async function escrowIntact(s: Stack, token: Contract) {
  const held = await token.balanceOf(s.settlement.address)
  expect(held).to.be.gte(await s.settlement.escrowedToken(token.address)) // I1
  expect(await ethers.provider.getBalance(s.settlement.address)).to.be.gte(await s.settlement.escrowedNative()) // I2
}

describe('LimitOrderSettlement threats (§10)', function () {
  this.timeout(180000)

  describe('T1 escrow drain through fill', () => {
    async function hookStack() {
      const s = await deployStack()
      const hook = await (await ethers.getContractFactory('LOHookToken')).deploy()
      await createPool(s, hook, s.tokenB)
      return { ...s, hook }
    }

    it('blocks re-entry from a hooked input token during fill, cancel and placement (nonReentrant)', async () => {
      const s = await loadFixture(hookStack)
      const reentrant = await errorSelector('ReentrancyGuardReentrantCall')
      const p = await defaultParams(s, { tokenIn: s.hook.address, minAmountOut: 1 })
      await place(s, p)
      await place(s, p)
      const path = encodePath([s.hook.address, s.tokenB.address])
      // During fill(1), the router's transferFrom runs the hook, which tries cancelOrder(2).
      await s.hook.setHook(s.settlement.address, s.settlement.interface.encodeFunctionData('cancelOrder', [2]))
      await s.settlement.connect(s.keeper).fill(1, E18, path)
      expect(await s.hook.lastHookOk()).to.equal(false)
      expect((await s.hook.lastHookReturn()).slice(0, 10)).to.equal(reentrant)
      expect(await s.settlement.statusOf(2)).to.equal(Status.Open)
      // During cancelOrder(2), the refund transfer runs the hook, which tries fill(2).
      await s.hook.setHook(s.settlement.address, s.settlement.interface.encodeFunctionData('fill', [2, E18, path]))
      await s.settlement.connect(s.trader).cancelOrder(2)
      expect(await s.hook.lastHookOk()).to.equal(false)
      expect((await s.hook.lastHookReturn()).slice(0, 10)).to.equal(reentrant)
      // During placeOrder, the escrow pull runs the hook, which tries cancelOrder(3) of the order being placed.
      await s.hook.setHook(s.settlement.address, s.settlement.interface.encodeFunctionData('cancelOrder', [3]))
      await place(s, p)
      expect(await s.hook.lastHookOk()).to.equal(false)
      expect((await s.hook.lastHookReturn()).slice(0, 10)).to.equal(reentrant)
      expect(await s.settlement.statusOf(3)).to.equal(Status.Open)
      // During fill(1) of a fresh order, the hook tries placeOrder.
      await place(s, p)
      await s.hook.setHook(s.settlement.address, s.settlement.interface.encodeFunctionData('placeOrder', [p]))
      await s.settlement.connect(s.keeper).fill(4, E18, path)
      expect(await s.hook.lastHookOk()).to.equal(false)
      expect((await s.hook.lastHookReturn()).slice(0, 10)).to.equal(reentrant)
      expect(await s.settlement.nextOrderId()).to.equal(5)
      expect(await s.hook.hookCalls()).to.equal(4)
      await escrowIntact(s, s.hook)
    })

    it('a malicious intermediate token can neither re-enter nor pull other orders\' escrow', async () => {
      const s = await loadFixture(hookStack)
      await createPool(s, s.tokenA, s.hook)
      const reentrant = await errorSelector('ReentrancyGuardReentrantCall')
      const p = await defaultParams(s, { minAmountOut: 1 })
      await place(s, p)
      await place(s, p)
      // The only A -> B route in this fixture: A/hook and hook/B pools (there is no A/B pool).
      const path = encodePath([s.tokenA.address, s.hook.address, s.tokenB.address])
      // Re-entry attempt from the intermediate's transfer: a fill of order 2 along the same, working route, so only
      // the reentrancy guard can stop it.
      await s.hook.setHook(s.settlement.address, s.settlement.interface.encodeFunctionData('fill', [2, E18, path]))
      await s.settlement.connect(s.keeper).fill(1, E18, path)
      expect(await s.hook.hookCalls()).to.equal(1)
      expect(await s.hook.lastHookOk()).to.equal(false)
      expect(await s.hook.lastHookReturn()).to.equal(reentrant)
      expect(await s.settlement.statusOf(2)).to.equal(Status.Open)
      // Pull attempt: transferFrom(settlement, attacker) through tokenA; the settlement approved only the router, and
      // only for the swap in progress, so tokenA refuses the hook as a spender with no allowance.
      await s.hook.setHook(s.tokenA.address, s.tokenA.interface.encodeFunctionData('transferFrom', [s.settlement.address, s.stranger.address, 1]))
      await s.settlement.connect(s.keeper).fill(2, E18, path)
      expect(await s.hook.hookCalls()).to.equal(2)
      expect(await s.hook.lastHookOk()).to.equal(false)
      expect(await s.hook.lastHookReturn()).to.equal(s.tokenA.interface.encodeErrorResult('ERC20InsufficientAllowance', [s.hook.address, 0, 1]))
      expect(await s.tokenA.balanceOf(s.stranger.address)).to.equal(0)
      expect(await s.tokenA.allowance(s.settlement.address, s.router.address)).to.equal(0)
      await escrowIntact(s, s.tokenA)
    })

    it('a path through an attacker pool cannot take escrow: forged callbacks are rejected and a bad price reverts', async () => {
      const s = await loadFixture(hookStack)
      await createPool(s, s.tokenA, s.tokenB)
      const p = await defaultParams(s, { minAmountOut: E18.div(2) })
      await place(s, p)
      // A forged swap callback: the router only accepts one from the factory-derived pool of the path's first hop
      // (F7), and rejects anything else in CallbackValidation, whose bare require reverts with no data (unlike the
      // payment's 'STF'). The payer here is a funded victim that approved the router, so the payment itself would
      // succeed: the control below sends the same callback from the real pool and it moves the victim's tokens.
      const victim = s.others[0]
      await s.tokenA.mint(victim.address, E18)
      await s.tokenA.connect(victim).approve(s.router.address, E18)
      const forged = (payer: string) =>
        utils.defaultAbiCoder.encode(['tuple(bytes path, address payer)'], [{ path: encodePath([s.tokenA.address, s.tokenB.address]), payer }])
      const aIsToken0 = s.tokenA.address.toLowerCase() < s.tokenB.address.toLowerCase()
      const [d0, d1] = aIsToken0 ? [E18, 0] : [0, E18] // tokenA owed: an exact-input payment of tokenA
      await expect(s.router.connect(s.stranger).uniswapV3SwapCallback(d0, d1, forged(victim.address))).to.be.revertedWithoutReason()
      await expect(s.router.connect(s.stranger).uniswapV3SwapCallback(d0, d1, forged(s.settlement.address))).to.be.revertedWithoutReason()
      expect(await s.tokenA.balanceOf(victim.address)).to.equal(E18)
      const pool = await s.factory.getPool(s.tokenA.address, s.tokenB.address, 3000)
      await network.provider.send('hardhat_impersonateAccount', [pool])
      await network.provider.send('hardhat_setBalance', [pool, utils.hexValue(E18)])
      await s.router.connect(await ethers.getSigner(pool)).uniswapV3SwapCallback(d0, d1, forged(victim.address))
      await network.provider.send('hardhat_stopImpersonatingAccount', [pool])
      expect(await s.tokenA.balanceOf(victim.address)).to.equal(0) // the control: from the pool, the same call pays
      // An attacker token EVIL with pools at a terrible price: the fill reverts, nothing moves.
      const evil = await (await ethers.getContractFactory('LOTestToken')).deploy('EVIL')
      // Thin attacker pools: whatever the price direction, they cannot deliver req.
      await createPool(s, s.tokenA, evil, { liquidity: 1_000_000 })
      await createPool(s, evil, s.tokenB, { liquidity: 1_000_000 })
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, evil.address, s.tokenB.address])))
        .to.be.revertedWith('Too little received')
      expect(await s.tokenA.balanceOf(s.settlement.address)).to.equal(E18)
      expect(await s.settlement.remainingIn(1)).to.equal(E18)
    })
  })

  describe('hostile-token guards (I1, I4, D3)', () => {
    // A token that burns or mints at a chosen moment reaches each defensive check; every one reverts and nothing moves.
    const BURN = 1
    const MINT = 2

    async function hostileStack() {
      const s = await deployStack()
      const hostile = await (await ethers.getContractFactory('LOHostileToken')).deploy()
      const poolIn = await createPool(s, hostile, s.tokenB) // hostile as tokenIn
      const poolOut = await createPool(s, s.tokenA, hostile) // hostile as tokenOut
      return { ...s, hostile, poolIn, poolOut }
    }
    const pathIn = (s: any) => encodePath([s.hostile.address, s.tokenB.address])
    const pathOut = (s: any) => encodePath([s.tokenA.address, s.hostile.address])

    async function frozen(s: any) {
      return JSON.stringify([
        (await s.hostile.balanceOf(s.settlement.address)).toString(),
        (await s.tokenA.balanceOf(s.settlement.address)).toString(),
        (await s.settlement.escrowedToken(s.hostile.address)).toString(),
        (await s.settlement.escrowedToken(s.tokenA.address)).toString(),
        (await s.settlement.escrowedNative()).toString(),
        (await s.settlement.nextOrderId()).toString(),
      ])
    }

    it('placement: the contract balance shrinking during the pull reverts TransferAmountMismatch', async () => {
      const s = await loadFixture(hostileStack)
      const p = await defaultParams(s, { tokenIn: s.hostile.address, minAmountOut: 1 })
      await place(s, p)
      await s.hostile.mint(s.trader.address, E18)
      await s.hostile.connect(s.trader).approve(s.settlement.address, E18)
      await s.hostile.arm(s.trader.address, BURN, s.settlement.address, E18.mul(2)) // after < before
      const before = await frozen(s)
      await expect(s.settlement.connect(s.trader).placeOrder(p, { value: p.keeperFee }))
        .to.be.revertedWithCustomError(s.settlement, 'TransferAmountMismatch')
      expect(await frozen(s)).to.equal(before)
    })

    it('cancel: the contract balance rising during the refund reverts EscrowViolation', async () => {
      const s = await loadFixture(hostileStack)
      await place(s, await defaultParams(s, { tokenIn: s.hostile.address, minAmountOut: 1 }))
      await s.hostile.arm(s.settlement.address, MINT, s.settlement.address, E18.mul(2)) // a > b
      const before = await frozen(s)
      await expect(s.settlement.connect(s.trader).cancelOrder(1)).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await frozen(s)).to.equal(before)
    })

    it('cancel: an exact debit that leaves less than the remaining escrow reverts EscrowViolation (I1)', async () => {
      const s = await loadFixture(hostileStack)
      const p = await defaultParams(s, { tokenIn: s.hostile.address, minAmountOut: 1 })
      await place(s, p)
      await place(s, p)
      await s.hostile.slash(s.settlement.address, 1) // I1 already broken by one unit
      const before = await frozen(s)
      await expect(s.settlement.connect(s.trader).cancelOrder(1)).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await frozen(s)).to.equal(before)
    })

    it('fill: tokenIn rising during the swap reverts EscrowViolation (I4)', async () => {
      const s = await loadFixture(hostileStack)
      await place(s, await defaultParams(s, { tokenIn: s.hostile.address, minAmountOut: 1 }))
      await s.hostile.arm(s.settlement.address, MINT, s.settlement.address, E18.mul(2)) // aIn > bIn
      const before = await frozen(s)
      await expect(s.settlement.connect(s.keeper).fill(1, E18, pathIn(s))).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await frozen(s)).to.equal(before)
    })

    it('fill: any debit of tokenOut held in escrow reverts EscrowViolation (I4)', async () => {
      const s = await loadFixture(hostileStack)
      await place(s, await defaultParams(s, { tokenOut: s.hostile.address, minAmountOut: 1 }))
      await place(s, await defaultParams(s, { tokenIn: s.hostile.address, minAmountOut: 1 })) // escrow in tokenOut
      await s.hostile.arm(s.poolOut.address, BURN, s.settlement.address, 1) // aOut < bOut
      const before = await frozen(s)
      await expect(s.settlement.connect(s.keeper).fill(1, E18, pathOut(s))).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await frozen(s)).to.equal(before)
    })

    it('fill: an exact debit that leaves tokenIn below its escrow reverts EscrowViolation (I1)', async () => {
      const s = await loadFixture(hostileStack)
      const p = await defaultParams(s, { tokenIn: s.hostile.address, minAmountOut: 1 })
      await place(s, p)
      await place(s, p)
      await s.hostile.slash(s.settlement.address, 1)
      const before = await frozen(s)
      await expect(s.settlement.connect(s.keeper).fill(1, E18, pathIn(s))).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await frozen(s)).to.equal(before)
    })

    it('fill: tokenOut already below its escrow reverts EscrowViolation (I1)', async () => {
      const s = await loadFixture(hostileStack)
      await place(s, await defaultParams(s, { tokenOut: s.hostile.address, minAmountOut: 1 }))
      await place(s, await defaultParams(s, { tokenIn: s.hostile.address, minAmountOut: 1 }))
      await s.hostile.slash(s.settlement.address, 1) // aOut == bOut, but aOut < escrowedToken[tokenOut]
      const before = await frozen(s)
      await expect(s.settlement.connect(s.keeper).fill(1, E18, pathOut(s))).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await frozen(s)).to.equal(before)
    })

    it('fill: the recipient balance falling during the swap reverts InsufficientOutput (D3)', async () => {
      const s = await loadFixture(hostileStack)
      await place(s, await defaultParams(s, { tokenOut: s.hostile.address, minAmountOut: 1 }))
      await s.hostile.mint(s.trader.address, E18.mul(10))
      await s.hostile.arm(s.poolOut.address, BURN, s.trader.address, E18.mul(5)) // aRcpt < bRcpt
      const before = await frozen(s)
      await expect(s.settlement.connect(s.keeper).fill(1, E18, pathOut(s))).to.be.revertedWithCustomError(s.settlement, 'InsufficientOutput')
      expect(await frozen(s)).to.equal(before)
    })
  })

  describe('T2 price manipulation and sandwich', () => {
    it('a fill succeeds only at >= req after the price is pushed toward the limit', async () => {
      const s = await loadFixture(deployStack)
      await createPool(s, s.tokenA, s.tokenB, { liquidity: E18.mul(100) })
      const p = await defaultParams(s, { minAmountOut: E18.mul(95).div(100) })
      await place(s, p)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      await s.tokenA.mint(s.stranger.address, E18.mul(100))
      await s.tokenA.connect(s.stranger).approve(s.router.address, constants.MaxUint256)
      const push = async (amount: BigNumber) =>
        s.router.connect(s.stranger).exactInput({
          path,
          recipient: s.stranger.address,
          deadline: (await latestTimestamp()) + 100,
          amountIn: amount,
          amountOutMinimum: 0,
        })
      const snap = await network.provider.send('evm_snapshot', [])
      // Front-run far past the limit: the fill must revert.
      await push(E18.mul(5))
      await expect(s.settlement.connect(s.keeper).fill(1, E18, path)).to.be.revertedWith('Too little received')
      expect(await s.settlement.remainingIn(1)).to.equal(E18)
      await network.provider.send('evm_revert', [snap])
      // Front-run toward, but not past, the limit: the fill delivers at least req.
      await push(E18.mul(15).div(10))
      const before = await s.tokenB.balanceOf(s.trader.address)
      await s.settlement.connect(s.keeper).fill(1, E18, path)
      expect((await s.tokenB.balanceOf(s.trader.address)).sub(before)).to.be.gte(p.minAmountOut)
    })
  })

  describe('T6 cancel versus fill race', () => {
    async function raceStack() {
      const s = await deployStack()
      await createPool(s, s.tokenA, s.tokenB)
      const p = await defaultParams(s, { amountIn: 1000, minAmountOut: 1, minFillIn: 100, keeperFee: 1000 })
      await place(s, p)
      await place(s, await defaultParams(s, { amountIn: 1000, minAmountOut: 1, keeperFee: 1000 })) // all-or-nothing
      return s
    }

    async function sameBlock(first: () => Promise<any>, second: () => Promise<any>) {
      let a: any, b: any
      await network.provider.send('evm_setAutomine', [false])
      try {
        a = await first()
        b = await second()
        await network.provider.send('evm_mine', [])
      } finally {
        await network.provider.send('evm_setAutomine', [true])
      }
      const ra = await ethers.provider.getTransactionReceipt(a.hash)
      const rb = await ethers.provider.getTransactionReceipt(b.hash)
      expect(ra.blockNumber).to.equal(rb.blockNumber)
      expect(ra.transactionIndex).to.be.lt(rb.transactionIndex)
      return [ra, rb]
    }

    it('a fill mined first honours the limit; the cancel then refunds the remainder, or reverts once filled', async () => {
      const s = await loadFixture(raceStack)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const gas = { gasLimit: 1_000_000 }
      const [f1, c1] = await sameBlock(
        () => s.settlement.connect(s.keeper).fill(1, 400, path, { ...gas, maxPriorityFeePerGas: 3e9, maxFeePerGas: 1e11 }),
        () => s.settlement.connect(s.trader).cancelOrder(1, { ...gas, maxPriorityFeePerGas: 1e9, maxFeePerGas: 1e11 })
      )
      expect(f1.status).to.equal(1)
      expect(c1.status).to.equal(1)
      const cancelled = s.settlement.interface.parseLog(c1.logs.find((l: any) => l.address === s.settlement.address)!)
      expect(cancelled.args.refundedIn).to.equal(600)
      expect(cancelled.args.refundedFee).to.equal(600)
      // All-or-nothing order: the fill takes everything, the cancel reverts OrderNotOpen.
      const [f2, c2] = await sameBlock(
        () => s.settlement.connect(s.keeper).fill(2, 1000, path, { ...gas, maxPriorityFeePerGas: 3e9, maxFeePerGas: 1e11 }),
        () => s.settlement.connect(s.trader).cancelOrder(2, { ...gas, maxPriorityFeePerGas: 1e9, maxFeePerGas: 1e11 })
      )
      expect(f2.status).to.equal(1)
      expect(c2.status).to.equal(0)
      expect(await s.settlement.statusOf(2)).to.equal(Status.Filled)
    })

    it('a cancel mined first wins: the fill reverts and nothing is swapped', async () => {
      const s = await loadFixture(raceStack)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const gas = { gasLimit: 1_000_000 }
      const [c, f] = await sameBlock(
        () => s.settlement.connect(s.trader).cancelOrder(1, { ...gas, maxPriorityFeePerGas: 3e9, maxFeePerGas: 1e11 }),
        () => s.settlement.connect(s.keeper).fill(1, 400, path, { ...gas, maxPriorityFeePerGas: 1e9, maxFeePerGas: 1e11 })
      )
      expect(c.status).to.equal(1)
      expect(f.status).to.equal(0)
      expect(await s.settlement.statusOf(1)).to.equal(Status.Cancelled)
      await expect(s.settlement.connect(s.keeper).fill(1, 400, path)).to.be.revertedWithCustomError(s.settlement, 'OrderNotOpen')
    })
  })

  describe('T9 fee-on-transfer and sender-charging tokens', () => {
    it('an outgoing sender charge on one order reverts its cancel and fill (EscrowViolation); the other order is intact', async () => {
      const s = await loadFixture(deployStack)
      const stx = await (await ethers.getContractFactory('LOSenderTaxToken')).deploy()
      await createPool(s, stx, s.tokenB)
      const p = await defaultParams(s, { tokenIn: stx.address, minAmountOut: 1 })
      await place(s, p)
      await place(s, p, s.others[0])
      await stx.setTax(s.settlement.address, 1) // starts charging the settlement 1 wei extra per outgoing transfer
      await expect(s.settlement.connect(s.trader).cancelOrder(1)).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([stx.address, s.tokenB.address])))
        .to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await stx.balanceOf(s.settlement.address)).to.equal(E18.mul(2))
      expect(await s.settlement.escrowedToken(stx.address)).to.equal(E18.mul(2))
      expect(await s.settlement.remainingIn(2)).to.equal(E18)
      expect(await s.settlement.statusOf(1)).to.equal(Status.Open)
    })

    it('a token that starts taxing the owner\'s receipt after placement still cancels: exact settlement debit, reduced owner credit, neighbour intact (§5.5)', async () => {
      const s = await loadFixture(deployStack)
      const fot = await (await ethers.getContractFactory('LOFeeOnTransferToken')).deploy(0)
      await fot.configure(0, false) // no tax at placement
      const p = await defaultParams(s, { tokenIn: fot.address, minAmountOut: 1 })
      const id = await place(s, p)
      const neighbour = await place(s, p, s.others[0])
      await fot.configure(100, false)
      await fot.setTaxedTo(s.trader.address, true) // from now on, 1% of every transfer to the owner is burned
      const settlementBefore = await fot.balanceOf(s.settlement.address)
      const ownerBefore = await fot.balanceOf(s.trader.address)
      await expect(s.settlement.connect(s.trader).cancelOrder(id))
        .to.emit(s.settlement, 'OrderCancelled')
        .withArgs(id, s.trader.address, E18, p.keeperFee, false)
      expect(settlementBefore.sub(await fot.balanceOf(s.settlement.address)), 'exact settlement debit').to.equal(E18)
      expect((await fot.balanceOf(s.trader.address)).sub(ownerBefore), 'owner credit after the 1% tax').to.equal(E18.sub(E18.div(100)))
      expect(await s.settlement.statusOf(id)).to.equal(Status.Cancelled)
      expect(await s.settlement.escrowedToken(fot.address)).to.equal(E18)
      expect(await fot.balanceOf(s.settlement.address)).to.equal(E18)
      expect(await s.settlement.remainingIn(neighbour)).to.equal(E18)
      expect(await s.settlement.statusOf(neighbour)).to.equal(Status.Open)
    })

    async function taxedIntermediate() {
      const s = await deployStack()
      const x = await (await ethers.getContractFactory('LOFeeOnTransferToken')).deploy(0)
      await x.configure(0, false)
      const poolAX = await createPool(s, s.tokenA, x)
      await createPool(s, x, s.tokenB)
      await x.configure(100, false) // 1% on taxed routes only
      await x.mint(s.router.address, E18.mul(10)) // pre-seeded router balance of the intermediate
      return { ...s, x, poolAX }
    }

    it('taxed pool-to-router delivery of an intermediate reverts EscrowViolation (router holding drops)', async () => {
      const s = await loadFixture(taxedIntermediate)
      await s.x.setTaxedFrom(s.poolAX.address, true)
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      const routerX = await s.x.balanceOf(s.router.address)
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, s.x.address, s.tokenB.address])))
        .to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await s.x.balanceOf(s.router.address)).to.equal(routerX)
      expect(await s.settlement.remainingIn(1)).to.equal(E18)
    })

    it('taxed router-to-pool payment too: the next pool\'s IIA payment check reverts first', async () => {
      const s = await loadFixture(taxedIntermediate)
      await s.x.setTaxedFrom(s.poolAX.address, true)
      await s.x.setTaxedFrom(s.router.address, true)
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, s.x.address, s.tokenB.address])))
        .to.be.revertedWith('IIA')
    })
  })

  describe('T12 blocklisted recipient or owner', () => {
    it('a blocked recipient makes fills revert while the owner can still cancel; a blocked owner cannot be refunded until unblocked', async () => {
      const s = await loadFixture(deployStack)
      const blk = await (await ethers.getContractFactory('LOBlocklistToken')).deploy()
      await createPool(s, s.tokenA, blk)
      await createPool(s, blk, s.tokenB)
      // Blocked recipient of tokenOut.
      await place(s, await defaultParams(s, { tokenOut: blk.address, minAmountOut: 1 }))
      // Control: unblocked, the same fill on the same route succeeds.
      const control = await network.provider.send('evm_snapshot', [])
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, blk.address]))).to.emit(s.settlement, 'OrderFilled')
      await network.provider.send('evm_revert', [control])
      // Blocked: the pool's transfer of tokenOut to the recipient fails (the pool's TransferHelper reports 'TF').
      await blk.setBlocked(s.trader.address, true)
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, blk.address]))).to.be.revertedWith('TF')
      await s.settlement.connect(s.trader).cancelOrder(1)
      expect(await s.tokenA.balanceOf(s.trader.address)).to.equal(E18)
      // Blocked owner of tokenIn.
      await blk.setBlocked(s.trader.address, false)
      await place(s, await defaultParams(s, { tokenIn: blk.address, minAmountOut: 1 }))
      await blk.setBlocked(s.trader.address, true)
      await expect(s.settlement.connect(s.trader).cancelOrder(2)).to.be.revertedWith('blocked')
      expect(await s.settlement.statusOf(2)).to.equal(Status.Open)
      await blk.setBlocked(s.trader.address, false)
      await s.settlement.connect(s.trader).cancelOrder(2)
      expect(await blk.balanceOf(s.trader.address)).to.equal(E18)
    })
  })

  describe('T18 stray VC in the router (settlement side)', () => {
    async function wvcStack() {
      const s = await deployStack()
      await createPool(s, s.tokenA, s.wvc)
      await createPool(s, s.wvc, s.tokenC)
      return s
    }

    it('VC in the router does not block a fill through WVC as an intermediate, and proceeds are unchanged', async () => {
      const s = await loadFixture(wvcStack)
      const p = await defaultParams(s, { tokenOut: s.tokenC.address, minAmountOut: 1 })
      await place(s, p)
      const path = encodePath([s.tokenA.address, s.wvc.address, s.tokenC.address])
      const snap = await network.provider.send('evm_snapshot', [])
      let before = await s.tokenC.balanceOf(s.trader.address)
      await s.settlement.connect(s.keeper).fill(1, E18, path)
      const clean = (await s.tokenC.balanceOf(s.trader.address)).sub(before)
      await network.provider.send('evm_revert', [snap])
      await network.provider.send('hardhat_setBalance', [s.router.address, utils.hexValue(E18.mul(5))])
      before = await s.tokenC.balanceOf(s.trader.address)
      await s.settlement.connect(s.keeper).fill(1, E18, path)
      expect((await s.tokenC.balanceOf(s.trader.address)).sub(before)).to.equal(clean)
      // The router paid the WVC hop from its VC and kept the hop's WVC instead: the sum is unchanged.
      expect((await s.wvc.balanceOf(s.router.address)).add(await ethers.provider.getBalance(s.router.address))).to.equal(E18.mul(5))
    })

    it('a WVC-input plain fill reverts EscrowViolation with VC in the router, and succeeds after refundETH() in one transaction', async () => {
      const s = await loadFixture(wvcStack)
      const p = await defaultParams(s, { tokenIn: s.wvc.address, tokenOut: s.tokenA.address, nativeIn: true, minAmountOut: 1 })
      await place(s, p)
      const path = encodePath([s.wvc.address, s.tokenA.address])
      await network.provider.send('hardhat_setBalance', [s.router.address, utils.hexValue(E18.mul(2))])
      await expect(s.settlement.connect(s.keeper).fill(1, E18, path)).to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await s.wvc.balanceOf(s.settlement.address)).to.equal(E18)
      const helper = await (await ethers.getContractFactory('LOAtomicRefundFill')).deploy(s.router.address, s.settlement.address)
      const call = s.settlement.interface.encodeFunctionData('fill', [1, E18, path])
      const before = await ethers.provider.getBalance(s.others[3].address)
      await expect(helper.connect(s.keeper).refundAndFill(call, s.others[3].address)).to.emit(s.settlement, 'OrderFilled')
      expect(await s.settlement.statusOf(1)).to.equal(Status.Filled)
      // The helper forwarded the router's 2 VC and the keeper fee.
      expect((await ethers.provider.getBalance(s.others[3].address)).sub(before)).to.equal(E18.mul(2).add(p.keeperFee))
    })
  })

  describe('T19 hostile fee manager on the fee path', () => {
    it('a reverting fee manager blocks fills on that pool but cancel still works', async () => {
      const s = await loadFixture(deployStack)
      const bad = await (await ethers.getContractFactory('LORevertingFeeManager')).deploy()
      // Minting liquidity does not call the fee manager, so the pool exists and holds liquidity; swaps revert.
      const pool = await createPool(s, s.tokenA, s.tokenB, { feeManager: bad.address, liquidity: E18.mul(100) })
      expect(await pool.liquidity()).to.be.gt(0)
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, s.tokenB.address])))
        .to.be.revertedWith('fee manager down')
      await expect(s.settlement.connect(s.trader).cancelOrder(1)).to.emit(s.settlement, 'OrderCancelled')
      expect(await s.tokenA.balanceOf(s.trader.address)).to.equal(E18)
    })

    it('a re-entrant fee manager cannot re-enter the settlement mid-swap; nothing else moves', async () => {
      const s = await loadFixture(deployStack)
      const fm = await (await ethers.getContractFactory('LOReentrantFeeManager')).deploy()
      await createPool(s, s.tokenA, s.tokenB, { feeManager: fm.address })
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      await fm.arm(s.settlement.address, s.settlement.interface.encodeFunctionData('cancelOrder', [2]))
      await s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, s.tokenB.address]))
      expect(await fm.attempted()).to.equal(true)
      expect(await fm.lastOk()).to.equal(false)
      expect((await fm.lastReturn()).slice(0, 10)).to.equal(await errorSelector('ReentrancyGuardReentrantCall'))
      expect(await s.settlement.statusOf(2)).to.equal(Status.Open)
      expect(await s.tokenA.balanceOf(s.settlement.address)).to.equal(E18)
      await escrowIntact(s, s.tokenA)
    })
  })

  describe('price limit on a later hop (§11)', () => {
    it('a two-hop fill whose second hop hits its price limit reverts EscrowViolation instead of stranding tokens in the router', async () => {
      const s = await loadFixture(deployStack)
      await createPool(s, s.tokenA, s.tokenB)
      // B/C has only a thin, narrow range of liquidity: hop 2 runs out of it and stops at its price limit.
      await createPool(s, s.tokenB, s.tokenC, { liquidity: E18.div(1000), tickLower: -120, tickUpper: 120 })
      await place(s, await defaultParams(s, { tokenOut: s.tokenC.address, minAmountOut: 1 }))
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, s.tokenB.address, s.tokenC.address])))
        .to.be.revertedWithCustomError(s.settlement, 'EscrowViolation')
      expect(await s.tokenB.balanceOf(s.router.address)).to.equal(0)
      expect(await s.settlement.remainingIn(1)).to.equal(E18)
    })
  })

  describe('D11 forwarded fills and tx.origin discounts (§6)', () => {
    async function discountStack() {
      const s = await deployStack()
      const disc = await (await ethers.getContractFactory('LOTxOriginDiscount')).deploy()
      await createPool(s, s.tokenA, s.tokenB, { feeManager: disc.address, liquidity: E18.mul(100) })
      const forwarder = await (await ethers.getContractFactory('LOActor')).deploy()
      return { ...s, disc, forwarder }
    }

    it('a forwarded fill pays the fee to the forwarding contract while the discount keys on the sending EOA', async () => {
      const s = await loadFixture(discountStack)
      const p = await defaultParams(s, { minAmountOut: 1 })
      await place(s, p)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const call = s.settlement.interface.encodeFunctionData('fill', [1, E18, path])
      await s.disc.setDiscounted(s.keeper.address, true)
      const outFrom = async (eoa: any) => {
        const snap = await network.provider.send('evm_snapshot', [])
        const before = await s.tokenB.balanceOf(s.trader.address)
        const fwdBefore = await ethers.provider.getBalance(s.forwarder.address)
        const tx = await s.forwarder.connect(eoa).exec(s.settlement.address, call)
        await expect(tx).to.emit(s.settlement, 'OrderFilled').withArgs(1, s.forwarder.address, E18, (x: any) => true, p.keeperFee, 0)
        const out = (await s.tokenB.balanceOf(s.trader.address)).sub(before)
        const fee = (await ethers.provider.getBalance(s.forwarder.address)).sub(fwdBefore)
        await network.provider.send('evm_revert', [snap])
        return { out, fee }
      }
      const discounted = await outFrom(s.keeper)
      const plain = await outFrom(s.stranger)
      expect(discounted.fee).to.equal(p.keeperFee) // fee to msg.sender, the forwarder
      expect(plain.fee).to.equal(p.keeperFee)
      expect(discounted.out).to.be.gt(plain.out) // the discount followed tx.origin and went to the trader
    })

    it('a self-fill keeps the trader\'s own discount; a keeper fill does not (discount follows tx.origin, F2)', async () => {
      const s = await loadFixture(discountStack)
      const p = await defaultParams(s, { minAmountOut: 1 })
      await place(s, p)
      await s.disc.setDiscounted(s.trader.address, true)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const fillBy = async (who: any) => {
        const snap = await network.provider.send('evm_snapshot', [])
        const before = await s.tokenB.balanceOf(s.trader.address)
        await expect(s.settlement.connect(who).fill(1, E18, path)).to.emit(s.settlement, 'OrderFilled').withArgs(1, who.address, E18, (x: any) => true, p.keeperFee, 0)
        const out = (await s.tokenB.balanceOf(s.trader.address)).sub(before)
        await network.provider.send('evm_revert', [snap])
        return out
      }
      expect(await fillBy(s.trader)).to.be.gt(await fillBy(s.keeper))
    })
  })
})
