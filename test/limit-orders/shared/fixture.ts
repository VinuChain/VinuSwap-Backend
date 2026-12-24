// Shared local fixture for the limit-order settlement suite (spec docs/limit-orders/limit-order-settlement.md).
// It deploys the repo's own VinuSwap stack: WVC (WETH9), VinuSwapFactory, the real SwapRouter and the
// NonfungiblePositionManager (for liquidity), plus test tokens, pools with per-pool fee managers, and an unpaused
// LimitOrderSettlement owned by `owner`.
import { ethers, network } from 'hardhat'
import { BigNumber, BigNumberish, Contract, constants, utils } from 'ethers'
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'

export const FEE = 3000
export const TICK_SPACING = 60
export const MIN_TICK = -887220 // getMinTick(60)
export const MAX_TICK = 887220
export const U128_MAX = BigNumber.from(2).pow(128).sub(1)
export const DAY = 24 * 60 * 60
export const MAX_LIFETIME = 180 * DAY
export const E18 = BigNumber.from(10).pow(18)

export function encodePath(tokens: string[], fees: number[] = new Array(tokens.length - 1).fill(FEE)): string {
  if (tokens.length !== fees.length + 1) throw new Error('path/fee lengths do not match')
  let encoded = '0x'
  for (let i = 0; i < fees.length; i++) {
    encoded += tokens[i].slice(2) + fees[i].toString(16).padStart(6, '0')
  }
  return (encoded + tokens[tokens.length - 1].slice(2)).toLowerCase()
}

// sqrt(reserve1 / reserve0) * 2^96, as the periphery tests compute it.
export function encodePriceSqrt(reserve1: BigNumberish, reserve0: BigNumberish): BigNumber {
  const bn = require('bignumber.js')
  const BN = bn.BigNumber ?? bn
  BN.config({ EXPONENTIAL_AT: 999999, DECIMAL_PLACES: 40 })
  return BigNumber.from(
    new BN(reserve1.toString()).div(reserve0.toString()).sqrt().multipliedBy(new BN(2).pow(96)).integerValue(3).toString()
  )
}

export async function latestTimestamp(): Promise<number> {
  return (await ethers.provider.getBlock('latest')).timestamp
}

export async function increaseTime(seconds: number) {
  await network.provider.send('evm_increaseTime', [seconds])
  await network.provider.send('evm_mine', [])
}

export interface PlaceParams {
  tokenIn: string
  tokenOut: string
  recipient: string
  amountIn: BigNumberish
  minAmountOut: BigNumberish
  minFillIn: BigNumberish
  keeperFee: BigNumberish
  deadline: BigNumberish
  nativeIn: boolean
}

export interface Stack {
  owner: SignerWithAddress
  trader: SignerWithAddress
  keeper: SignerWithAddress
  stranger: SignerWithAddress
  lp: SignerWithAddress
  others: SignerWithAddress[]
  wvc: Contract
  factory: Contract
  router: Contract
  nfpm: Contract
  noDiscount: Contract
  settlement: Contract
  tokenA: Contract
  tokenB: Contract
  tokenC: Contract
}

export async function deployStack(): Promise<Stack> {
  const [owner, trader, keeper, stranger, lp, ...others] = await ethers.getSigners()
  const wvc = await (await ethers.getContractFactory('WETH9')).deploy()
  const factory = await (await ethers.getContractFactory('VinuSwapFactory')).deploy()
  const router = await (await ethers.getContractFactory('SwapRouter')).deploy(factory.address, wvc.address)
  const nfpm = await (await ethers.getContractFactory('NonfungiblePositionManager')).deploy(
    factory.address,
    wvc.address,
    owner.address
  )
  const noDiscount = await (await ethers.getContractFactory('NoDiscount')).deploy()
  const Token = await ethers.getContractFactory('LOTestToken')
  const tokenA = await Token.deploy('A')
  const tokenB = await Token.deploy('B')
  const tokenC = await Token.deploy('C')
  const settlement = await deploySettlement(router.address, wvc.address, factory.address, owner)
  await settlement.connect(owner).unpause()
  return { owner, trader, keeper, stranger, lp, others, wvc, factory, router, nfpm, noDiscount, settlement, tokenA, tokenB, tokenC }
}

export async function deploySettlement(router: string, wvc: string, factory: string, owner: SignerWithAddress) {
  const Settlement = await ethers.getContractFactory('LimitOrderSettlement')
  return Settlement.connect(owner).deploy(router, wvc, factory, owner.address)
}

// Funds `who` with `amount` of `token`: WETH9 is wrapped from VC, test tokens are minted.
export async function fund(s: Stack, token: Contract, who: SignerWithAddress, amount: BigNumberish) {
  if (token.address === s.wvc.address) {
    await s.wvc.connect(who).deposit({ value: amount })
  } else {
    await token.mint(who.address, amount)
  }
}

// Creates a pool (owner-only on VinuSwapFactory), initialises it at `price` (token1 per token0) and mints
// liquidity from `s.lp` over [tickLower, tickUpper] (full range by default).
export async function createPool(
  s: Stack,
  tokenX: Contract,
  tokenY: Contract,
  opts: {
    feeManager?: string
    liquidity?: BigNumberish
    price?: [BigNumberish, BigNumberish]
    tickLower?: number
    tickUpper?: number
    fee?: number
    tickSpacing?: number
  } = {}
): Promise<Contract> {
  const [t0, t1] = tokenX.address.toLowerCase() < tokenY.address.toLowerCase() ? [tokenX, tokenY] : [tokenY, tokenX]
  const fee = opts.fee ?? FEE
  const tickSpacing = opts.tickSpacing ?? TICK_SPACING
  await s.factory.createPool(t0.address, t1.address, fee, tickSpacing, opts.feeManager ?? s.noDiscount.address)
  const poolAddress = await s.factory.getPool(t0.address, t1.address, fee)
  const pool = await ethers.getContractAt('VinuSwapPool', poolAddress)
  const [r1, r0] = opts.price ?? [1, 1]
  await pool.initialize(encodePriceSqrt(r1, r0))
  const amount = BigNumber.from(opts.liquidity ?? E18.mul(1_000))
  for (const t of [t0, t1]) {
    await fund(s, t, s.lp, amount)
    await t.connect(s.lp).approve(s.nfpm.address, constants.MaxUint256)
  }
  await s.nfpm.connect(s.lp).mint({
    token0: t0.address,
    token1: t1.address,
    fee,
    tickLower: opts.tickLower ?? Math.ceil(-887272 / tickSpacing) * tickSpacing,
    tickUpper: opts.tickUpper ?? Math.floor(887272 / tickSpacing) * tickSpacing,
    amount0Desired: amount,
    amount1Desired: amount,
    amount0Min: 0,
    amount1Min: 0,
    recipient: s.lp.address,
    deadline: (await latestTimestamp()) + 3600,
  })
  return pool
}

export async function defaultParams(s: Stack, overrides: Partial<PlaceParams> = {}): Promise<PlaceParams> {
  return {
    tokenIn: s.tokenA.address,
    tokenOut: s.tokenB.address,
    recipient: s.trader.address,
    amountIn: E18,
    minAmountOut: E18.mul(9).div(10),
    minFillIn: 0,
    keeperFee: utils.parseEther('0.03'),
    deadline: (await latestTimestamp()) + DAY,
    nativeIn: false,
    ...overrides,
  }
}

// Places an order from `from` (approving exactly amountIn for ERC-20 input) and returns its id.
export async function place(
  s: Stack,
  params: PlaceParams,
  from: SignerWithAddress = s.trader,
  opts: { fund?: boolean } = {}
): Promise<BigNumber> {
  const value = params.nativeIn
    ? BigNumber.from(params.amountIn).add(params.keeperFee)
    : BigNumber.from(params.keeperFee)
  if (!params.nativeIn) {
    const token = await ethers.getContractAt('LOTestToken', params.tokenIn)
    if (opts.fund !== false) {
      if (params.tokenIn === s.wvc.address) await s.wvc.connect(from).deposit({ value: params.amountIn })
      else await token.mint(from.address, params.amountIn)
    }
    await token.connect(from).approve(s.settlement.address, params.amountIn)
  }
  const id = await s.settlement.nextOrderId()
  await s.settlement.connect(from).placeOrder(params, { value })
  return id
}

export async function balanceOf(token: Contract | string, who: string): Promise<BigNumber> {
  const c = typeof token === 'string' ? await ethers.getContractAt('LOTestToken', token) : token
  return c.balanceOf(who)
}

export async function settlementError(name: string): Promise<string> {
  const s = await ethers.getContractFactory('LimitOrderSettlement')
  return s.interface.getSighash(s.interface.getError(name))
}
