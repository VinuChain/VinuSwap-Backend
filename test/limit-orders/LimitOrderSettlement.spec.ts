// Unit tests for LimitOrderSettlement against the spec (docs/limit-orders/limit-order-settlement.md).
// Section numbers (§) and rule ids (I1-I6, T1-T19) point into the spec.
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers'
import { anyUint } from '@nomicfoundation/hardhat-chai-matchers/withArgs'
import { BigNumber, Contract, constants, utils } from 'ethers'
import {
  DAY,
  E18,
  MAX_LIFETIME,
  U128_MAX,
  Stack,
  createPool,
  defaultParams,
  deploySettlement,
  deployStack,
  encodePath,
  increaseTime,
  latestTimestamp,
  place,
} from './shared/fixture'

const Status = { None: 0, Open: 1, Filled: 2, Cancelled: 3, Expired: 4 }

async function stackWithPools(): Promise<Stack & { poolAB: Contract; poolBC: Contract; poolAW: Contract; poolCW: Contract }> {
  const s = await deployStack()
  const poolAB = await createPool(s, s.tokenA, s.tokenB)
  const poolBC = await createPool(s, s.tokenB, s.tokenC)
  const poolAW = await createPool(s, s.tokenA, s.wvc)
  const poolCW = await createPool(s, s.tokenC, s.wvc)
  return { ...s, poolAB, poolBC, poolAW, poolCW }
}

async function nextTimestamp(ts: number) {
  await network.provider.send('evm_setNextBlockTimestamp', [ts])
}

describe('LimitOrderSettlement', function () {
  this.timeout(120000)

  describe('constructor (§5.1)', () => {
    it('reverts RouterMismatch when the router WETH9() or factory() differs', async () => {
      const s = await loadFixture(deployStack)
      const Stub = await ethers.getContractFactory('LORouterStub')
      const Settlement = await ethers.getContractFactory('LimitOrderSettlement')
      const wrongWvc = await Stub.deploy(s.tokenA.address, s.factory.address)
      await expect(Settlement.deploy(wrongWvc.address, s.wvc.address, s.factory.address, s.owner.address))
        .to.be.revertedWithCustomError(Settlement, 'RouterMismatch')
      const wrongFactory = await Stub.deploy(s.wvc.address, s.tokenA.address)
      await expect(Settlement.deploy(wrongFactory.address, s.wvc.address, s.factory.address, s.owner.address))
        .to.be.revertedWithCustomError(Settlement, 'RouterMismatch')
      // The real router's wiring passes, and the stub passes when both getters match.
      const matching = await Stub.deploy(s.wvc.address, s.factory.address)
      await expect(Settlement.deploy(matching.address, s.wvc.address, s.factory.address, s.owner.address)).to.not.be.reverted
    })

    it('rejects a zero initial owner (OpenZeppelin OwnableInvalidOwner)', async () => {
      const s = await loadFixture(deployStack)
      const Settlement = await ethers.getContractFactory('LimitOrderSettlement')
      await expect(Settlement.deploy(s.router.address, s.wvc.address, s.factory.address, constants.AddressZero))
        .to.be.revertedWithCustomError(Settlement, 'OwnableInvalidOwner')
    })

    it('starts paused, records immutables and DEPLOY_BLOCK, and owner is initialOwner', async () => {
      const s = await loadFixture(deployStack)
      const c = await deploySettlement(s.router.address, s.wvc.address, s.factory.address, s.owner)
      const receipt = await c.deployTransaction.wait()
      expect(await c.paused()).to.equal(true)
      expect(await c.owner()).to.equal(s.owner.address)
      expect(await c.pendingOwner()).to.equal(constants.AddressZero)
      expect(await c.ROUTER()).to.equal(s.router.address)
      expect(await c.WVC()).to.equal(s.wvc.address)
      expect(await c.FACTORY()).to.equal(s.factory.address)
      expect(await c.DEPLOY_BLOCK()).to.equal(receipt.blockNumber)
      expect(await c.MAX_LIFETIME()).to.equal(MAX_LIFETIME)
      expect(await c.MAX_HOPS()).to.equal(3)
      expect(await c.nextOrderId()).to.equal(1)
      expect(await c.escrowedNative()).to.equal(0)
      await expect(c.deployTransaction).to.emit(c, 'Paused').withArgs(s.owner.address)
    })
  })

  describe('placeOrder admission (§4, §5.3)', () => {
    it('rejects every bad token (InvalidToken)', async () => {
      const s = await loadFixture(deployStack)
      const c = s.settlement.connect(s.trader)
      const fee = { value: utils.parseEther('0.03') }
      for (const o of [
        { tokenIn: constants.AddressZero },
        { tokenOut: constants.AddressZero },
        { tokenOut: s.tokenA.address }, // tokenIn == tokenOut
        { tokenIn: s.stranger.address }, // no code
        { tokenOut: s.stranger.address },
      ]) {
        await expect(c.placeOrder(await defaultParams(s, o), fee)).to.be.revertedWithCustomError(c, 'InvalidToken')
      }
    })

    it('rejects a zero, self or router recipient (InvalidRecipient)', async () => {
      const s = await loadFixture(deployStack)
      const c = s.settlement.connect(s.trader)
      for (const recipient of [constants.AddressZero, s.settlement.address, s.router.address]) {
        await expect(c.placeOrder(await defaultParams(s, { recipient }), { value: utils.parseEther('0.03') }))
          .to.be.revertedWithCustomError(c, 'InvalidRecipient')
      }
    })

    it('rejects zero amounts and minFillIn > amountIn (InvalidAmount); minFillIn == amountIn is allowed', async () => {
      const s = await loadFixture(deployStack)
      const c = s.settlement.connect(s.trader)
      const value = { value: utils.parseEther('0.03') }
      for (const o of [{ amountIn: 0 }, { minAmountOut: 0 }, { minFillIn: E18.add(1) }]) {
        await expect(c.placeOrder(await defaultParams(s, o), value)).to.be.revertedWithCustomError(c, 'InvalidAmount')
      }
      await place(s, await defaultParams(s, { minFillIn: E18 }))
    })

    it('enforces now < deadline <= now + MAX_LIFETIME (InvalidDeadline)', async () => {
      const s = await loadFixture(deployStack)
      const c = s.settlement.connect(s.trader)
      const value = { value: utils.parseEther('0.03') }
      await s.tokenA.mint(s.trader.address, E18.mul(10))
      await s.tokenA.connect(s.trader).approve(c.address, constants.MaxUint256)
      let t = (await latestTimestamp()) + 100
      await nextTimestamp(t)
      await expect(c.placeOrder(await defaultParams(s, { deadline: t }), value)).to.be.revertedWithCustomError(c, 'InvalidDeadline')
      t += 10
      await nextTimestamp(t)
      await expect(c.placeOrder(await defaultParams(s, { deadline: t - 1 }), value)).to.be.revertedWithCustomError(c, 'InvalidDeadline')
      t += 10
      await nextTimestamp(t)
      await expect(c.placeOrder(await defaultParams(s, { deadline: t + MAX_LIFETIME + 1 }), value))
        .to.be.revertedWithCustomError(c, 'InvalidDeadline')
      t += 10
      await nextTimestamp(t)
      await expect(c.placeOrder(await defaultParams(s, { deadline: t + MAX_LIFETIME }), value)).to.emit(c, 'OrderPlaced')
      t += 10
      await nextTimestamp(t)
      await expect(c.placeOrder(await defaultParams(s, { deadline: t + 1 }), value)).to.emit(c, 'OrderPlaced')
    })

    it('enforces msg.value and WVC for native input (InvalidNativeValue)', async () => {
      const s = await loadFixture(deployStack)
      const c = s.settlement.connect(s.trader)
      const fee = utils.parseEther('0.03')
      await s.tokenA.mint(s.trader.address, E18)
      await s.tokenA.connect(s.trader).approve(c.address, E18)
      // ERC-20 input: msg.value must equal keeperFee exactly.
      await expect(c.placeOrder(await defaultParams(s), { value: fee.add(1) })).to.be.revertedWithCustomError(c, 'InvalidNativeValue')
      await expect(c.placeOrder(await defaultParams(s), { value: fee.sub(1) })).to.be.revertedWithCustomError(c, 'InvalidNativeValue')
      // nativeIn: tokenIn must be WVC and msg.value == amountIn + keeperFee.
      await expect(c.placeOrder(await defaultParams(s, { nativeIn: true }), { value: E18.add(fee) }))
        .to.be.revertedWithCustomError(c, 'InvalidNativeValue')
      const native = await defaultParams(s, { tokenIn: s.wvc.address, nativeIn: true })
      await expect(c.placeOrder(native, { value: E18.add(fee).sub(1) })).to.be.revertedWithCustomError(c, 'InvalidNativeValue')
      await expect(c.placeOrder(native, { value: E18.add(fee).add(1) })).to.be.revertedWithCustomError(c, 'InvalidNativeValue')
      await expect(c.placeOrder(native, { value: fee })).to.be.revertedWithCustomError(c, 'InvalidNativeValue')
      await expect(c.placeOrder(native, { value: E18.add(fee) })).to.emit(c, 'OrderPlaced')
    })

    it('rejects a token that delivers less than amountIn (TransferAmountMismatch, T9)', async () => {
      const s = await loadFixture(deployStack)
      const fot = await (await ethers.getContractFactory('LOFeeOnTransferToken')).deploy(100) // 1%
      const params = await defaultParams(s, { tokenIn: fot.address })
      await fot.mint(s.trader.address, E18)
      await fot.connect(s.trader).approve(s.settlement.address, E18)
      await expect(s.settlement.connect(s.trader).placeOrder(params, { value: params.keeperFee }))
        .to.be.revertedWithCustomError(s.settlement, 'TransferAmountMismatch')
    })

    it('reverts while paused (EnforcedPause)', async () => {
      const s = await loadFixture(deployStack)
      await s.settlement.connect(s.owner).pause()
      const params = await defaultParams(s)
      await expect(place(s, params)).to.be.revertedWithCustomError(s.settlement, 'EnforcedPause')
    })

    it('stores the order, escrows exactly amountIn and the fee, consumes the exact approval and emits OrderPlaced', async () => {
      const s = await loadFixture(deployStack)
      const params = await defaultParams(s, { minFillIn: E18.div(4) })
      const c = s.settlement
      await s.tokenA.mint(s.trader.address, E18)
      await s.tokenA.connect(s.trader).approve(c.address, params.amountIn)
      const vcBefore = await ethers.provider.getBalance(c.address)
      await expect(c.connect(s.trader).placeOrder(params, { value: params.keeperFee }))
        .to.emit(c, 'OrderPlaced')
        .withArgs(1, s.trader.address, params.tokenIn, params.tokenOut, params.recipient, params.amountIn,
          params.minAmountOut, params.minFillIn, params.keeperFee, params.deadline, false)
      const o = await c.getOrder(1)
      expect(o.owner).to.equal(s.trader.address)
      expect(o.status).to.equal(Status.Open)
      expect(o.amountIn).to.equal(params.amountIn)
      expect(o.filledIn).to.equal(0)
      expect(o.keeperFee).to.equal(params.keeperFee)
      expect(o.keeperFeePaid).to.equal(0)
      expect(o.recipient).to.equal(params.recipient)
      expect(o.deadline).to.equal(params.deadline)
      expect(await c.nextOrderId()).to.equal(2)
      expect(await c.escrowedToken(s.tokenA.address)).to.equal(params.amountIn)
      expect(await c.escrowedNative()).to.equal(params.keeperFee)
      expect(await s.tokenA.balanceOf(c.address)).to.equal(params.amountIn)
      expect((await ethers.provider.getBalance(c.address)).sub(vcBefore)).to.equal(params.keeperFee)
      expect(await s.tokenA.allowance(s.trader.address, c.address)).to.equal(0)
    })

    it('wraps native input into WVC and escrows the fee as VC', async () => {
      const s = await loadFixture(deployStack)
      const params = await defaultParams(s, { tokenIn: s.wvc.address, nativeIn: true })
      await place(s, params)
      expect(await s.wvc.balanceOf(s.settlement.address)).to.equal(params.amountIn)
      expect(await ethers.provider.getBalance(s.settlement.address)).to.equal(params.keeperFee)
      expect(await s.settlement.escrowedToken(s.wvc.address)).to.equal(params.amountIn)
      expect((await s.settlement.getOrder(1)).nativeIn).to.equal(true)
    })

    it('computes amountIn + keeperFee in uint256 at type(uint128).max (§4 arithmetic width)', async () => {
      const s = await loadFixture(deployStack)
      const value = U128_MAX.mul(2)
      await network.provider.send('hardhat_setBalance', [s.trader.address, utils.hexValue(value.add(E18.mul(10)))])
      const params = await defaultParams(s, {
        tokenIn: s.wvc.address,
        nativeIn: true,
        amountIn: U128_MAX,
        keeperFee: U128_MAX,
        minAmountOut: U128_MAX,
      })
      await expect(s.settlement.connect(s.trader).placeOrder(params, { value })).to.emit(s.settlement, 'OrderPlaced')
      expect(await s.settlement.escrowedNative()).to.equal(U128_MAX)
      expect(await s.settlement.escrowedToken(s.wvc.address)).to.equal(U128_MAX)
      // The combined cancel payout uint256(refundIn) + refundFee = 2^129 - 2 VC, in one payout.
      const before = await ethers.provider.getBalance(s.trader.address)
      const tx = await s.settlement.connect(s.trader).cancelOrder(1)
      const r = await tx.wait()
      const gas = r.gasUsed.mul(r.effectiveGasPrice)
      expect((await ethers.provider.getBalance(s.trader.address)).sub(before).add(gas)).to.equal(value)
      await expect(tx).to.emit(s.settlement, 'OrderCancelled').withArgs(1, s.trader.address, U128_MAX, U128_MAX, false)
    })
  })

  describe('fill (§5.4)', () => {
    it('fills a single-hop order: output to the recipient, fee in VC to the filler, escrow released', async () => {
      const s = await loadFixture(stackWithPools)
      const params = await defaultParams(s, { minAmountOut: E18.div(2) })
      await place(s, params)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const req = await s.settlement.requiredOut(1, params.amountIn)
      const fee = await s.settlement.feeFor(1, params.amountIn)
      expect(req).to.equal(E18.div(2))
      expect(fee).to.equal(params.keeperFee)
      const rcptBefore = await s.tokenB.balanceOf(s.trader.address)
      const keeperBefore = await ethers.provider.getBalance(s.keeper.address)
      const tx = await s.settlement.connect(s.keeper).fill(1, params.amountIn, path)
      const r = await tx.wait()
      const amountOut = (await s.tokenB.balanceOf(s.trader.address)).sub(rcptBefore)
      expect(amountOut).to.be.gte(req)
      await expect(tx).to.emit(s.settlement, 'OrderFilled').withArgs(1, s.keeper.address, params.amountIn, amountOut, fee, 0)
      const keeperAfter = await ethers.provider.getBalance(s.keeper.address)
      expect(keeperAfter.sub(keeperBefore).add(r.gasUsed.mul(r.effectiveGasPrice))).to.equal(fee)
      const o = await s.settlement.getOrder(1)
      expect(o.status).to.equal(Status.Filled)
      expect(o.filledIn).to.equal(params.amountIn)
      expect(o.keeperFeePaid).to.equal(params.keeperFee)
      expect(await s.settlement.escrowedToken(s.tokenA.address)).to.equal(0)
      expect(await s.settlement.escrowedNative()).to.equal(0)
      expect(await s.tokenA.balanceOf(s.settlement.address)).to.equal(0)
      expect(await s.tokenA.allowance(s.settlement.address, s.router.address)).to.equal(0) // approval reset
      expect(await s.settlement.statusOf(1)).to.equal(Status.Filled)
    })

    it('fills through two and three hops, leaving the router with nothing', async () => {
      const s = await loadFixture(stackWithPools)
      const p2 = await defaultParams(s, { tokenOut: s.tokenC.address, minAmountOut: E18.div(2) })
      await place(s, p2)
      await s.settlement.connect(s.keeper).fill(1, p2.amountIn, encodePath([s.tokenA.address, s.tokenB.address, s.tokenC.address]))
      expect(await s.settlement.statusOf(1)).to.equal(Status.Filled)
      const p3 = await defaultParams(s, { tokenOut: s.tokenC.address, minAmountOut: E18.div(2) })
      await place(s, p3)
      // A -> WVC -> C -> B ... must end in tokenOut, so use A -> WVC -> C via two hops, and A -> B -> C -> WVC for three.
      const p4 = await defaultParams(s, { tokenOut: s.wvc.address, minAmountOut: E18.div(2) })
      await place(s, p4)
      await s.settlement.connect(s.keeper).fill(2, p3.amountIn, encodePath([s.tokenA.address, s.wvc.address, s.tokenC.address]))
      await s.settlement
        .connect(s.keeper)
        .fill(3, p4.amountIn, encodePath([s.tokenA.address, s.tokenB.address, s.tokenC.address, s.wvc.address]))
      expect(await s.settlement.statusOf(2)).to.equal(Status.Filled)
      expect(await s.settlement.statusOf(3)).to.equal(Status.Filled)
      for (const t of [s.tokenA, s.tokenB, s.tokenC, s.wvc]) expect(await t.balanceOf(s.router.address)).to.equal(0)
      expect(await ethers.provider.getBalance(s.router.address)).to.equal(0)
    })

    it('rejects unknown, filled, cancelled and expired orders in the spec order', async () => {
      const s = await loadFixture(stackWithPools)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const c = s.settlement.connect(s.keeper)
      await expect(c.fill(0, 1, path)).to.be.revertedWithCustomError(c, 'UnknownOrder')
      await expect(c.fill(1, 1, path)).to.be.revertedWithCustomError(c, 'UnknownOrder')
      const params = await defaultParams(s, { minAmountOut: 1 })
      await place(s, params)
      await place(s, params)
      await c.fill(1, params.amountIn, path)
      await expect(c.fill(1, params.amountIn, path)).to.be.revertedWithCustomError(c, 'OrderNotOpen')
      await s.settlement.connect(s.trader).cancelOrder(2)
      await expect(c.fill(2, params.amountIn, path)).to.be.revertedWithCustomError(c, 'OrderNotOpen')
      // Fills are allowed while block.timestamp <= deadline.
      const p3 = await defaultParams(s, { minAmountOut: 1 })
      await place(s, p3)
      await place(s, p3)
      await nextTimestamp(Number(p3.deadline))
      await c.fill(3, p3.amountIn, path)
      await expect(c.fill(4, p3.amountIn, path)).to.be.revertedWithCustomError(c, 'OrderExpired')
    })

    it('enforces all-or-nothing, minFillIn, no dust and the final remainder (InvalidFillAmount)', async () => {
      const s = await loadFixture(stackWithPools)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const c = s.settlement.connect(s.keeper)
      // All-or-nothing: only the whole remainder.
      await place(s, await defaultParams(s, { amountIn: 100, minAmountOut: 1, keeperFee: 0 }))
      for (const f of [0, 1, 50, 99, 101]) await expect(c.fill(1, f, path)).to.be.revertedWithCustomError(c, 'InvalidFillAmount')
      await c.fill(1, 100, path)
      // Partial with minFillIn 30 over 100.
      await place(s, await defaultParams(s, { amountIn: 100, minAmountOut: 1, minFillIn: 30, keeperFee: 0 }))
      for (const f of [0, 29, 71, 80, 101]) await expect(c.fill(2, f, path)).to.be.revertedWithCustomError(c, 'InvalidFillAmount')
      await c.fill(2, 40, path) // leaves 60
      await expect(c.fill(2, 31, path)).to.be.revertedWithCustomError(c, 'InvalidFillAmount') // would leave 29
      await c.fill(2, 30, path) // leaves 30 == minFillIn
      await expect(c.fill(2, 29, path)).to.be.revertedWithCustomError(c, 'InvalidFillAmount')
      await expect(c.fill(2, 31, path)).to.be.revertedWithCustomError(c, 'InvalidFillAmount')
      await c.fill(2, 30, path) // final remainder equals minFillIn
      expect(await s.settlement.statusOf(2)).to.equal(Status.Filled)
    })

    it('pays a pro-rata fee rounded down and the unpaid remainder on the final fill', async () => {
      const s = await loadFixture(stackWithPools)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const params = await defaultParams(s, { amountIn: 1000, minAmountOut: 7, minFillIn: 300, keeperFee: 1001 })
      await place(s, params)
      const c = s.settlement.connect(s.keeper)
      // fillIn 333: req = ceil(7*333/1000) = 3, fee = floor(1001*333/1000) = 333
      expect(await s.settlement.requiredOut(1, 333)).to.equal(3)
      expect(await s.settlement.feeFor(1, 333)).to.equal(333)
      await expect(c.fill(1, 333, path)).to.emit(s.settlement, 'OrderFilled').withArgs(1, s.keeper.address, 333, anyUint, 333, 667)
      expect((await s.settlement.getOrder(1)).keeperFeePaid).to.equal(333)
      expect(await s.settlement.remainingIn(1)).to.equal(667)
      expect(await s.settlement.statusOf(1)).to.equal(Status.Open)
      // final: the unpaid remainder, 1001 - 333 = 668
      expect(await s.settlement.feeFor(1, 667)).to.equal(668)
      await expect(c.fill(1, 667, path)).to.emit(s.settlement, 'OrderFilled').withArgs(1, s.keeper.address, 667, anyUint, 668, 0)
      expect((await s.settlement.getOrder(1)).keeperFeePaid).to.equal(1001)
      expect(await s.settlement.escrowedNative()).to.equal(0)
    })

    it('rejects malformed paths and wrong end tokens (InvalidPath)', async () => {
      const s = await loadFixture(stackWithPools)
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      const c = s.settlement.connect(s.keeper)
      const A = s.tokenA.address
      const B = s.tokenB.address
      const C = s.tokenC.address
      const good = encodePath([A, B])
      const bad = [
        '0x',
        A.toLowerCase(), // 20 bytes, zero hops
        good.slice(0, good.length - 2), // 42 bytes
        good + '00', // 44 bytes
        encodePath([B, B]), // wrong first token
        encodePath([A, C]), // wrong last token
        encodePath([A, C, A, C, B]), // four hops > MAX_HOPS
      ]
      for (const p of bad) await expect(c.fill(1, E18, p)).to.be.revertedWithCustomError(c, 'InvalidPath')
    })

    it('reverts when a hop fee tier has no pool, and moves nothing (§5.8)', async () => {
      const s = await loadFixture(stackWithPools)
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      const path = encodePath([s.tokenA.address, s.tokenB.address], [500])
      expect(await s.factory.getPool(s.tokenA.address, s.tokenB.address, 500)).to.equal(constants.AddressZero)
      // The router calls swap on the computed (empty) pool address; the call to an account with no code reverts without data.
      await expect(s.settlement.connect(s.keeper).fill(1, E18, path)).to.be.revertedWithoutReason()
      expect(await s.tokenA.balanceOf(s.settlement.address)).to.equal(E18)
      expect(await s.settlement.remainingIn(1)).to.equal(E18)
    })

    it('guarantees the limit: the router rejects output below requiredOut', async () => {
      const s = await loadFixture(stackWithPools)
      // 1:1 pool with a 0.3% fee cannot deliver 1:1.
      await place(s, await defaultParams(s, { minAmountOut: E18 }))
      await expect(s.settlement.connect(s.keeper).fill(1, E18, encodePath([s.tokenA.address, s.tokenB.address])))
        .to.be.revertedWith('Too little received')
    })

    it('measures output net at the recipient: a taxed output token passes at >= req and reverts InsufficientOutput below (T9)', async () => {
      const s = await loadFixture(deployStack)
      const fot = await (await ethers.getContractFactory('LOFeeOnTransferToken')).deploy(0)
      await createPool(s, s.tokenA, fot)
      // The pool quote for 1e15 at 1:1 with 0.3% fee is ~0.997e15. Tax 1% on transfers to the recipient only.
      await fot.configure(100, false)
      await fot.setTaxedTo(s.trader.address, true)
      const path = encodePath([s.tokenA.address, fot.address])
      const amountIn = E18.div(1000)
      await place(s, await defaultParams(s, { tokenOut: fot.address, amountIn, minAmountOut: amountIn.mul(980).div(1000) }))
      await expect(s.settlement.connect(s.keeper).fill(1, amountIn, path)).to.emit(s.settlement, 'OrderFilled')
      // Net ~0.987e15 < req 0.99e15, while the router sees ~0.997e15 >= req.
      await place(s, await defaultParams(s, { tokenOut: fot.address, amountIn, minAmountOut: amountIn.mul(990).div(1000) }))
      await expect(s.settlement.connect(s.keeper).fill(2, amountIn, path))
        .to.be.revertedWithCustomError(s.settlement, 'InsufficientOutput')
    })

    it('approves the router for exactly fillIn and resets the approval to zero after each swap, on a partial and the final fill (§5.4)', async () => {
      const s = await loadFixture(stackWithPools)
      const id = await place(s, await defaultParams(s, { minAmountOut: 1, minFillIn: E18.div(4) }))
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const topic = s.tokenA.interface.getEventTopic('Approval')
      // OpenZeppelin 5 emits Approval on approve() only, not when transferFrom spends an allowance, so these are
      // exactly the settlement's own approve calls in the fill.
      for (const fillIn of [E18.div(4), E18.mul(3).div(4)]) {
        const r = await (await s.settlement.connect(s.keeper).fill(id, fillIn, path)).wait()
        const approvals = r.logs
          .filter((l: any) => l.address === s.tokenA.address && l.topics[0] === topic)
          .map((l: any) => s.tokenA.interface.parseLog(l).args)
          .map((a: any) => [a.owner, a.spender, a.value.toString()])
        expect(approvals).to.deep.equal([
          [s.settlement.address, s.router.address, fillIn.toString()],
          [s.settlement.address, s.router.address, '0'],
        ])
        expect(await s.tokenA.allowance(s.settlement.address, s.router.address)).to.equal(0)
      }
      expect(await s.settlement.statusOf(id)).to.equal(Status.Filled)
    })

    it('returns, emits and delivers the same net amountOut, passing at exactly requiredOut and failing one unit above it (T9)', async () => {
      const s = await loadFixture(deployStack)
      const fot = await (await ethers.getContractFactory('LOFeeOnTransferToken')).deploy(0)
      await createPool(s, s.tokenA, fot)
      await fot.configure(100, false) // 1% tax on transfers to the recipient only
      await fot.setTaxedTo(s.trader.address, true)
      const path = encodePath([s.tokenA.address, fot.address])
      const amountIn = E18.div(1000)
      const params = (minAmountOut: BigNumber | number) => defaultParams(s, { tokenOut: fot.address, amountIn, minAmountOut })
      // The net output the recipient would receive from this state, read through fill()'s return value.
      const s0 = await network.provider.send('evm_snapshot', [])
      const probeId = await place(s, await params(1))
      const net: BigNumber = await s.settlement.connect(s.keeper).callStatic.fill(probeId, amountIn, path)
      await network.provider.send('evm_revert', [s0])
      expect(net).to.be.gt(0)
      // requiredOut equal to the net output: the fill passes, and the return value, the event and the recipient's
      // balance change all equal the net amount.
      const s1 = await network.provider.send('evm_snapshot', [])
      const id = await place(s, await params(net))
      expect(await s.settlement.requiredOut(id, amountIn)).to.equal(net)
      expect(await s.settlement.connect(s.keeper).callStatic.fill(id, amountIn, path)).to.equal(net)
      const before = await fot.balanceOf(s.trader.address)
      const tx = await s.settlement.connect(s.keeper).fill(id, amountIn, path)
      expect((await fot.balanceOf(s.trader.address)).sub(before)).to.equal(net)
      await expect(tx).to.emit(s.settlement, 'OrderFilled').withArgs(id, s.keeper.address, amountIn, net, anyUint, 0)
      await network.provider.send('evm_revert', [s1])
      // One unit above the net output: the router's gross output still clears it, the net check does not.
      const id2 = await place(s, await params(net.add(1)))
      await expect(s.settlement.connect(s.keeper).fill(id2, amountIn, path)).to.be.revertedWithCustomError(s.settlement, 'InsufficientOutput')
    })

    it('reverts while paused (EnforcedPause) and fills again after unpause', async () => {
      const s = await loadFixture(stackWithPools)
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      await s.settlement.connect(s.owner).pause()
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      await expect(s.settlement.connect(s.keeper).fill(1, E18, path)).to.be.revertedWithCustomError(s.settlement, 'EnforcedPause')
      await s.settlement.connect(s.owner).unpause()
      await s.settlement.connect(s.keeper).fill(1, E18, path)
    })

    it('skips the payout for a zero fee and sends all price improvement to the recipient', async () => {
      const s = await loadFixture(stackWithPools)
      await place(s, await defaultParams(s, { minAmountOut: 1, keeperFee: 0 }))
      // The filler is a contract whose receive() reverts: any payout call, even of 0 VC, would fail and be wrapped
      // (NativePayoutWrapped), so no wrap and no WVC proves no call was made.
      const filler = await (await ethers.getContractFactory('LOActor')).deploy()
      await filler.setMode(1) // Reject
      const before = await s.tokenB.balanceOf(s.trader.address)
      const data = s.settlement.interface.encodeFunctionData('fill', [1, E18, encodePath([s.tokenA.address, s.tokenB.address])])
      const tx = await filler.connect(s.keeper).exec(s.settlement.address, data)
      const out = (await s.tokenB.balanceOf(s.trader.address)).sub(before)
      expect(out).to.be.gt(E18.mul(99).div(100)) // ~0.997e18, far above req = 1
      await expect(tx).to.emit(s.settlement, 'OrderFilled').withArgs(1, filler.address, E18, out, 0, 0)
      await expect(tx).to.not.emit(s.settlement, 'NativePayoutWrapped')
      expect(await s.wvc.balanceOf(filler.address)).to.equal(0)
    })
  })

  describe('views (§5.6 matrix)', () => {
    it('behaves as specified for every view in every state, with spec error precedence', async () => {
      const s = await loadFixture(stackWithPools)
      const c = s.settlement
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const p = await defaultParams(s, { amountIn: 100, minAmountOut: 50, minFillIn: 30, keeperFee: 1000 })
      await place(s, p) // 1: Open (partially filled below)
      await place(s, p) // 2: Expired
      await place(s, p) // 3: Filled
      await place(s, p) // 4: Cancelled (after a partial fill)
      await c.connect(s.keeper).fill(1, 40, path)
      await c.connect(s.keeper).fill(3, 100, path)
      await c.connect(s.keeper).fill(4, 30, path)
      await c.connect(s.trader).cancelOrder(4)
      // Order 2 expires: move past its deadline (1 and 3 are re-placed below with a later deadline as needed).
      const later = await defaultParams(s, { amountIn: 100, minAmountOut: 50, minFillIn: 30, keeperFee: 1000, deadline: Number(p.deadline) + DAY })
      await place(s, later) // 5: Open after the others expire
      await c.connect(s.keeper).fill(5, 40, path)
      await increaseTime(DAY + 10)
      // Fill amounts an Open order with remainder `rem` and minFillIn 30 would reject with InvalidFillAmount (§5.4): zero,
      // below minFillIn, a non-final amount leaving 29 of dust, and more than the remainder. Each is checked illegal for
      // that remainder, so every state error below is shown to take precedence over InvalidFillAmount.
      const MIN_FILL = 30
      const isLegal = (rem: number, x: number) => x > 0 && x <= rem && (x === rem || (x >= MIN_FILL && rem - x >= MIN_FILL))
      const badAmounts = (rem: number) => {
        const xs = [0, MIN_FILL - 1, rem - (MIN_FILL - 1), rem + 1].filter((x) => x >= 0)
        for (const x of xs) expect(isLegal(rem, x), `${x} of a remainder of ${rem} must be illegal`).to.equal(false)
        return xs
      }

      // Unknown ids: 0 and nextOrderId.
      for (const id of [0, 6]) {
        await expect(c.getOrder(id)).to.be.revertedWithCustomError(c, 'UnknownOrder')
        expect(await c.statusOf(id)).to.equal(Status.None)
        await expect(c.remainingIn(id)).to.be.revertedWithCustomError(c, 'UnknownOrder')
        await expect(c.requiredOut(id, 30)).to.be.revertedWithCustomError(c, 'UnknownOrder')
        await expect(c.feeFor(id, 30)).to.be.revertedWithCustomError(c, 'UnknownOrder')
        for (const bad of badAmounts(100)) {
          // precedence over InvalidFillAmount, in both views
          await expect(c.requiredOut(id, bad)).to.be.revertedWithCustomError(c, 'UnknownOrder')
          await expect(c.feeFor(id, bad)).to.be.revertedWithCustomError(c, 'UnknownOrder')
        }
      }
      // Open before the deadline (order 5, 60 remaining, minFillIn 30).
      expect((await c.getOrder(5)).status).to.equal(Status.Open)
      expect(await c.statusOf(5)).to.equal(Status.Open)
      expect(await c.remainingIn(5)).to.equal(60)
      expect(await c.requiredOut(5, 30)).to.equal(15) // ceil(50*30/100)
      expect(await c.feeFor(5, 30)).to.equal(300) // floor(1000*30/100)
      expect(await c.feeFor(5, 60)).to.equal(600) // the unpaid remainder 1000 - 400
      for (const bad of [0, 29, 31, 61]) {
        await expect(c.requiredOut(5, bad)).to.be.revertedWithCustomError(c, 'InvalidFillAmount')
        await expect(c.feeFor(5, bad)).to.be.revertedWithCustomError(c, 'InvalidFillAmount')
      }
      // Expired (orders 1 and 2): getOrder reads Open, statusOf Expired, remainingIn still escrowed, views revert OrderExpired.
      for (const [id, rem] of [[1, 60], [2, 100]]) {
        expect((await c.getOrder(id)).status).to.equal(Status.Open)
        expect(await c.statusOf(id)).to.equal(Status.Expired)
        expect(await c.remainingIn(id)).to.equal(rem)
        await expect(c.requiredOut(id, 30)).to.be.revertedWithCustomError(c, 'OrderExpired')
        await expect(c.feeFor(id, 30)).to.be.revertedWithCustomError(c, 'OrderExpired')
        for (const bad of badAmounts(rem)) {
          // precedence over InvalidFillAmount, in both views
          await expect(c.requiredOut(id, bad)).to.be.revertedWithCustomError(c, 'OrderExpired')
          await expect(c.feeFor(id, bad)).to.be.revertedWithCustomError(c, 'OrderExpired')
        }
      }
      // Filled (3) and Cancelled (4).
      // The raw remainder amountIn - filledIn: 0 for the filled order, 70 for the order cancelled after a 30 fill.
      for (const [id, st, raw] of [[3, Status.Filled, 0], [4, Status.Cancelled, 70]]) {
        expect((await c.getOrder(id)).status).to.equal(st)
        expect(await c.statusOf(id)).to.equal(st)
        expect(await c.remainingIn(id)).to.equal(0)
        await expect(c.requiredOut(id, 30)).to.be.revertedWithCustomError(c, 'OrderNotOpen')
        await expect(c.feeFor(id, 30)).to.be.revertedWithCustomError(c, 'OrderNotOpen')
        for (const bad of badAmounts(raw)) {
          // precedence over InvalidFillAmount, in both views
          await expect(c.requiredOut(id, bad)).to.be.revertedWithCustomError(c, 'OrderNotOpen')
          await expect(c.feeFor(id, bad)).to.be.revertedWithCustomError(c, 'OrderNotOpen')
        }
      }
      // A cancelled order keeps its stored fields.
      const o4 = await c.getOrder(4)
      expect(o4.filledIn).to.equal(30)
      expect(o4.keeperFeePaid).to.equal(300)
    })

    it('computes requiredOut and feeFor in uint256 at type(uint128).max operands (§4 arithmetic width)', async () => {
      const s = await loadFixture(deployStack)
      const big = await defaultParams(s, { amountIn: U128_MAX, minAmountOut: U128_MAX, keeperFee: U128_MAX, minFillIn: 1 })
      await network.provider.send('hardhat_setBalance', [s.trader.address, utils.hexValue(U128_MAX.mul(3))])
      await place(s, big)
      const f = U128_MAX.sub(1)
      // uint256(minAmountOut) * fillIn = (2^128-1)(2^128-2), far above 2^128: ceil(.. / amountIn) = fillIn.
      expect(await s.settlement.requiredOut(1, f)).to.equal(f)
      expect(await s.settlement.feeFor(1, f)).to.equal(f) // floor((2^128-1)(2^128-2) / (2^128-1))
      expect(await s.settlement.requiredOut(1, U128_MAX)).to.equal(U128_MAX)
      expect(await s.settlement.feeFor(1, U128_MAX)).to.equal(U128_MAX)
      // A skewed order: minAmountOut max, amountIn max, fillIn 1 rounds up to 1; minAmountOut 1 rounds up to 1.
      expect(await s.settlement.requiredOut(1, 1)).to.equal(1)
      const skew = await defaultParams(s, { amountIn: U128_MAX, minAmountOut: 1, keeperFee: U128_MAX.sub(1), minFillIn: 1 })
      await place(s, skew)
      expect(await s.settlement.requiredOut(2, f)).to.equal(1)
      expect(await s.settlement.feeFor(2, 1)).to.equal(0) // floor((2^128-2) * 1 / (2^128-1))
    })
  })

  describe('cancelOrder (§5.5)', () => {
    it('lets the owner cancel before the deadline and refunds the owner, never the caller or the recipient', async () => {
      const s = await loadFixture(stackWithPools)
      const params = await defaultParams(s, { recipient: s.others[0].address })
      await place(s, params)
      const vcBefore = await ethers.provider.getBalance(s.trader.address)
      const tx = await s.settlement.connect(s.trader).cancelOrder(1)
      const r = await tx.wait()
      await expect(tx).to.emit(s.settlement, 'OrderCancelled').withArgs(1, s.trader.address, params.amountIn, params.keeperFee, false)
      expect(await s.tokenA.balanceOf(s.trader.address)).to.equal(params.amountIn)
      expect((await ethers.provider.getBalance(s.trader.address)).sub(vcBefore).add(r.gasUsed.mul(r.effectiveGasPrice)))
        .to.equal(params.keeperFee)
      expect(await s.tokenA.balanceOf(s.others[0].address)).to.equal(0)
      expect(await s.settlement.statusOf(1)).to.equal(Status.Cancelled)
      expect(await s.settlement.escrowedToken(s.tokenA.address)).to.equal(0)
      expect(await s.settlement.escrowedNative()).to.equal(0)
    })

    it('rejects a stranger before the deadline (NotOrderOwner) and accepts one after it, still refunding the owner', async () => {
      const s = await loadFixture(stackWithPools)
      const params = await defaultParams(s)
      await place(s, params)
      await expect(s.settlement.connect(s.stranger).cancelOrder(1)).to.be.revertedWithCustomError(s.settlement, 'NotOrderOwner')
      await nextTimestamp(Number(params.deadline))
      await expect(s.settlement.connect(s.stranger).cancelOrder(1)).to.be.revertedWithCustomError(s.settlement, 'NotOrderOwner')
      await nextTimestamp(Number(params.deadline) + 1)
      const vcBefore = await ethers.provider.getBalance(s.trader.address)
      await expect(s.settlement.connect(s.stranger).cancelOrder(1))
        .to.emit(s.settlement, 'OrderCancelled')
        .withArgs(1, s.stranger.address, params.amountIn, params.keeperFee, true)
      expect(await s.tokenA.balanceOf(s.trader.address)).to.equal(params.amountIn)
      expect((await ethers.provider.getBalance(s.trader.address)).sub(vcBefore)).to.equal(params.keeperFee)
      expect(await s.tokenA.balanceOf(s.stranger.address)).to.equal(0)
    })

    // After a 300-of-1,000 fill: 700 of principal and 700 of the 1,000 fee are left. The owner must receive them, and
    // the settlement's VC must drop by exactly the unpaid fee (a nativeIn principal is unwrapped from WVC first).
    for (const native of [false, true]) {
      it(`refunds only the unfilled escrow and the unpaid fee of a partially filled ${native ? 'nativeIn' : 'ERC-20'} order, delivered to the owner`, async () => {
        const s = await loadFixture(stackWithPools)
        const tokenIn = native ? s.wvc : s.tokenA
        const params = await defaultParams(s, { tokenIn: tokenIn.address, tokenOut: native ? s.tokenA.address : s.tokenB.address, nativeIn: native, amountIn: 1000, minAmountOut: 1, minFillIn: 100, keeperFee: 1000 })
        await place(s, params)
        const path = native ? encodePath([s.wvc.address, s.tokenA.address]) : encodePath([s.tokenA.address, s.tokenB.address])
        await s.settlement.connect(s.keeper).fill(1, 300, path)
        const tokenBefore = await tokenIn.balanceOf(s.trader.address)
        const vcBefore = await ethers.provider.getBalance(s.trader.address)
        const settlementVcBefore = await ethers.provider.getBalance(s.settlement.address)
        const settlementTokenBefore = await tokenIn.balanceOf(s.settlement.address)
        const tx = await s.settlement.connect(s.trader).cancelOrder(1)
        const r = await tx.wait()
        await expect(tx).to.emit(s.settlement, 'OrderCancelled').withArgs(1, s.trader.address, 700, 700, false)
        const gas = r.gasUsed.mul(r.effectiveGasPrice)
        expect((await ethers.provider.getBalance(s.trader.address)).sub(vcBefore).add(gas), 'owner VC').to.equal(native ? 1400 : 700)
        expect((await tokenIn.balanceOf(s.trader.address)).sub(tokenBefore), 'owner tokenIn').to.equal(native ? 0 : 700)
        expect(settlementVcBefore.sub(await ethers.provider.getBalance(s.settlement.address)), 'settlement VC debit').to.equal(700)
        expect(settlementTokenBefore.sub(await tokenIn.balanceOf(s.settlement.address)), 'settlement tokenIn debit').to.equal(700)
        expect(await s.settlement.escrowedToken(tokenIn.address)).to.equal(0)
        expect(await s.settlement.escrowedNative()).to.equal(0)
      })
    }

    it('rejects unknown ids and a repeated cancel', async () => {
      const s = await loadFixture(stackWithPools)
      await expect(s.settlement.cancelOrder(0)).to.be.revertedWithCustomError(s.settlement, 'UnknownOrder')
      await expect(s.settlement.cancelOrder(1)).to.be.revertedWithCustomError(s.settlement, 'UnknownOrder')
      await place(s, await defaultParams(s))
      await s.settlement.connect(s.trader).cancelOrder(1)
      await expect(s.settlement.connect(s.trader).cancelOrder(1)).to.be.revertedWithCustomError(s.settlement, 'OrderNotOpen')
      await place(s, await defaultParams(s, { minAmountOut: 1 }))
      await s.settlement.connect(s.keeper).fill(2, E18, encodePath([s.tokenA.address, s.tokenB.address]))
      await expect(s.settlement.connect(s.trader).cancelOrder(2)).to.be.revertedWithCustomError(s.settlement, 'OrderNotOpen')
    })

    it('works while paused (D7, T7)', async () => {
      const s = await loadFixture(stackWithPools)
      await place(s, await defaultParams(s))
      await s.settlement.connect(s.owner).pause()
      await expect(s.settlement.connect(s.trader).cancelOrder(1)).to.emit(s.settlement, 'OrderCancelled')
    })

    it('returns native escrow and the unpaid fee as one VC payout through WVC.withdraw and receive()', async () => {
      const s = await loadFixture(stackWithPools)
      const params = await defaultParams(s, { tokenIn: s.wvc.address, nativeIn: true })
      await place(s, params)
      await nextTimestamp(Number(params.deadline) + 1)
      const before = await ethers.provider.getBalance(s.trader.address)
      const tx = await s.settlement.connect(s.stranger).cancelOrder(1)
      await expect(tx).to.emit(s.settlement, 'OrderCancelled').withArgs(1, s.stranger.address, params.amountIn, params.keeperFee, true)
      await expect(tx).to.not.emit(s.settlement, 'NativePayoutWrapped')
      expect((await ethers.provider.getBalance(s.trader.address)).sub(before)).to.equal(BigNumber.from(params.amountIn).add(params.keeperFee))
      expect(await s.wvc.balanceOf(s.settlement.address)).to.equal(0)
      expect(await ethers.provider.getBalance(s.settlement.address)).to.equal(0)
    })

    it('runs the exact-debit check before the VC payout (trace order)', async () => {
      const s = await loadFixture(stackWithPools)
      await place(s, await defaultParams(s))
      const tx = await s.settlement.connect(s.trader).cancelOrder(1)
      const trace = await network.provider.send('debug_traceTransaction', [tx.hash, { disableStorage: true, disableMemory: true }])
      const logs: any[] = trace.structLogs
      const settlementDepth = 1
      // The last token STATICCALL (balanceOf after the transfer) precedes the value-carrying CALL (the payout).
      const lastStatic = logs.map((l, i) => (l.depth === settlementDepth && l.op === 'STATICCALL' ? i : -1)).filter((i) => i >= 0).pop()!
      const valueCalls = logs
        .map((l, i) => (l.depth === settlementDepth && l.op === 'CALL' && BigNumber.from('0x' + l.stack[l.stack.length - 3]).gt(0) ? i : -1))
        .filter((i) => i >= 0)
      expect(valueCalls.length).to.equal(1)
      expect(lastStatic).to.be.lt(valueCalls[0])
    })
  })

  describe('VC payout fallback (§5.9, T10)', () => {
    // Gas-independent checks of the WVC fallback. The gas-exact worst cases are in payout.spec.ts.
    it('a contract owner that rejects VC gets its native escrow and fee as WVC on cancel (NativePayoutWrapped)', async () => {
      const s = await loadFixture(stackWithPools)
      const actor = await (await ethers.getContractFactory('LOActor')).deploy()
      const params = await defaultParams(s, { tokenIn: s.wvc.address, nativeIn: true, recipient: s.trader.address })
      const value = BigNumber.from(params.amountIn).add(params.keeperFee)
      await actor.exec(s.settlement.address, s.settlement.interface.encodeFunctionData('placeOrder', [params]), { value })
      expect((await s.settlement.getOrder(1)).owner).to.equal(actor.address)
      await actor.setMode(1) // receive() reverts
      const data = s.settlement.interface.encodeFunctionData('cancelOrder', [1])
      const tx = await actor.exec(s.settlement.address, data)
      await expect(tx).to.emit(s.settlement, 'NativePayoutWrapped').withArgs(actor.address, value)
      await expect(tx).to.emit(s.settlement, 'OrderCancelled').withArgs(1, actor.address, params.amountIn, params.keeperFee, false)
      expect(await s.wvc.balanceOf(actor.address)).to.equal(value)
      expect(await ethers.provider.getBalance(actor.address)).to.equal(0)
      expect(await s.wvc.balanceOf(s.settlement.address)).to.equal(0)
      expect(await ethers.provider.getBalance(s.settlement.address)).to.equal(0)
      expect(await s.settlement.escrowedNative()).to.equal(0)
      expect(await s.settlement.escrowedToken(s.wvc.address)).to.equal(0)
    })

    it('a filler contract that rejects VC gets the keeper fee as WVC (NativePayoutWrapped)', async () => {
      const s = await loadFixture(stackWithPools)
      const params = await defaultParams(s, { minAmountOut: E18.div(2) })
      await place(s, params)
      const filler = await (await ethers.getContractFactory('LOActor')).deploy()
      await filler.setMode(1)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      const tx = await filler.exec(s.settlement.address, s.settlement.interface.encodeFunctionData('fill', [1, params.amountIn, path]))
      await expect(tx).to.emit(s.settlement, 'NativePayoutWrapped').withArgs(filler.address, params.keeperFee)
      await expect(tx).to.emit(s.settlement, 'OrderFilled').withArgs(1, filler.address, params.amountIn, anyUint, params.keeperFee, 0)
      expect(await s.wvc.balanceOf(filler.address)).to.equal(params.keeperFee)
      expect(await ethers.provider.getBalance(filler.address)).to.equal(0)
      expect(await s.settlement.escrowedNative()).to.equal(0)
      expect(await ethers.provider.getBalance(s.settlement.address)).to.equal(0)
      expect(await s.wvc.balanceOf(s.settlement.address)).to.equal(0)
    })
  })

  describe('receive() (§5.9)', () => {
    it('accepts VC only from WVC and reverts for any other sender', async () => {
      const s = await loadFixture(deployStack)
      // receive() is a bare revert(): no reason data, from an EOA or a contract (LOActor bubbles the revert data).
      await expect(s.stranger.sendTransaction({ to: s.settlement.address, value: 1 })).to.be.revertedWithoutReason()
      const actor = await (await ethers.getContractFactory('LOActor')).deploy()
      await expect(actor.exec(s.settlement.address, '0x', { value: 1 })).to.be.revertedWithoutReason()
      await network.provider.send('hardhat_impersonateAccount', [s.wvc.address])
      await network.provider.send('hardhat_setBalance', [s.wvc.address, utils.hexValue(E18)])
      const wvcSigner = await ethers.getSigner(s.wvc.address)
      await wvcSigner.sendTransaction({ to: s.settlement.address, value: 5 })
      await network.provider.send('hardhat_stopImpersonatingAccount', [s.wvc.address])
      expect(await ethers.provider.getBalance(s.settlement.address)).to.equal(5)
      // Forced VC is ignored by the accounting (I2 is >=).
      expect(await s.settlement.escrowedNative()).to.equal(0)
    })
  })

  describe('ownership and pause (§9, I6, T7)', () => {
    async function snapshotState(s: Stack, ids: number[]) {
      const c = s.settlement
      const orders = await Promise.all(ids.map((id) => c.getOrder(id)))
      return JSON.stringify({
        orders: orders.map((o: any) => o.map((x: any) => x.toString())),
        eA: (await c.escrowedToken(s.tokenA.address)).toString(),
        eW: (await c.escrowedToken(s.wvc.address)).toString(),
        eN: (await c.escrowedNative()).toString(),
        bA: (await s.tokenA.balanceOf(c.address)).toString(),
        bW: (await s.wvc.balanceOf(c.address)).toString(),
        vc: (await ethers.provider.getBalance(c.address)).toString(),
        next: (await c.nextOrderId()).toString(),
      })
    }

    it('lets only the owner pause and unpause, and no admin function changes orders, escrow or balances (I6)', async () => {
      const s = await loadFixture(stackWithPools)
      await place(s, await defaultParams(s))
      await place(s, await defaultParams(s, { tokenIn: s.wvc.address, nativeIn: true }))
      const c = s.settlement
      const before = await snapshotState(s, [1, 2])
      await expect(c.connect(s.stranger).pause()).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
      await expect(c.connect(s.owner).pause()).to.emit(c, 'Paused').withArgs(s.owner.address)
      expect(await snapshotState(s, [1, 2])).to.equal(before)
      await expect(c.connect(s.owner).pause()).to.be.revertedWithCustomError(c, 'EnforcedPause')
      await expect(c.connect(s.stranger).unpause()).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
      await expect(c.connect(s.owner).unpause()).to.emit(c, 'Unpaused').withArgs(s.owner.address)
      await expect(c.connect(s.owner).unpause()).to.be.revertedWithCustomError(c, 'ExpectedPause')
      expect(await snapshotState(s, [1, 2])).to.equal(before)
      await expect(c.connect(s.owner).transferOwnership(s.others[1].address)).to.emit(c, 'OwnershipTransferStarted')
      expect(await snapshotState(s, [1, 2])).to.equal(before)
      await c.connect(s.others[1]).acceptOwnership()
      expect(await snapshotState(s, [1, 2])).to.equal(before)
      await expect(c.connect(s.others[1]).renounceOwnership()).to.be.revertedWithCustomError(c, 'RenounceDisabled')
      expect(await snapshotState(s, [1, 2])).to.equal(before)
    })

    it('uses two-step ownership: nomination only, acceptance by the nominee, renounce disabled for everyone', async () => {
      const s = await loadFixture(deployStack)
      const c = s.settlement
      const safe = s.others[2]
      await expect(c.connect(s.stranger).transferOwnership(safe.address)).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
      await expect(c.connect(s.owner).transferOwnership(safe.address))
        .to.emit(c, 'OwnershipTransferStarted')
        .withArgs(s.owner.address, safe.address)
      expect(await c.owner()).to.equal(s.owner.address)
      expect(await c.pendingOwner()).to.equal(safe.address)
      await expect(c.connect(s.stranger).acceptOwnership()).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
      await expect(c.connect(safe).acceptOwnership()).to.emit(c, 'OwnershipTransferred').withArgs(s.owner.address, safe.address)
      expect(await c.owner()).to.equal(safe.address)
      expect(await c.pendingOwner()).to.equal(constants.AddressZero)
      await expect(c.connect(s.owner).pause()).to.be.revertedWithCustomError(c, 'OwnableUnauthorizedAccount')
      for (const who of [safe, s.owner, s.stranger]) {
        await expect(c.connect(who).renounceOwnership()).to.be.revertedWithCustomError(c, 'RenounceDisabled')
      }
      expect(await c.owner()).to.equal(safe.address)
    })
  })

  describe('replay protection (§5.7, T5)', () => {
    it('replayed fill calldata fills only the remainder, then reverts; ids are never reused', async () => {
      const s = await loadFixture(stackWithPools)
      const path = encodePath([s.tokenA.address, s.tokenB.address])
      await place(s, await defaultParams(s, { amountIn: 100, minAmountOut: 1, minFillIn: 50, keeperFee: 100 }))
      const data = s.settlement.interface.encodeFunctionData('fill', [1, 50, path])
      await s.keeper.sendTransaction({ to: s.settlement.address, data })
      await s.keeper.sendTransaction({ to: s.settlement.address, data }) // fills the remaining 50
      expect(await s.settlement.statusOf(1)).to.equal(Status.Filled)
      expect((await s.settlement.getOrder(1)).keeperFeePaid).to.equal(100)
      await expect(s.keeper.sendTransaction({ to: s.settlement.address, data })).to.be.revertedWithCustomError(s.settlement, 'OrderNotOpen')
      // A cancelled id stays cancelled; a new order gets a new id.
      await place(s, await defaultParams(s))
      await s.settlement.connect(s.trader).cancelOrder(2)
      const id = await place(s, await defaultParams(s))
      expect(id).to.equal(3)
      expect(await s.settlement.statusOf(2)).to.equal(Status.Cancelled)
    })
  })
})
