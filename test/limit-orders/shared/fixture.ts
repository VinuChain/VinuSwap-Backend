// Shared local fixture for the limit-order settlement suite (spec docs/limit-orders/limit-order-settlement.md).
// It deploys the repo's own VinuSwap stack: WVC (WETH9), VinuSwapFactory, the real SwapRouter and the
// NonfungiblePositionManager (for liquidity), plus test tokens, pools with per-pool fee managers, and an unpaused
// LimitOrderSettlement owned by `owner`.
import { ethers } from 'hardhat'
import { time } from '@nomicfoundation/hardhat-network-helpers'
import { BigNumber, BigNumberish, Contract, constants, utils } from 'ethers'
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'
import { encodePath as encodePathWithFees } from '../../periphery/shared/path'
import { FAR_DEADLINE, noZeroBytes } from '../../shared/stable-calldata'

const FEE = 3000
const TICK_SPACING = 60
export const DAY = 24 * 60 * 60
export const MAX_LIFETIME = 180 * DAY
export const E18 = BigNumber.from(10).pow(18)
export const KEEPER_FEE = utils.parseEther('0.03') // the default keeper fee of a test order
export const Status = { None: 0, Open: 1, Filled: 2, Cancelled: 3, Expired: 4 }

// A path whose hops all charge FEE unless `fees` is given.
export function encodePath(tokens: string[], fees: number[] = new Array(tokens.length - 1).fill(FEE)): string {
  return encodePathWithFees(tokens, fees)
}

// The 4-byte selector of a settlement custom error.
export function errorSelector(settlement: Contract, name: string): string {
  return settlement.interface.getSighash(settlement.interface.getError(name))
}

interface PlaceParams {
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
async function fund(s: Stack, token: Contract, who: SignerWithAddress, amount: BigNumberish) {
  if (token.address === s.wvc.address) {
    await s.wvc.connect(who).deposit({ value: amount })
  } else {
    await token.mint(who.address, amount)
  }
}

// Creates a pool (owner-only on VinuSwapFactory) with FEE and TICK_SPACING, initialises it at 1:1 and mints
// liquidity from `s.lp` over [tickLower, tickUpper] (full range by default).
export async function createPool(
  s: Stack,
  tokenX: Contract,
  tokenY: Contract,
  opts: {
    feeManager?: string
    liquidity?: BigNumberish
    tickLower?: number
    tickUpper?: number
  } = {}
): Promise<Contract> {
  const [t0, t1] = tokenX.address.toLowerCase() < tokenY.address.toLowerCase() ? [tokenX, tokenY] : [tokenY, tokenX]
  await s.factory.createPool(t0.address, t1.address, FEE, TICK_SPACING, opts.feeManager ?? s.noDiscount.address)
  const poolAddress = await s.factory.getPool(t0.address, t1.address, FEE)
  const pool = await ethers.getContractAt('VinuSwapPool', poolAddress)
  await pool.initialize(BigNumber.from(2).pow(96))
  const amount = BigNumber.from(opts.liquidity ?? E18.mul(1_000))
  for (const t of [t0, t1]) {
    await fund(s, t, s.lp, amount)
    await t.connect(s.lp).approve(s.nfpm.address, constants.MaxUint256)
  }
  await s.nfpm.connect(s.lp).mint({
    token0: t0.address,
    token1: t1.address,
    fee: FEE,
    tickLower: opts.tickLower ?? Math.ceil(-887272 / TICK_SPACING) * TICK_SPACING,
    tickUpper: opts.tickUpper ?? Math.floor(887272 / TICK_SPACING) * TICK_SPACING,
    amount0Desired: amount,
    amount1Desired: amount,
    amount0Min: 0,
    amount1Min: 0,
    recipient: s.lp.address,
    deadline: FAR_DEADLINE,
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
    keeperFee: KEEPER_FEE,
    // Relative to the chain clock (tests expire orders), with no zero byte, so placeOrder's calldata gas repeats (#126).
    // Up to 18 h 16 min 33 s past a day: a test that expires the order moves to p.deadline, or by at least 2 days.
    deadline: noZeroBytes((await time.latest()) + DAY),
    nativeIn: false,
    ...overrides,
  }
}

// For ERC-20 input, funds `from` and approves exactly amountIn. Places the order and returns its id.
export async function place(s: Stack, params: PlaceParams, from: SignerWithAddress = s.trader): Promise<BigNumber> {
  const value = params.nativeIn
    ? BigNumber.from(params.amountIn).add(params.keeperFee)
    : BigNumber.from(params.keeperFee)
  if (!params.nativeIn) {
    const token = await ethers.getContractAt('LOTestToken', params.tokenIn)
    await fund(s, token, from, params.amountIn)
    await token.connect(from).approve(s.settlement.address, params.amountIn)
  }
  const id = await s.settlement.nextOrderId()
  await s.settlement.connect(from).placeOrder(params, { value })
  return id
}
