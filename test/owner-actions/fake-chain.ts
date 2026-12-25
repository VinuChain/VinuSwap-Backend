// An in-memory stand-in for chain 207's JSON-RPC, for the offline owner-actions tests: synthetic state,
// no network, no recorded chain data. It models only the calls the holder and per-state cases make (VINU and other
// token balances, VINU Transfer logs, code, the OverridableFeeManager and its toggles, TieredDiscount, the pilot pools and the Quoter);
// any other method, contract function or log filter is an error that names it. Defaults, as on chain: an address
// with no entry has no code, nonce 0 and no VINU.
// Like rpc.vinuchain.org it serves state for only the last STATE_WINDOW blocks (older reads fail with "missing trie
// node") and refuses log ranges over 100,000 blocks; the head moves on (to `later.block`) while the VINU Transfer
// history is scanned, so a run that keeps reading at a pin from before the scan fails. In the child processes it also
// refuses a state read at 'latest' (`pinnedReads`): `check.ts pilot` and pilot.ts pin every state read (lib.pinReadsAt;
// the toggles' eth_estimateGas stays at latest and is not checked here), so a read the provider did not move to the
// pinned block fails instead of quietly reading the head. check.ts's other modes do not pin: run them with a lenient
// fake. A state read's block tag must be 'latest' or a hex block number, and a log range's bounds block numbers;
// anything else ('pending', 'earliest', a non-string, ...) is refused.
//
// install() patches JsonRpcProvider.prototype.send: the pinned RPC URL reaches this fake, after the scripts'
// ReadOnlyProvider (scripts/owner-actions/lib.ts) has run its read-only check and block pinning, and any other URL
// is refused, so nothing reaches a network while it is installed. Preloaded with `node -r` (the test's child
// processes), it installs itself, and refuses to start unless the script is in a cache/oa-holder-* copy and
// OA_FAKE_CHAIN names the state file; imported (the Hardhat process) it installs nothing. The scripts never import
// this file, so it cannot change what a real run reads.
import * as fs from 'fs'
import * as path from 'path'
import { ethers } from 'ethers'

const PINNED_RPC = 'https://rpc.vinuchain.org'
const A = (a: string) => ethers.utils.getAddress(a)
const word = (v: ethers.BigNumberish) => ethers.utils.hexZeroPad(ethers.BigNumber.from(v).toHexString(), 32)
const slotOf = (key: string, slot: number) => ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [key, slot]))
const TRANSFER = ethers.utils.id('Transfer(address,address,uint256)')
const POOL_CREATED = ethers.utils.id('PoolCreated(address,address,uint24,int24,address,address)')
const STATE_WINDOW = 13
const LOG_RANGE = 100_000
/** A JSON-RPC error that is not a revert (lib.isRevert is false for it), as the node sends for missing state. */
const rpcError = (message: string) => Object.assign(new Error(message), { error: { code: -32000, message } })
/** A hex block number (a string, not something that only stringifies to one), or an error naming the tag. */
const blockNumber = (tag: unknown, what: string) => {
    if (typeof tag !== 'string' || !/^0x[0-9a-f]+$/i.test(tag)) throw new Error(`fake chain: ${what} ${JSON.stringify(tag)} is not modelled (a block number is)`)
    return parseInt(tag, 16)
}

export type Table = { owner: string; token: string; thresholds: string[]; discounts: number[] }
export type FakeState = {
    block: number
    /** where the head is once the VINU Transfer history has been scanned, and the VINU balances that change from that block on */
    later: { block: number; vinu: Record<string, string> }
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
    /** balances of the other tokens (wei) by token and holder; absent: 0 */
    erc20?: Record<string, Record<string, string>>
    /** pools the Quoter cannot price (it reverts), whatever their liquidity */
    unquotable?: string[]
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
    private head: number
    private at = 0 // the block the current read is at
    constructor(readonly s: FakeState, private readonly pinnedReads = false) { this.head = s.block }

    /** The block a read's tag names: 'latest' is the head (refused with pinnedReads); a block outside the state window fails like the node. */
    private blockOf(tag: string | undefined) {
        const latest = tag === undefined || tag === 'latest'
        if (latest && this.pinnedReads) throw new Error(`fake chain: a state read at ${tag ?? 'no block tag'}, not at the pinned block`)
        const b = latest ? this.head : blockNumber(tag, 'block tag')
        if (b > this.head) throw rpcError(`header not found: block ${b}`)
        if (b <= this.head - STATE_WINDOW) throw rpcError(`missing trie node (block ${b}, head ${this.head})`)
        return b
    }

    /** A storage word from the call's state override (stateDiff), or undefined. */
    private overridden(ov: any, address: string, slot: string): string | undefined {
        const entry = Object.entries(ov || {}).find(([a]) => A(a) === A(address))?.[1] as any
        const hit = Object.entries(entry?.stateDiff || {}).find(([k]) => ethers.utils.hexZeroPad(k, 32).toLowerCase() === slot.toLowerCase())
        return hit ? (hit[1] as string) : undefined
    }
    private vinuOf(a: string, ov: any) {
        const o = this.overridden(ov, this.s.addr.VINU, slotOf(a, this.s.vinuSlot))
        const balances = this.at >= this.s.later.block ? { ...this.s.vinu, ...this.s.later.vinu } : this.s.vinu
        return o !== undefined ? ethers.BigNumber.from(o) : ethers.BigNumber.from(balances[A(a)] ?? '0')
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
        if (s.decimals[to] !== undefined && fn.name === 'balanceOf') return enc('balanceOf', [s.erc20?.[to]?.[A(args[0])] ?? '0'])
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
            const pair = (x: { token0: string; token1: string }) => [A(x.token0), A(x.token1)].join()
            const [pool, pp] = Object.entries(s.pools).find(([, x]) => x.fee === q.fee && [pair({ token0: q.tokenIn, token1: q.tokenOut }), pair({ token0: q.tokenOut, token1: q.tokenIn })].includes(pair(x))) ?? []
            if (!pp || pp.liquidity === '0' || s.unquotable?.map(A).includes(A(pool!))) throw revert()
            // price 1:1; the fee is what the pool's fee manager charges this quote's tx.origin
            const eff = A(pp.feeManager) === A(s.addr.ofm) ? this.ofmFee(pool!, q.fee, from, ov) : this.feeOf(pp.feeManager, q.fee, from, ov)
            return enc(fn.name, [q.amountIn.mul(1_000_000 - eff).div(1_000_000), 0, 0, 100_000])
        }
        throw new Error(`fake chain: no model for eth_call ${fn.name} on ${to}`)
    }

    private logs(f: { address?: string | string[]; topics?: any[]; fromBlock: string; toBlock: string }) {
        const from = blockNumber(f.fromBlock, 'fromBlock')
        const to = blockNumber(f.toBlock, 'toBlock')
        if (to - from + 1 > LOG_RANGE) throw rpcError(`too wide blocks range, the limit is ${LOG_RANGE}`)
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map(a => A(a!))
        const topic = f.topics?.[0]
        // only the event topic is modelled: a filter on an indexed argument would get every log back, so it is refused
        if ((f.topics ?? []).slice(1).some(t => t != null)) throw new Error(`fake chain: no model for eth_getLogs filtering on indexed topics ${JSON.stringify(f.topics)}`)
        const out: any[] = []
        const log = (address: string, block: number, topics: string[], data: string) => out.push({ address, blockNumber: ethers.utils.hexValue(block), topics, data, transactionHash: ethers.constants.HashZero, logIndex: '0x0' })
        if (topic === TRANSFER && addrs.length === 1 && addrs[0] === A(this.s.addr.VINU)) {
            this.head = Math.max(this.head, this.s.later.block) // the full history scan outlasts the state window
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
            case 'eth_blockNumber': return ethers.utils.hexValue(this.head)
            case 'eth_gasPrice': return ethers.utils.hexValue(1_000_000_000)
            case 'eth_estimateGas': return ethers.utils.hexValue(46_500)
            case 'eth_getCode': this.blockOf(params[1]); return s.code[A(params[0])] ?? '0x'
            case 'eth_getTransactionCount': this.blockOf(params[1]); return ethers.utils.hexValue(s.nonces?.[A(params[0])] ?? 0)
            case 'eth_call': this.at = this.blockOf(params[1]); return this.call(params[0], params[2])
            case 'eth_getLogs': return this.logs(params[0])
        }
        throw new Error(`fake chain: no model for ${method}`)
    }
}

/** Routes the pinned RPC URL to `chain` and refuses every other URL until the returned uninstaller runs. */
export function install(chain: FakeChain): () => void {
    const proto = ethers.providers.JsonRpcProvider.prototype
    const original = proto.send
    proto.send = function (this: ethers.providers.JsonRpcProvider, method: string, params: any[]) {
        if (this.connection.url !== PINNED_RPC) return Promise.reject(new Error(`fake chain: ${this.connection.url} is not the pinned RPC ${PINNED_RPC}; refused offline`))
        return chain.send(method, params)
    }
    return () => { proto.send = original }
}

// preloaded (`node -r`: no main module yet), as only the test's child processes load it; imported, it installs nothing
if (require.main === undefined) {
    const file = process.env.OA_FAKE_CHAIN
    // the script must be a test copy in this repo's cache/ (cache/oa-holder-*/scripts/owner-actions/<script>)
    const parts = path.relative(path.resolve(__dirname, '..', '..', 'cache'), path.resolve(process.argv[1] ?? '.')).split(path.sep)
    const inCache = parts.length === 4 && /^oa-holder-./.test(parts[0]) && parts[1] === 'scripts' && parts[2] === 'owner-actions'
    if (!file || !process.argv[1] || !inCache)
        throw new Error(`fake chain: preloaded for ${process.argv[1] ?? 'no script'} with OA_FAKE_CHAIN=${file ?? ''}: needs a script in a cache/oa-holder-* copy and a state file; refusing to start`)
    install(new FakeChain(JSON.parse(fs.readFileSync(file, 'utf8')), true))
}
