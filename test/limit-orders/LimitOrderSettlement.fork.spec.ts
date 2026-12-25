// Chain-207 fork tests for LimitOrderSettlement (spec §11): a fresh settlement against the LIVE SwapRouter, WVC,
// factory and pools, on a read-only Hardhat fork of https://rpc.vinuchain.org. Nothing is sent to the chain.
// Opt-in: LO_FORK=1 (they need the public RPC, which keeps only ~10 blocks of state, so each test forks afresh).
import { expect } from 'chai'
import { ethers, network } from 'hardhat'
import { BigNumber, Contract, utils } from 'ethers'
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'
import { FORK_ENABLED, LIVE, Live, buy, freshLive, impersonate, now, path, quote, unfork } from './shared/fork'
import { frameSpare, lowestPassingGas, minedRevertData, sendExact } from './shared/gas'

const Status = { None: 0, Open: 1, Filled: 2, Cancelled: 3, Expired: 4 }
const FEE = utils.parseEther('0.03')
const VC = (n: number | string) => utils.parseEther(String(n))

const P1 = () => path([LIVE.WVC, LIVE.USDT], [3000]) // single hop, USDT/WVC 0x2f50...
const P2 = () => path([LIVE.USDT, LIVE.WVC, LIVE.VINU], [3000, 10000]) // two hops via WVC
// Three hops through pools with live liquidity. VINU/VIR 0xd93f… has zero in-range liquidity on chain 207, so the
// three-hop route runs VINU -> WVC -> USDT -> VIR.
const P3 = (vir: string) => path([LIVE.VINU, LIVE.WVC, LIVE.USDT, vir], [10000, 3000, 3000])
const P_WVC_VINU = () => path([LIVE.WVC, LIVE.VINU], [10000])

async function placeLive(l: Live, p: any, from: SignerWithAddress): Promise<BigNumber> {
  const value = p.nativeIn ? BigNumber.from(p.amountIn).add(p.keeperFee) : BigNumber.from(p.keeperFee)
  if (!p.nativeIn) {
    const t = await ethers.getContractAt('LOTestToken', p.tokenIn)
    await t.connect(from).approve(l.settlement.address, p.amountIn)
  }
  const id = await l.settlement.nextOrderId()
  await (await l.settlement.connect(from).placeOrder(p, { value })).wait()
  return id
}

// A native-VC order selling `vc` VC for USDT at 95% of the current quote.
async function nativeOrder(l: Live, vc: BigNumber, overrides: any = {}) {
  const q = await quote(l, l.others[8], P1(), LIVE.WVC, vc)
  const p = {
    tokenIn: LIVE.WVC, tokenOut: LIVE.USDT, recipient: l.trader.address, amountIn: vc, minAmountOut: q.mul(95).div(100),
    minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: true, ...overrides,
  }
  return { id: await placeLive(l, p, l.trader), p, q }
}

// A USDT order selling for VINU along the two-hop path at 95% of the current quote.
async function usdtOrder(l: Live, overrides: any = {}) {
  await buy(l, l.trader, P1(), VC(500))
  const amountIn = (await l.usdt.balanceOf(l.trader.address)).div(2)
  const q = await quote(l, l.trader, P2(), LIVE.USDT, amountIn)
  const p = {
    tokenIn: LIVE.USDT, tokenOut: LIVE.VINU, recipient: l.trader.address, amountIn, minAmountOut: q.mul(95).div(100),
    minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: false, ...overrides,
  }
  return { id: await placeLive(l, p, l.trader), p, q }
}

async function snapshot(): Promise<string> {
  return network.provider.send('evm_snapshot', [])
}
async function revert(id: string) {
  await network.provider.send('evm_revert', [id])
}

const describeFork = FORK_ENABLED ? describe : describe.skip

describeFork('LimitOrderSettlement on a chain-207 fork (§11)', function () {
  this.timeout(600_000)
  this.retries(2) // a slow public RPC can outrun its ~10-block state window; a retry forks afresh
  let l: Live

  // Setup failures are retried inside freshLive (mocha does not retry a failed hook).
  beforeEach(async () => {
    l = (await freshLive()).l
  })
  after(async () => unfork())

  it('wires the settlement to the live router, WVC and factory (constructor check against chain 207)', async () => {
    expect(await l.settlement.ROUTER()).to.equal(LIVE.ROUTER)
    expect(await l.router.WETH9()).to.equal(LIVE.WVC)
    expect(await l.router.factory()).to.equal(LIVE.FACTORY)
    const Settlement = await ethers.getContractFactory('LimitOrderSettlement')
    await expect(Settlement.deploy(LIVE.ROUTER, LIVE.USDT, LIVE.FACTORY, l.owner.address)).to.be.revertedWithCustomError(Settlement, 'RouterMismatch')
  })

  it('fills a native-VC order single hop through USDT/WVC 0x2f50…7112 (T4: by a third party)', async () => {
    const { id, p } = await nativeOrder(l, VC(100))
    const before = await l.usdt.balanceOf(l.trader.address)
    const filler = l.others[4] // an unrelated account: filling is permissionless
    const vcBefore = await ethers.provider.getBalance(filler.address)
    const r = await (await l.settlement.connect(filler).fill(id, p.amountIn, P1())).wait()
    const out = (await l.usdt.balanceOf(l.trader.address)).sub(before)
    expect(out).to.be.gte(p.minAmountOut)
    expect((await ethers.provider.getBalance(filler.address)).sub(vcBefore).add(r.gasUsed.mul(r.effectiveGasPrice))).to.equal(FEE)
    expect(await l.settlement.statusOf(id)).to.equal(Status.Filled)
    expect(await l.wvc.balanceOf(l.settlement.address)).to.equal(0)
  })

  it('fills a USDT order through two hops via WVC (USDT -> WVC -> VINU), with partial fills', async () => {
    // USDT/WVC 0x2f50… is thin (about 300 VC of virtual depth), so sizes stay small enough that the two halves
    // execute within 10% of the whole order's quote.
    await buy(l, l.trader, P1(), VC(5))
    const amountIn = (await l.usdt.balanceOf(l.trader.address)).div(2)
    const q = await quote(l, l.trader, P2(), LIVE.USDT, amountIn)
    const p = {
      tokenIn: LIVE.USDT, tokenOut: LIVE.VINU, recipient: l.trader.address, amountIn, minAmountOut: q.mul(90).div(100),
      minFillIn: amountIn.div(4), keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: false,
    }
    const id = await placeLive(l, p, l.trader)
    const before = await l.vinu.balanceOf(l.trader.address)
    await l.settlement.connect(l.keeper).fill(id, amountIn.div(2), P2())
    expect(await l.settlement.remainingIn(id)).to.equal(amountIn.sub(amountIn.div(2)))
    await l.settlement.connect(l.keeper).fill(id, amountIn.sub(amountIn.div(2)), P2())
    expect((await l.vinu.balanceOf(l.trader.address)).sub(before)).to.be.gte(p.minAmountOut)
    expect(await l.settlement.statusOf(id)).to.equal(Status.Filled)
    for (const t of [LIVE.USDT, LIVE.WVC]) {
      expect(await (await ethers.getContractAt('LOTestToken', t)).balanceOf(l.settlement.address)).to.equal(0)
    }
  })

  it('fills a VINU order through three hops (VINU -> WVC -> USDT -> VIR)', async () => {
    await buy(l, l.trader, P_WVC_VINU(), VC(10))
    const amountIn = (await l.vinu.balanceOf(l.trader.address)).div(2)
    const q = await quote(l, l.trader, P3(l.vir), LIVE.VINU, amountIn)
    expect(q).to.be.gt(0)
    const p = {
      tokenIn: LIVE.VINU, tokenOut: l.vir, recipient: l.trader.address, amountIn, minAmountOut: q.mul(95).div(100),
      minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: false,
    }
    const id = await placeLive(l, p, l.trader)
    const vir = await ethers.getContractAt('LOTestToken', l.vir)
    const before = await vir.balanceOf(l.trader.address)
    await l.settlement.connect(l.keeper).fill(id, amountIn, P3(l.vir))
    expect((await vir.balanceOf(l.trader.address)).sub(before)).to.be.gte(p.minAmountOut)
    expect(await l.settlement.statusOf(id)).to.equal(Status.Filled)
    for (const t of [LIVE.VINU, LIVE.WVC, LIVE.USDT]) {
      expect(await (await ethers.getContractAt('LOTestToken', t)).balanceOf(l.settlement.address)).to.equal(0)
    }
  })

  it('T2: after a sandwich front-run the fill succeeds only at >= req', async () => {
    const { id, p } = await nativeOrder(l, VC(100))
    const s0 = await snapshot()
    await buy(l, l.stranger, P1(), VC(1_000)) // about 3x the pool's virtual depth: far past the 5% limit
    await expect(l.settlement.connect(l.keeper).fill(id, p.amountIn, P1())).to.be.revertedWith('Too little received')
    expect(await l.settlement.remainingIn(id)).to.equal(p.amountIn)
    await revert(s0)
    const before = await l.usdt.balanceOf(l.trader.address)
    await buy(l, l.stranger, P1(), VC(1)) // a small push stays inside the limit
    await l.settlement.connect(l.keeper).fill(id, p.amountIn, P1())
    expect((await l.usdt.balanceOf(l.trader.address)).sub(before)).to.be.gte(p.minAmountOut)
  })

  it('T6: fill-then-cancel and cancel-then-fill in one block', async () => {
    const a = await nativeOrder(l, VC(100), { minFillIn: VC(10) })
    // Order b's limit is out of the way (the race, not the price, is under test): after order a's 40 VC fill moves the
    // pool, a limit at 95% of b's opening quote would revert "Too little received" on its own.
    const b = await nativeOrder(l, VC(100), { minAmountOut: 1 })
    const gas = { gasLimit: 1_000_000, maxFeePerGas: VC('0.0000002') }
    // Order b is fillable on its own after order a's 40 VC fill, so only the cancel mined before it can stop it.
    const s0 = await snapshot()
    await l.settlement.connect(l.keeper).fill(a.id, VC(40), P1())
    await l.settlement.connect(l.keeper).callStatic.fill(b.id, VC(100), P1())
    await revert(s0)
    let f1: any, c1: any, c2: any, f2: any
    await network.provider.send('evm_setAutomine', [false])
    try {
      f1 = await l.settlement.connect(l.keeper).fill(a.id, VC(40), P1(), { ...gas, maxPriorityFeePerGas: 3e9 })
      c1 = await l.settlement.connect(l.trader).cancelOrder(a.id, { ...gas, maxPriorityFeePerGas: 1e9 })
      c2 = await l.settlement.connect(l.trader).cancelOrder(b.id, { ...gas, maxPriorityFeePerGas: 3e9, nonce: c1.nonce + 1 })
      f2 = await l.settlement.connect(l.keeper).fill(b.id, VC(100), P1(), { ...gas, maxPriorityFeePerGas: 1e9, nonce: f1.nonce + 1 })
      await network.provider.send('evm_mine', [])
    } finally {
      await network.provider.send('evm_setAutomine', [true])
    }
    const r = await Promise.all([f1, c1, c2, f2].map((t) => ethers.provider.getTransactionReceipt(t.hash)))
    expect(r.map((x) => x.blockNumber)).to.deep.equal(Array(4).fill(r[0].blockNumber))
    expect(r[0].transactionIndex, 'fill a before cancel a').to.be.lt(r[1].transactionIndex)
    expect(r[2].transactionIndex, 'cancel b before fill b').to.be.lt(r[3].transactionIndex)
    expect(r[0].status).to.equal(1) // fill first: limit honoured
    expect(r[1].status).to.equal(1) // then cancel refunds the remaining 60 VC
    const ev = l.settlement.interface.parseLog(r[1].logs.find((x) => x.address === l.settlement.address && x.topics[0] === l.settlement.interface.getEventTopic('OrderCancelled'))!)
    expect(ev.args.refundedIn).to.equal(VC(60))
    expect(r[2].status).to.equal(1) // cancel first
    expect(r[3].status).to.equal(0) // then the fill reverts, because the order is no longer open
    const notOpen = l.settlement.interface.getSighash(l.settlement.interface.getError('OrderNotOpen'))
    expect((await minedRevertData(f2.hash)).slice(0, 10)).to.equal(notOpen)
    expect(await l.settlement.statusOf(b.id)).to.equal(Status.Cancelled)
  })

  describe('with a fork-installed discounting fee manager override (F2, T11, §6)', () => {
    let disc: Contract
    beforeEach(async () => {
      disc = await (await ethers.getContractFactory('LOTxOriginDiscount')).deploy()
      const feeOwner = await impersonate(LIVE.DEPLOYER_EOA)
      const ofm = await ethers.getContractAt('OverridableFeeManager', LIVE.OVERRIDABLE_FEE_MANAGER)
      expect(await ofm.owner()).to.equal(LIVE.DEPLOYER_EOA)
      await ofm.connect(feeOwner).setFeeManagerOverride(LIVE.POOL_USDT_WVC, disc.address)
    })

    it('a self-fill keeps the trader\'s discount; a keeper fill does not (the discount follows tx.origin)', async () => {
      const { id, p } = await nativeOrder(l, VC(100))
      await disc.setDiscounted(l.trader.address, true)
      const outBy = async (who: SignerWithAddress) => {
        const s0 = await snapshot()
        const before = await l.usdt.balanceOf(l.trader.address)
        await l.settlement.connect(who).fill(id, p.amountIn, P1())
        const out = (await l.usdt.balanceOf(l.trader.address)).sub(before)
        await revert(s0)
        return out
      }
      const self = await outBy(l.trader)
      const keeper = await outBy(l.keeper)
      expect(self).to.be.gt(keeper)
      expect(keeper).to.be.gte(p.minAmountOut)
    })

    it('a forwarded fill pays the fee to the forwarding contract while the discount keys on the sending EOA', async () => {
      const { id, p } = await nativeOrder(l, VC(100))
      const fwd = await (await ethers.getContractFactory('LOActor')).deploy()
      await disc.setDiscounted(l.keeper.address, true)
      const data = l.settlement.interface.encodeFunctionData('fill', [id, p.amountIn, P1()])
      const via = async (eoa: SignerWithAddress) => {
        const s0 = await snapshot()
        const before = await l.usdt.balanceOf(l.trader.address)
        const fb = await ethers.provider.getBalance(fwd.address)
        const tx = await fwd.connect(eoa).exec(l.settlement.address, data)
        await expect(tx).to.emit(l.settlement, 'OrderFilled').withArgs(id, fwd.address, p.amountIn, (x: any) => true, FEE, 0)
        const res = { out: (await l.usdt.balanceOf(l.trader.address)).sub(before), fee: (await ethers.provider.getBalance(fwd.address)).sub(fb) }
        await revert(s0)
        return res
      }
      const fromDiscounted = await via(l.keeper)
      const fromPlain = await via(l.stranger)
      expect(fromDiscounted.fee).to.equal(FEE)
      expect(fromPlain.fee).to.equal(FEE)
      expect(fromDiscounted.out).to.be.gt(fromPlain.out)
    })
  })

  describe('T18: stray VC in the live router', () => {
    it('VC put in the router through a payable router call does not block a fill with WVC as an intermediate; proceeds unchanged', async () => {
      const { id, p } = await usdtOrder(l)
      const s0 = await snapshot()
      let before = await l.vinu.balanceOf(l.trader.address)
      await l.settlement.connect(l.keeper).fill(id, p.amountIn, P2())
      const clean = (await l.vinu.balanceOf(l.trader.address)).sub(before)
      await revert(s0)
      // sweepToken is payable and keeps msg.value when there is nothing to sweep (F7).
      await l.router.connect(l.stranger).sweepToken(LIVE.VINU, 0, l.stranger.address, { value: VC(1000) })
      expect(await ethers.provider.getBalance(LIVE.ROUTER)).to.be.gte(VC(1000))
      before = await l.vinu.balanceOf(l.trader.address)
      await l.settlement.connect(l.keeper).fill(id, p.amountIn, P2())
      expect((await l.vinu.balanceOf(l.trader.address)).sub(before)).to.equal(clean)
    })

    it('a WVC-input plain fill reverts EscrowViolation with VC in the router, and succeeds after refundETH() in one transaction', async () => {
      const { id, p } = await nativeOrder(l, VC(100))
      await l.router.connect(l.stranger).sweepToken(LIVE.VINU, 0, l.stranger.address, { value: VC(1000) })
      await expect(l.settlement.connect(l.keeper).fill(id, p.amountIn, P1())).to.be.revertedWithCustomError(l.settlement, 'EscrowViolation')
      const helper = await (await ethers.getContractFactory('LOAtomicRefundFill')).deploy(LIVE.ROUTER, l.settlement.address)
      await expect(helper.connect(l.keeper).refundAndFill(l.settlement.interface.encodeFunctionData('fill', [id, p.amountIn, P1()]), l.keeper.address))
        .to.emit(l.settlement, 'OrderFilled')
      expect(await l.settlement.statusOf(id)).to.equal(Status.Filled)
    })
  })

  describe('T19: hostile fee manager installed on a live pool', () => {
    it('a reverting fee manager blocks fills on that pool; cancel still works', async () => {
      const { id, p } = await nativeOrder(l, VC(100))
      const bad = await (await ethers.getContractFactory('LORevertingFeeManager')).deploy()
      const ofm = await ethers.getContractAt('OverridableFeeManager', LIVE.OVERRIDABLE_FEE_MANAGER)
      await ofm.connect(await impersonate(LIVE.DEPLOYER_EOA)).setFeeManagerOverride(LIVE.POOL_USDT_WVC, bad.address)
      await expect(l.settlement.connect(l.keeper).fill(id, p.amountIn, P1())).to.be.revertedWith('fee manager down')
      const before = await ethers.provider.getBalance(l.trader.address)
      const r = await (await l.settlement.connect(l.trader).cancelOrder(id)).wait()
      expect((await ethers.provider.getBalance(l.trader.address)).sub(before).add(r.gasUsed.mul(r.effectiveGasPrice))).to.equal(VC(100).add(FEE))
    })

    it('a re-entrant fee manager cannot re-enter the settlement mid-swap; nothing else moves', async () => {
      const a = await nativeOrder(l, VC(100))
      const b = await nativeOrder(l, VC(100))
      const fm = await (await ethers.getContractFactory('LOReentrantFeeManager')).deploy()
      const ofm = await ethers.getContractAt('OverridableFeeManager', LIVE.OVERRIDABLE_FEE_MANAGER)
      await ofm.connect(await impersonate(LIVE.DEPLOYER_EOA)).setFeeManagerOverride(LIVE.POOL_USDT_WVC, fm.address)
      await fm.arm(l.settlement.address, l.settlement.interface.encodeFunctionData('cancelOrder', [b.id]))
      await l.settlement.connect(l.keeper).fill(a.id, a.p.amountIn, P1())
      expect(await fm.attempted()).to.equal(true)
      expect(await fm.lastOk()).to.equal(false)
      const sel = l.settlement.interface.getSighash(l.settlement.interface.getError('ReentrancyGuardReentrantCall'))
      expect((await fm.lastReturn()).slice(0, 10)).to.equal(sel)
      expect(await l.settlement.statusOf(b.id)).to.equal(Status.Open)
      expect(await l.wvc.balanceOf(l.settlement.address)).to.equal(VC(100))
    })
  })

  it('T12: a blocklisted recipient makes fills revert on a pool created through the live Controller; the owner cancels', async () => {
    const blk = await (await ethers.getContractFactory('LOBlocklistToken')).deploy()
    const controller = new ethers.Contract(LIVE.CONTROLLER, [
      'function createStandardPool(address factory, address tokenA, address tokenB, uint24 fee, uint160 sqrtPriceX96) returns (address)',
    ], l.stranger)
    await controller.createStandardPool(LIVE.FACTORY, blk.address, LIVE.WVC, 3000, BigNumber.from(2).pow(96))
    const factory = await ethers.getContractAt('VinuSwapFactory', LIVE.FACTORY)
    const poolAddr = await factory.getPool(blk.address, LIVE.WVC, 3000)
    // Liquidity through the repo's test callee, full range.
    const callee = await (await ethers.getContractFactory('TestUniswapV3Callee')).deploy()
    await blk.mint(l.stranger.address, VC(1000))
    await l.wvc.connect(l.stranger).deposit({ value: VC(1000) })
    await blk.connect(l.stranger).approve(callee.address, VC(1000))
    await l.wvc.connect(l.stranger).approve(callee.address, VC(1000))
    await callee.connect(l.stranger).mint(poolAddr, l.stranger.address, -887220, 887220, VC(100))
    const p = {
      tokenIn: LIVE.WVC, tokenOut: blk.address, recipient: l.trader.address, amountIn: VC(1), minAmountOut: 1,
      minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: true,
    }
    const id = await placeLive(l, p, l.trader)
    await blk.setBlocked(l.trader.address, true)
    await expect(l.settlement.connect(l.keeper).fill(id, VC(1), path([LIVE.WVC, blk.address], [3000]))).to.be.revertedWith('TF') // the pool's transfer to the blocked recipient
    await blk.setBlocked(l.trader.address, false)
    const s0 = await snapshot()
    await l.settlement.connect(l.keeper).fill(id, VC(1), path([LIVE.WVC, blk.address], [3000])) // unblocked: fills
    await revert(s0)
    await blk.setBlocked(l.trader.address, true)
    await expect(l.settlement.connect(l.trader).cancelOrder(id)).to.emit(l.settlement, 'OrderCancelled')
  })

  it('payouts against the live WVC keep at least 10,000 gas to spare: the worst cases (a cancel, and an ERC-20 fill whose route never touches WVC) and a native-input fill (§5.9)', async () => {
    const burner = await (await ethers.getContractFactory('LOBurner')).deploy()
    const delegated = l.others[6]
    const deleg = '0xef0100' + burner.address.slice(2).toLowerCase()
    // Cancel: a USDT order owned by an EIP-7702 burner EOA, cancelled by a stranger after the deadline at the lowest
    // passing gas (WVC cold, zero WVC balances).
    await buy(l, delegated, P1(), VC(100))
    const amountIn = await l.usdt.balanceOf(delegated.address)
    const p = {
      tokenIn: LIVE.USDT, tokenOut: LIVE.VINU, recipient: delegated.address, amountIn, minAmountOut: 1, minFillIn: 0,
      keeperFee: FEE, deadline: (await now()) + 3600, nativeIn: false,
    }
    const id = await placeLive(l, p, delegated)
    await network.provider.send('hardhat_setCode', [delegated.address, deleg])
    await network.provider.send('evm_increaseTime', [7200])
    await network.provider.send('evm_mine', [])
    expect(await l.wvc.balanceOf(l.settlement.address)).to.equal(0)
    const cancelTx = { from: l.stranger.address, to: l.settlement.address, data: l.settlement.interface.encodeFunctionData('cancelOrder', [id]) }
    const gasC = await lowestPassingGas(cancelTx)
    const c = await sendExact(cancelTx, gasC)
    expect(c.status).to.equal(1)
    const spareC = await frameSpare(c.hash, 1)
    expect(spareC).to.be.gte(10_000)
    expect(await l.wvc.balanceOf(delegated.address)).to.equal(FEE)
    // Fill, worst case: an ERC-20 order on a route that never touches WVC (USDT -> VIR, pool 0x8FA5…), filled by an
    // EIP-7702 burner EOA at the lowest passing gas, with WVC cold and both WVC balances zero. These are the starting
    // conditions of the local fill/7702-burner case in payout.spec.ts.
    await buy(l, l.trader, P1(), VC(10))
    const usdtIn = await l.usdt.balanceOf(l.trader.address)
    const pVir = path([LIVE.USDT, l.vir], [3000])
    const qVir = await quote(l, l.trader, pVir, LIVE.USDT, usdtIn)
    const pe = {
      tokenIn: LIVE.USDT, tokenOut: l.vir, recipient: l.trader.address, amountIn: usdtIn, minAmountOut: qVir.mul(95).div(100),
      minFillIn: 0, keeperFee: FEE, deadline: (await now()) + 86400, nativeIn: false,
    }
    const idE = await placeLive(l, pe, l.trader)
    const fillerE = l.others[5]
    await network.provider.send('hardhat_setCode', [fillerE.address, deleg])
    expect(await l.wvc.balanceOf(l.settlement.address)).to.equal(0)
    expect(await l.wvc.balanceOf(fillerE.address)).to.equal(0)
    const fillE = { from: fillerE.address, to: l.settlement.address, data: l.settlement.interface.encodeFunctionData('fill', [idE, usdtIn, pVir]) }
    const gasE = await lowestPassingGas(fillE)
    const e = await sendExact(fillE, gasE)
    expect(e.status).to.equal(1)
    const spareE = await frameSpare(e.hash, 1)
    expect(spareE).to.be.gte(10_000)
    expect(await l.wvc.balanceOf(fillerE.address)).to.equal(FEE)
    // Fill, native input: filled by an EIP-7702 burner EOA at the lowest passing gas. Not a worst case: the swap has
    // already touched WVC and the settlement's WVC balance before the payout.
    const { id: id2, p: p2 } = await nativeOrder(l, VC(100))
    const filler = l.others[7]
    await network.provider.send('hardhat_setCode', [filler.address, deleg])
    const fillTx = { from: filler.address, to: l.settlement.address, data: l.settlement.interface.encodeFunctionData('fill', [id2, p2.amountIn, P1()]) }
    const gasF = await lowestPassingGas(fillTx)
    const f = await sendExact(fillTx, gasF)
    expect(f.status).to.equal(1)
    const spareF = await frameSpare(f.hash, 1)
    expect(spareF).to.be.gte(10_000)
    expect(await l.wvc.balanceOf(filler.address)).to.equal(FEE)
    console.log(`      live WVC: cancel spare ${spareC} at ${gasC} gas; ERC-20 fill (WVC untouched) spare ${spareE} at ${gasE} gas; native fill spare ${spareF} at ${gasF} gas`)
  })
})
