// Chain-207 fork helpers. A fork is read-only: it reads live state through the public RPC and never sends
// anything to the chain. The RPC keeps only ~10 blocks of state (spec F13), so every scenario (one mocha test) forks
// the latest block afresh and finishes within about a minute; the transactions inside one scenario run in order on
// that one fork. LO_FORK_BLOCK pins the block instead (the same block for every scenario of the run), which works only
// through an archive node given as VINUSWAP_RPC_URL. The upstream must report chain id 207.
import { ethers, network } from 'hardhat'
import { BigNumber, Contract, utils } from 'ethers'
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers'
import { KEEPER_FEE, encodePath } from './fixture'
import { Tx, sendExact } from './gas'

export const RPC = process.env.VINUSWAP_RPC_URL || 'https://rpc.vinuchain.org'
export const FORK_ENABLED = process.env.LO_FORK === '1'
// A function, so that scripts outside mocha can import this file.
export const describeFork = (title: string, fn: (this: Mocha.Suite) => void) => (FORK_ENABLED ? describe : describe.skip)(title, fn)

export const LIVE = {
  ROUTER: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
  WVC: '0xEd8c5530a0A086a12f57275728128a60DFf04230',
  FACTORY: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
  CONTROLLER: '0x47fF80713b1d66DdA47237AB374F3080E2075528',
  OVERRIDABLE_FEE_MANAGER: '0xA15770c5692646667c195446996e1fE9D210374c',
  DEPLOYER_EOA: '0x12BD0b15D5010De455DCe7944265Fe1D35a84023',
  USDT: '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41',
  VINU: '0x00c1E515EA9579856304198EFb15f525A0bb50f6',
  POOL_USDT_WVC: '0x2f50d5E141A5B9F148187008DE4795A4Be407112', // fee 3000
  POOL_VINU_WVC: '0x5174703D6Ae67c044459bC41E55019A03b52B9cC', // fee 10000
  POOL_VIR_USDT: '0x8FA509030Ea314Af24bc3Bd5D7AB6bDD81cdbe5A', // fee 3000
}

export const CHAIN_ID = 207

export const VC = (n: number | string) => utils.parseEther(String(n))
export const P1 = () => encodePath([LIVE.WVC, LIVE.USDT], [3000]) // single hop, USDT/WVC 0x2f50...
export const P2 = () => encodePath([LIVE.USDT, LIVE.WVC, LIVE.VINU], [3000, 10000]) // two hops via WVC
// Three hops through pools with live liquidity. VINU/VIR 0xd93f… has zero in-range liquidity on chain 207, so the
// three-hop route runs VINU -> WVC -> USDT -> VIR.
export const P3 = (vir: string) => encodePath([LIVE.VINU, LIVE.WVC, LIVE.USDT, vir], [10000, 3000, 3000])
export const P_WVC_VINU = () => encodePath([LIVE.WVC, LIVE.VINU], [10000])

export interface Upstream {
  number: number
  hash: string
}

// A provenance check of ours failed (wrong chain, bad LO_FORK_BLOCK, a fork whose hash is not upstream's). These are
// never retried: forking again cannot fix them.
export class ForkCheckError extends Error {}

export interface Rpc {
  send(method: string, params: unknown[]): Promise<any>
}

// Stops unless `rpc` reports chain id 207, so nothing measured elsewhere is attributed to chain 207.
async function requireChain207(rpc: Rpc) {
  const id = Number(await rpc.send('eth_chainId', []))
  if (id !== CHAIN_ID) throw new ForkCheckError(`the upstream RPC reports chain id ${id}, not ${CHAIN_ID}`)
}

// The upstream chain-207 block to measure at: LO_FORK_BLOCK if set (an archive node is needed for anything older than
// about 10 blocks, spec F13), otherwise the latest. Returned with its hash and timestamp.
export async function upstreamBlock(remote: Rpc = new ethers.providers.StaticJsonRpcProvider(RPC, CHAIN_ID)): Promise<Upstream & { timestamp: number }> {
  const pinned = process.env.LO_FORK_BLOCK
  if (pinned !== undefined && (!/^[0-9]+$/.test(pinned) || !Number.isSafeInteger(Number(pinned)))) throw new ForkCheckError(`LO_FORK_BLOCK must be a block number, got "${pinned}"`)
  await requireChain207(remote)
  const number = pinned !== undefined ? Number(pinned) : Number(await remote.send('eth_blockNumber', []))
  const block = await remote.send('eth_getBlockByNumber', [utils.hexValue(number), false])
  if (!block || !block.hash) throw new Error(`chain 207 returned no block ${number}`)
  return { number, hash: block.hash, timestamp: Number(block.timestamp) }
}

// Resets Hardhat to a fork of `u` and checks that Hardhat's copy of that block has the same hash.
export async function forkAt(u: Upstream) {
  await network.provider.request({ method: 'hardhat_reset', params: [{ forking: { jsonRpcUrl: RPC, blockNumber: u.number } }] })
  const local = await network.provider.send('eth_getBlockByNumber', [utils.hexValue(u.number), false])
  if (!local || local.hash !== u.hash) throw new ForkCheckError(`fork of block ${u.number}: hash ${local?.hash} is not chain 207's ${u.hash}`)
}

// Forks the latest chain-207 block (or LO_FORK_BLOCK) and returns it with its hash, so a report can name the exact
// upstream state it measured.
export async function forkUpstream(): Promise<Upstream> {
  const { number, hash } = await upstreamBlock()
  await forkAt({ number, hash })
  // Execute in a new local block: Hardhat has no hardfork history for chain 207's own blocks.
  await network.provider.send('evm_mine', [])
  return { number, hash }
}

// Runs fork setup up to `attempts` times. Mocha does not retry a failed hook, so a transient RPC failure (a timeout,
// a rate limit, state that left the ~10-block window) is retried here by forking afresh; a ForkCheckError is not.
export async function withSetupRetries<T>(setup: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await setup()
    } catch (e) {
      if (e instanceof ForkCheckError || i >= attempts) throw e
      console.warn(`    fork setup attempt ${i} of ${attempts} failed, forking afresh: ${(e as Error).message.split('\n')[0]}`)
    }
  }
}

// The upstream block a scenario forked, with the live router's VC balance there (wei, decimal) before liveStack set
// it to 0, so a report shows whether the zeroing changed anything at the measured block.
export interface ForkedUpstream extends Upstream {
  routerVc: string
}

// A fresh fork and settlement for one scenario.
export async function freshLive(): Promise<{ upstream: ForkedUpstream; l: Live }> {
  return withSetupRetries(async () => {
    const upstream = await forkUpstream()
    const l = await liveStack()
    return { upstream: { ...upstream, routerVc: l.routerVcAtFork.toString() }, l }
  })
}

export async function unfork() {
  await network.provider.request({ method: 'hardhat_reset', params: [] })
}

export async function snapshot(): Promise<string> {
  return network.provider.send('evm_snapshot', [])
}

export async function revert(id: string) {
  await network.provider.send('evm_revert', [id])
}

export async function impersonate(addr: string, fund = utils.parseEther('100')): Promise<SignerWithAddress> {
  await network.provider.send('hardhat_impersonateAccount', [addr])
  await network.provider.send('hardhat_setBalance', [addr, utils.hexValue(fund)])
  return ethers.getSigner(addr)
}

export interface Live {
  owner: SignerWithAddress
  trader: SignerWithAddress
  keeper: SignerWithAddress
  stranger: SignerWithAddress
  others: SignerWithAddress[]
  router: Contract
  wvc: Contract
  usdt: Contract
  vinu: Contract
  vir: string
  settlement: Contract
  routerVcAtFork: BigNumber
}

// Deploys a fresh settlement against the live router, WVC and factory, unpaused, owned by signer 0. The live router's
// VC balance is set to 0 on the local fork first: VC that someone left in the router pays a WVC-input first hop itself
// and makes a plain fill revert EscrowViolation (T18), so the ordinary measurements start from a clean router whatever
// the upstream block holds. `routerVcAtFork` records what it held (freshLive passes it on, and the gas report records
// and renders it per row); the T18 scenarios put VC back explicitly.
async function liveStack(): Promise<Live> {
  const [owner, trader, keeper, stranger, ...others] = await ethers.getSigners()
  const routerVcAtFork = await ethers.provider.getBalance(LIVE.ROUTER)
  await network.provider.send('hardhat_setBalance', [LIVE.ROUTER, '0x0'])
  const router = await ethers.getContractAt('SwapRouter', LIVE.ROUTER)
  const wvc = await ethers.getContractAt('WETH9', LIVE.WVC)
  const usdt = await ethers.getContractAt('LOTestToken', LIVE.USDT)
  const vinu = await ethers.getContractAt('LOTestToken', LIVE.VINU)
  const virPool = await ethers.getContractAt('VinuSwapPool', LIVE.POOL_VIR_USDT)
  const t0 = await virPool.token0()
  const vir = t0.toLowerCase() === LIVE.USDT.toLowerCase() ? await virPool.token1() : t0
  const Settlement = await ethers.getContractFactory('LimitOrderSettlement')
  const settlement = await Settlement.connect(owner).deploy(LIVE.ROUTER, LIVE.WVC, LIVE.FACTORY, owner.address)
  await settlement.connect(owner).unpause()
  return { owner, trader, keeper, stranger, others, router, wvc, usdt, vinu, vir, settlement, routerVcAtFork }
}

export async function now(): Promise<number> {
  return (await ethers.provider.getBlock('latest')).timestamp
}

// Buys `token` with `vc` VC through the live router (WVC -> token along `p`), for `who`.
export async function buy(l: Live, who: SignerWithAddress, p: string, vc: BigNumber) {
  await l.wvc.connect(who).deposit({ value: vc })
  await l.wvc.connect(who).approve(l.router.address, vc)
  await l.router.connect(who).exactInput({ path: p, recipient: who.address, deadline: (await now()) + 600, amountIn: vc, amountOutMinimum: 0 })
}

// What the live router would deliver for `amountIn` of `tokenIn` along `p` right now, simulated from `who`, which
// must hold the tokens (WVC is wrapped for it first).
export async function quote(l: Live, who: SignerWithAddress, p: string, tokenIn: string, amountIn: BigNumber): Promise<BigNumber> {
  if (tokenIn.toLowerCase() === LIVE.WVC.toLowerCase()) await l.wvc.connect(who).deposit({ value: amountIn })
  const token = await ethers.getContractAt('LOTestToken', tokenIn)
  await token.connect(who).approve(l.router.address, amountIn)
  const out = await l.router.connect(who).callStatic.exactInput({ path: p, recipient: who.address, deadline: (await now()) + 600, amountIn, amountOutMinimum: 0 })
  await token.connect(who).approve(l.router.address, 0)
  return out
}

// The placeOrder transaction of `p` from `from`, which first approves exactly amountIn for ERC-20 input.
export async function placeTx(l: Live, p: any, from: SignerWithAddress): Promise<Tx> {
  const value = p.nativeIn ? BigNumber.from(p.amountIn).add(p.keeperFee) : BigNumber.from(p.keeperFee)
  if (!p.nativeIn) {
    const t = await ethers.getContractAt('LOTestToken', p.tokenIn)
    await (await t.connect(from).approve(l.settlement.address, p.amountIn)).wait()
  }
  return { from: from.address, to: l.settlement.address, data: l.settlement.interface.encodeFunctionData('placeOrder', [p]), value }
}

// Places `p` from `from` and returns the order id.
export async function placeLive(l: Live, p: any, from: SignerWithAddress): Promise<BigNumber> {
  const id = await l.settlement.nextOrderId()
  const { hash, status } = await sendExact(await placeTx(l, p, from), 1_000_000)
  if (status !== 1) throw new Error(`placeOrder reverted: ${hash}`)
  return id
}

// Places a native-VC order from the trader selling `vc` VC for USDT at `limitPercent`% of the current quote.
export async function nativeOrder(l: Live, vc: BigNumber, overrides: any = {}, limitPercent = 95) {
  const q = await quote(l, l.others[8], P1(), LIVE.WVC, vc)
  const p = {
    tokenIn: LIVE.WVC, tokenOut: LIVE.USDT, recipient: l.trader.address, amountIn: vc, minAmountOut: q.mul(limitPercent).div(100),
    minFillIn: 0, keeperFee: KEEPER_FEE, deadline: (await now()) + 86400, nativeIn: true, ...overrides,
  }
  return { id: await placeLive(l, p, l.trader), p }
}
