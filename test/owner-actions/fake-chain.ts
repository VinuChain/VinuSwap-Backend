// An in-memory stand-in for chain 207's JSON-RPC, for the offline owner-actions tests: synthetic state,
// no network, no recorded chain data. It models only the calls the holder cases make (VINU balances and
// Transfer logs, code, the OverridableFeeManager and its toggles, TieredDiscount, the pilot pools and the Quoter), and
// answers anything else with an error that names the call, so a script can never read a default.
//
// install() patches JsonRpcProvider.prototype.send for the pinned RPC URL only: the scripts' ReadOnlyProvider
// (scripts/owner-actions/lib.ts) still runs its read-only check and block pinning, then reaches this fake
// instead of the network. Loaded with `node -r` and OA_FAKE_CHAIN=<state.json>, it installs itself in a
// child process; the scripts never import this file, so it cannot change what a real run reads.
import * as fs from 'fs'
import { ethers } from 'ethers'

const PINNED_RPC = 'https://rpc.vinuchain.org'
const A = (a: string) => ethers.utils.getAddress(a)
const word = (v: ethers.BigNumberish) => ethers.utils.hexZeroPad(ethers.BigNumber.from(v).toHexString(), 32)
const slotOf = (key: string, slot: number) => ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [key, slot]))
const TRANSFER = ethers.utils.id('Transfer(address,address,uint256)')
const POOL_CREATED = ethers.utils.id('PoolCreated(address,address,uint24,int24,address,address)')

export type Table = { owner: string; token: string; thresholds: string[]; discounts: number[] }
export type FakeState = {
    block: number
    addr: { VINU: string; ofm: string; noDiscount: string; quoter: string; controller: string; factory: string }
    /** runtime code by address (absent: no code, an EOA) */
    code: Record<string, string>
    nonces?: Record<string, number>
    /** VINU balances (wei), and the slot of VINU's balances mapping (what fundVinu probes for) */
    vinu: Record<string, string>
    vinuSlot: number
    transfers: { block: number; from: string; to: string }[]
    tiered: Record<string, Table>
    ofm: { owner: string; defaultFeeManager: string; overrides: Record<string, string> }
    controllerDefault: string
    pools: Record<string, { token0: string; token1: string; fee: number; liquidity: string; feeManager: string; createdBlock: number }>
    decimals: Record<string, number>
}

const ABI = new ethers.utils.Interface([
    'function balanceOf(address) view returns (uint256)',
    'function decimals() view returns (uint8)',
    'function owner() view returns (address)',
    'function token() view returns (address)',
    'function thresholds(uint256) view returns (uint256)',
    'function discounts(uint256) view returns (uint16)',
    'function computeFee(uint24) view returns (uint24)',
    'function defaultFeeManager() view returns (address)',
    'function feeManagerOverride(address) view returns (address)',
    'function setFeeManagerOverride(address pool, address newFeeManager)',
    'function token0() view returns (address)',
    'function token1() view returns (address)',
    'function fee() view returns (uint24)',
    'function liquidity() view returns (uint128)',
    'function feeManager() view returns (address)',
    'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
])
const CONTROLLER = new ethers.utils.Interface(['function defaultFeeManager(address) view returns (address)'])

/** A revert in the shape lib.isRevert reads (a JSON-RPC error with code 3), with an Error(string) reason if given. */
const revert = (reason?: string) => Object.assign(new Error('execution reverted'), { error: { code: 3, message: 'execution reverted', data: reason ? '0x08c379a0' + ethers.utils.defaultAbiCoder.encode(['string'], [reason]).slice(2) : '0x' } })
/** Storage slot of TieredDiscount.thresholds[i] (the array at slot 2), the slot pilot.ts overrides. */
const thresholdSlot = (i: number) => ethers.utils.hexZeroPad(ethers.BigNumber.from(ethers.utils.keccak256(word(2))).add(i).toHexString(), 32)

export class FakeChain {
    readonly calls: { method: string; params: any[] }[] = []
    constructor(readonly s: FakeState) {}

    /** A storage word from the call's state override (stateDiff), or undefined. */
    private overridden(ov: any, address: string, slot: string): string | undefined {
        const entry = Object.entries(ov || {}).find(([a]) => A(a) === A(address))?.[1] as any
        const hit = Object.entries(entry?.stateDiff || {}).find(([k]) => ethers.utils.hexZeroPad(k, 32).toLowerCase() === slot.toLowerCase())
        return hit ? (hit[1] as string) : undefined
    }
    private vinuOf(a: string, ov: any) {
        const o = this.overridden(ov, this.s.addr.VINU, slotOf(a, this.s.vinuSlot))
        return o !== undefined ? ethers.BigNumber.from(o) : ethers.BigNumber.from(this.s.vinu[A(a)] ?? '0')
    }
    private overrideOf(pool: string, ov: any) {
        const o = this.overridden(ov, this.s.addr.ofm, slotOf(pool, 3))
        return o !== undefined ? A(ethers.utils.hexDataSlice(o, 12)) : A(this.s.ofm.overrides[A(pool)] ?? ethers.constants.AddressZero)
    }
    /** The fee `manager` charges a swap whose tx.origin is `origin` (TieredDiscount walks its tiers until one is missed). */
    private feeOf(manager: string, fee: number, origin: string, ov: any): number {
        if (A(manager) === A(this.s.addr.noDiscount)) return fee
        const t = this.s.tiered[A(manager)]
        if (!t) throw new Error(`fake chain: no fee manager modelled at ${manager}`)
        const bal = this.vinuOf(origin, ov)
        let d = 0
        for (let i = 0; i < t.thresholds.length && bal.gte(this.threshold(manager, i, ov)); i++) d = t.discounts[i]
        return Math.floor((fee * (10000 - d)) / 10000)
    }
    private threshold(td: string, i: number, ov: any) {
        const o = this.overridden(ov, td, thresholdSlot(i))
        return o !== undefined ? ethers.BigNumber.from(o) : ethers.BigNumber.from(this.s.tiered[A(td)].thresholds[i])
    }
    /** What the OverridableFeeManager returns to `pool`: its override, or the default manager. */
    private ofmFee(pool: string, fee: number, origin: string, ov: any) {
        const o = this.overrideOf(pool, ov)
        return this.feeOf(o === ethers.constants.AddressZero ? this.s.ofm.defaultFeeManager : o, fee, origin, ov)
    }

    private call(tx: { from?: string; to: string; data: string }, ov: any): string {
        const to = A(tx.to)
        const from = A(tx.from ?? ethers.constants.AddressZero)
        const s = this.s
        const enc = (fn: string, v: any[]) => ABI.encodeFunctionResult(fn, v)
        if (to === A(s.addr.controller) && tx.data.startsWith(CONTROLLER.getSighash('defaultFeeManager'))) return CONTROLLER.encodeFunctionResult('defaultFeeManager', [s.controllerDefault])
        let fn: ethers.utils.FunctionFragment
        try { fn = ABI.getFunction(tx.data.slice(0, 10)) } catch { throw new Error(`fake chain: no model for eth_call ${tx.data.slice(0, 10)} on ${to}`) }
        const args = ABI.decodeFunctionData(fn, tx.data)
        if (to === A(s.addr.VINU)) {
            if (fn.name === 'balanceOf') return enc('balanceOf', [this.vinuOf(args[0], ov)])
            if (fn.name === 'decimals') return enc('decimals', [18])
        }
        if (s.decimals[to] !== undefined && fn.name === 'decimals') return enc('decimals', [s.decimals[to]])
        if (to === A(s.addr.ofm)) {
            const slot0 = this.overridden(ov, to, word(0))
            const owner = slot0 !== undefined ? A(ethers.utils.hexDataSlice(slot0, 12)) : A(s.ofm.owner)
            if (fn.name === 'owner') return enc('owner', [owner])
            if (fn.name === 'setFeeManagerOverride') {
                if (from !== owner) throw revert('Ownable: caller is not the owner')
                return '0x'
            }
            if (fn.name === 'defaultFeeManager') return enc(fn.name, [s.ofm.defaultFeeManager])
            if (fn.name === 'feeManagerOverride') return enc(fn.name, [this.overrideOf(args[0], ov)])
            if (fn.name === 'computeFee') return enc(fn.name, [this.ofmFee(from, args[0], from, ov)]) // msg.sender = tx.origin = the pool
        }
        const t = s.tiered[to]
        if (t) {
            if (fn.name === 'owner') return enc(fn.name, [t.owner])
            if (fn.name === 'token') return enc(fn.name, [t.token])
            if (fn.name === 'thresholds' || fn.name === 'discounts') {
                const i = args[0].toNumber()
                if (i >= t.thresholds.length) throw revert()
                return enc(fn.name, [fn.name === 'thresholds' ? this.threshold(to, i, ov) : t.discounts[i]])
            }
            if (fn.name === 'computeFee') return enc(fn.name, [this.feeOf(to, args[0], from, ov)])
        }
        if (to === A(s.addr.noDiscount) && fn.name === 'computeFee') return enc(fn.name, [args[0]])
        const p = s.pools[to]
        if (p && ['token0', 'token1', 'fee', 'liquidity', 'feeManager'].includes(fn.name)) return enc(fn.name, [(p as any)[fn.name]])
        if (to === A(s.addr.quoter) && fn.name === 'quoteExactInputSingle') {
            const q = args[0]
            const [pool, pp] = Object.entries(s.pools).find(([, x]) => x.fee === q.fee && [x.token0, x.token1].map(A).includes(A(q.tokenIn)) && [x.token0, x.token1].map(A).includes(A(q.tokenOut))) ?? []
            if (!pp || pp.liquidity === '0') throw revert()
            // price 1:1; the fee is what the pool's fee manager charges this quote's tx.origin
            const eff = A(pp.feeManager) === A(s.addr.ofm) ? this.ofmFee(pool!, q.fee, from, ov) : this.feeOf(pp.feeManager, q.fee, from, ov)
            return enc(fn.name, [q.amountIn.mul(1_000_000 - eff).div(1_000_000), 0, 0, 100_000])
        }
        throw new Error(`fake chain: no model for eth_call ${fn.name} on ${to}`)
    }

    private logs(f: { address?: string | string[]; topics?: any[]; fromBlock: string; toBlock: string }) {
        const from = parseInt(f.fromBlock, 16)
        const to = parseInt(f.toBlock, 16)
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map(a => A(a!))
        const topic = f.topics?.[0]
        const out: any[] = []
        const log = (address: string, block: number, topics: string[], data: string) => out.push({ address, blockNumber: ethers.utils.hexValue(block), topics, data, transactionHash: ethers.constants.HashZero, logIndex: '0x0' })
        if (topic === TRANSFER && addrs.length === 1 && addrs[0] === A(this.s.addr.VINU)) {
            for (const t of this.s.transfers) if (t.block >= from && t.block <= to) log(this.s.addr.VINU, t.block, [TRANSFER, ethers.utils.hexZeroPad(t.from, 32), ethers.utils.hexZeroPad(t.to, 32)], word(1))
        } else if (topic === POOL_CREATED && addrs.length === 1 && addrs[0] === A(this.s.addr.factory)) {
            for (const [pool, p] of Object.entries(this.s.pools)) {
                if (p.createdBlock < from || p.createdBlock > to) continue
                log(this.s.addr.factory, p.createdBlock, [POOL_CREATED, ethers.utils.hexZeroPad(p.token0, 32), ethers.utils.hexZeroPad(p.token1, 32), word(p.fee)], ethers.utils.defaultAbiCoder.encode(['int24', 'address', 'address'], [60, p.feeManager, pool]))
            }
        } else throw new Error(`fake chain: no model for eth_getLogs ${JSON.stringify(f)}`)
        return out
    }

    async send(method: string, params: any[]): Promise<any> {
        this.calls.push({ method, params })
        const s = this.s
        switch (method) {
            case 'eth_chainId': return '0xcf'
            case 'eth_blockNumber': return ethers.utils.hexValue(s.block)
            case 'eth_gasPrice': return ethers.utils.hexValue(1_000_000_000)
            case 'eth_estimateGas': return ethers.utils.hexValue(46_500)
            case 'eth_getCode': return s.code[A(params[0])] ?? '0x'
            case 'eth_getTransactionCount': return ethers.utils.hexValue(s.nonces?.[A(params[0])] ?? 0)
            case 'eth_call': return this.call(params[0], params[2])
            case 'eth_getLogs': return this.logs(params[0])
        }
        throw new Error(`fake chain: no model for ${method}`)
    }
}

/** Routes the pinned RPC URL to `chain` (every other provider is untouched); returns the uninstaller. */
export function install(chain: FakeChain): () => void {
    const proto = ethers.providers.JsonRpcProvider.prototype
    const original = proto.send
    proto.send = function (this: ethers.providers.JsonRpcProvider, method: string, params: any[]) {
        return this.connection.url === PINNED_RPC ? chain.send(method, params) : original.call(this, method, params)
    }
    return () => { proto.send = original }
}

if (process.env.OA_FAKE_CHAIN) install(new FakeChain(JSON.parse(fs.readFileSync(process.env.OA_FAKE_CHAIN, 'utf8'))))
