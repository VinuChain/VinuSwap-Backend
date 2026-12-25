// Read-only JSON-RPC helpers for the owner-actions survey. No signer is ever
// constructed: the provider refuses every method outside READ_METHODS, so these
// scripts cannot send a transaction even by mistake.
import { ethers } from 'ethers'
import * as fs from 'fs'
import * as path from 'path'

// Pinned, never read from the environment: VINUSWAP_RPC_URL (the deploy and fork variable) or any other
// shell value must not decide which chain state the evidence, the audit and the gates read.
export const RPC_URL = 'https://rpc.vinuchain.org'
export const CHAIN_ID = 207
const LOG_RANGE = 100_000 // rpc.vinuchain.org: "too wide blocks range, the limit is 100000"

const READ_METHODS = new Set([
    'eth_chainId', 'net_version', 'eth_blockNumber', 'eth_getBlockByNumber',
    'eth_call', 'eth_getCode', 'eth_getLogs', 'eth_getStorageAt', 'eth_getBalance',
    'eth_getTransactionCount', 'eth_getTransactionByHash', 'eth_getTransactionReceipt',
    'eth_gasPrice', 'eth_estimateGas',
])

// pinReadsAt(block): state reads that ask for 'latest' read that block instead (index of the block tag per method),
// so one run's evidence comes from one block. eth_estimateGas is not pinned (reported as measured at the latest block).
const BLOCK_TAG_INDEX: Record<string, number> = { eth_call: 1, eth_getBalance: 1, eth_getCode: 1, eth_getTransactionCount: 1, eth_getStorageAt: 2 }
let pinnedBlock: string | null = null
export function pinReadsAt(block: number) { pinnedBlock = ethers.utils.hexValue(block) }
/** The block pinReadsAt set, or null: log scans bound themselves to it, so a pinned run never reads past it. */
export const pinnedHead = (): number | null => (pinnedBlock === null ? null : parseInt(pinnedBlock, 16))

class ReadOnlyProvider extends ethers.providers.StaticJsonRpcProvider {
    async send(method: string, params: Array<any>): Promise<any> {
        if (!READ_METHODS.has(method)) throw new Error(`read-only provider refuses ${method}`)
        const k = BLOCK_TAG_INDEX[method]
        if (pinnedBlock && k !== undefined && params[k] === 'latest') params = [...params.slice(0, k), pinnedBlock, ...params.slice(k + 1)]
        for (let attempt = 0; ; attempt++) {
            try {
                return await super.send(method, params)
            } catch (e: any) {
                const msg = String(e?.body || e?.message || e)
                if (attempt < 4 && /timeout|ECONNRESET|429|503|502|ETIMEDOUT|socket/i.test(msg)) {
                    await new Promise(r => setTimeout(r, 1000 * (attempt + 1)))
                    continue
                }
                throw e
            }
        }
    }
}

export const provider = new ReadOnlyProvider(RPC_URL, { chainId: CHAIN_ID, name: 'vinuchain' })

export async function assertChain() {
    const id = parseInt(await provider.send('eth_chainId', []), 16)
    if (id !== CHAIN_ID) throw new Error(`expected chain ${CHAIN_ID}, RPC reports ${id}`)
}

export const iface = (abi: string[]) => new ethers.utils.Interface(abi)

/**
 * The structured JSON-RPC error object of a failed call, or null when the failure is not a
 * JSON-RPC error response at all (HTTP status, timeout, refused connection, unparsable body).
 */
function rpcError(e: any): { code: number; message: string; data?: string } | null {
    let err = e?.error
    if (!err && typeof e?.body === 'string') {
        try { err = JSON.parse(e.body).error } catch { err = null }
    }
    return err && typeof err.code === 'number' && typeof err.message === 'string' ? err : null
}
/**
 * True only when the node answered with a JSON-RPC execution error: code 3 (revert with data),
 * or a message that starts with "execution reverted". Anything else, including a transport error
 * whose text happens to mention "revert", is not a revert and must be rethrown.
 */
const isRevert = (e: any) => {
    const err = rpcError(e)
    return !!err && (err.code === 3 || /^execution reverted/i.test(err.message))
}
/** The node ran out of the gas the caller set (only possible when eth_call is given a gas limit). */
const isOutOfGas = (e: any) => {
    const err = rpcError(e)
    return !!err && err.code === -32000 && /^(out of gas|gas required exceeds allowance|intrinsic gas too low)/i.test(err.message)
}
/**
 * The reason of a revert, if its data carries one: an Error(string) message, or OpenZeppelin 5's
 * OwnableUnauthorizedAccount(address) custom error rendered as `OwnableUnauthorizedAccount(<address>)`.
 */
function revertReason(e: any): string | undefined {
    const data = rpcError(e)?.data
    if (typeof data !== 'string') return undefined
    try {
        if (data.startsWith('0x08c379a0')) return ethers.utils.defaultAbiCoder.decode(['string'], '0x' + data.slice(10))[0]
        if (data.startsWith('0x118cdaa7')) return `OwnableUnauthorizedAccount(${ethers.utils.getAddress(ethers.utils.defaultAbiCoder.decode(['address'], '0x' + data.slice(10))[0])})`
    } catch { /* undecodable: no reason */ }
    return undefined
}
/** OpenZeppelin 4's onlyOwner revert reason (every VinuSwap contract in this pack). */
export const NOT_OWNER = 'Ownable: caller is not the owner'
/**
 * True when a call from `from` was refused by onlyOwner itself: OpenZeppelin 4's reason, or
 * OpenZeppelin 5's OwnableUnauthorizedAccount naming `from` (the VinuNFT Marketplace). Any other
 * revert, or success, is not a refusal.
 */
export const refusedNotOwner = (r: { ok: boolean; reason?: string }, from: string) =>
    !r.ok && (r.reason === NOT_OWNER || r.reason === `OwnableUnauthorizedAccount(${ethers.utils.getAddress(from)})`)

/**
 * eth_call returning the decoded result. Returns null only when the contract
 * reverts or returns nothing decodable (no such function, or no code); any
 * transport or RPC failure throws, so missing evidence is never read as "none".
 */
export async function call(to: string, i: ethers.utils.Interface, fn: string, args: any[] = [], block: string | number = 'latest') {
    const data = i.encodeFunctionData(fn, args)
    const tag = typeof block === 'number' ? ethers.utils.hexValue(block) : block
    let raw: string
    try {
        raw = await provider.send('eth_call', [{ to, data }, tag])
    } catch (e) {
        if (isRevert(e)) return null
        throw e
    }
    try {
        const r = i.decodeFunctionResult(fn, raw)
        return r.length === 1 ? r[0] : r
    } catch {
        return null
    }
}

export type Sim = { ok: boolean; result?: string; reverted?: boolean; outOfGas?: boolean; reason?: string; error?: string }
/** A simulation that reverted with exactly `reason` (a different reason, or success, is not a match). */
export const revertedWith = (r: Sim, reason: string) => !r.ok && r.reverted === true && r.reason === reason

/**
 * A simulation (eth_call, optionally with state overrides and a gas limit). Succeeds or reports a
 * contract revert; a transport or RPC failure throws, so a negative test ("must revert") can never
 * pass because the RPC was down.
 */
export async function simulate(from: string, to: string, data: string, stateOverride: any = {}, gas?: number): Promise<Sim> {
    const tx: any = { from, to, data }
    if (gas) tx.gas = ethers.utils.hexValue(gas)
    try {
        return { ok: true, result: await provider.send('eth_call', [tx, 'latest', stateOverride]) }
    } catch (e: any) {
        if (gas && isOutOfGas(e)) return { ok: false, outOfGas: true, error: rpcError(e)!.message }
        if (!isRevert(e)) throw e
        return { ok: false, reverted: true, reason: revertReason(e), error: rpcError(e)!.message.slice(0, 240) }
    }
}

/** call() for evidence a script cannot do without: a revert or empty result aborts the run. */
export async function must(to: string, i: ethers.utils.Interface, fn: string, args: any[] = [], block: string | number = 'latest') {
    const r = await call(to, i, fn, args, block)
    if (r === null || r === undefined) throw new Error(`required read ${fn}(${args.join(', ')}) on ${to} returned nothing`)
    return r
}

/** A TieredDiscount's live table (thresholds/discounts read until the array ends). */
export async function tieredTable(td: string, block: string | number = 'latest') {
    const thresholds: string[] = []
    const discounts: number[] = []
    for (let i = 0; i < 64; i++) {
        const t = await call(td, ABI.tiered, 'thresholds', [i], block) // reverts past the end of the array
        if (t === null) break
        thresholds.push(t.toString())
        discounts.push(Number(await must(td, ABI.tiered, 'discounts', [i], block)))
    }
    return { thresholds, discounts }
}

/** First block whose timestamp is >= ts (binary search on live block headers). */
export async function blockAtTimestamp(ts: number, head: number) {
    const time = async (n: number) => parseInt((await provider.send('eth_getBlockByNumber', [ethers.utils.hexValue(n), false])).timestamp, 16)
    let lo = 0, hi = head
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if ((await time(mid)) < ts) lo = mid + 1
        else hi = mid
    }
    return lo
}

/** eth_getLogs rows as the node returns them: blockNumber is a hex string, not ethers' number. */
export type RawLog = Omit<ethers.providers.Log, 'blockNumber'> & { blockNumber: string }

export async function getLogs(filter: { address?: string | string[]; topics?: any[] }, fromBlock: number, toBlock: number) {
    const out: RawLog[] = []
    for (let start = fromBlock; start <= toBlock; start += LOG_RANGE) {
        const end = Math.min(toBlock, start + LOG_RANGE - 1)
        const logs = await provider.send('eth_getLogs', [{
            ...filter,
            fromBlock: ethers.utils.hexValue(start),
            toBlock: ethers.utils.hexValue(end),
        }])
        out.push(...logs)
    }
    return out
}

export async function codeHash(address: string) {
    const code = await provider.send('eth_getCode', [address, 'latest'])
    return { size: (code.length - 2) / 2, keccak: code === '0x' ? null : ethers.utils.keccak256(code), code }
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++
            out[i] = await fn(items[i], i)
        }
    }))
    return out
}

export function writeJson(rel: string, data: any) {
    const p = path.resolve(__dirname, '..', '..', rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : ethers.BigNumber.isBigNumber(v) ? v.toString() : v), 2) + '\n')
    console.log('wrote', rel)
}

export const pad32 = (a: string) => ethers.utils.hexZeroPad(a, 32).toLowerCase()
/** State override making `owner` the owner of an Ownable `contract` (owner in slot 0). */
export const ownerOverride = (contract: string, owner: string) => ({ [contract]: { stateDiff: { [pad32('0x0')]: pad32(owner) } } })

export const PILOT_INTENTS = ['start', 'ownership', 'stop']
/** An address that owns nothing: onlyOwner must refuse it. */
export const STRANGER = '0x000000000000000000000000000000000000dEaD'
/** An address without VINU: quotes from it get no discount. */
export const NON_HOLDER = '0x1111111111111111111111111111111111111111'

export const ADDR = {
    deployer: '0x12BD0b15D5010De455DCe7944265Fe1D35a84023',
    controller: '0x47fF80713b1d66DdA47237AB374F3080E2075528',
    factory: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
    ofm: '0xA15770c5692646667c195446996e1fE9D210374c',
    noDiscount: '0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be',
    tieredLegacy: '0x58818859dD0179498c530f549270F40fEB48579E',
    tieredUnreferenced: '0xE86FA507cb7E4E16DA7377baf70845D0016F65E3',
    quoter: '0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C',
    router: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
    nfpm: '0xF699ec0764741f66F81068665eFFAeefA3c6037a',
    legacyController: '0x4bC45A5db58d4535FaF668F392035407d2a14E76',
    legacyFactory1: '0x822F75e07E54C7168C7b962fC5155c77A91b5939',
    legacyFactory2: '0x9070A6cf592C2602A5d1DA35fc656577f42454C5',
    payee: '0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a',
    WVC: '0xEd8c5530a0A086a12f57275728128a60DFf04230',
    VINU: '0x00c1E515EA9579856304198EFb15f525A0bb50f6',
    USDT: '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41',
}

export const ABI = {
    ownable: iface(['function owner() view returns (address)']),
    erc20: iface(['function balanceOf(address) view returns (uint256)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)']),
    ofm: iface([
        'function owner() view returns (address)',
        'function defaultFeeManager() view returns (address)',
        'function feeManagerOverride(address) view returns (address)',
        'function setFeeManagerOverride(address pool, address newFeeManager)',
        'function setDefaultFeeManager(address newDefaultFeeManager)',
        'function computeFee(uint24 fee) returns (uint24)',
        'function transferOwnership(address newOwner)',
    ]),
    tiered: iface([
        'function owner() view returns (address)',
        'function token() view returns (address)',
        'function DENOMINATOR() view returns (uint256)',
        'function thresholds(uint256) view returns (uint256)',
        'function discounts(uint256) view returns (uint16)',
        'function computeFee(uint24 fee) view returns (uint24)',
        'function computeFeeFor(uint24 fee, address recipient) view returns (uint24)',
        'function updateInfo(address _token, uint256[] _thresholds, uint16[] _discounts)',
        'function transferOwnership(address newOwner)',
    ]),
    controller: iface([
        'function owner() view returns (address)',
        'function totalShares() view returns (uint256)',
        'function shares(address) view returns (uint256)',
        'function accounts(uint256) view returns (address)',
        'function defaultFeeManager(address) view returns (address)',
        'function balanceOf(address account, address token) view returns (uint256)',
        'function transferFactoryOwnership(address factory, address newOwner)',
        'function transferOwnership(address newOwner)',
        'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, address factory, int24 tickSpacing, address feeManager, uint160 sqrtPriceX96, address pool)',
    ]),
    factory: iface(['function owner() view returns (address)', 'function setOwner(address _owner)', 'event OwnerChanged(address indexed oldOwner, address indexed newOwner)']),
    pool: iface([
        'function token0() view returns (address)',
        'function token1() view returns (address)',
        'function fee() view returns (uint24)',
        'function tickSpacing() view returns (int24)',
        'function feeManager() view returns (address)',
        'function factory() view returns (address)',
        'function liquidity() view returns (uint128)',
        'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
        'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
    ]),
    quoter: iface([
        'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
    ]),
    safe: iface([
        'function VERSION() view returns (string)',
        'function getOwners() view returns (address[])',
        'function getThreshold() view returns (uint256)',
        'function nonce() view returns (uint256)',
        'function masterCopy() view returns (address)',
        'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)',
    ]),
    ownershipTransferred: ethers.utils.id('OwnershipTransferred(address,address)'),
    ownerChanged: ethers.utils.id('OwnerChanged(address,address)'),
}
