// Shared pilot parameters (read by pilot.ts, migration.ts, check.ts and audit.ts).
// The tier tables are pinned literals, not derived from live state: regenerating
// after a table change must never turn the new table into the new baseline.
import { ethers } from 'ethers'
import { ABI, ADDR, codeHash, getLogs, mapLimit, must, pinnedHead, provider, simulate } from './lib'

// Chosen from the 90-day survey (discount-pilot.md, "Pilot pools"). VINU/VIR 0.3%
// (0xd93f…7a2A) was the first choice until its only position was withdrawn at block
// 15,704,226; generators refuse any pool with no liquidity or a failing quote.
export const APPROVED_PILOT_POOLS = [
    '0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43', // VIR/WVC 0.3%  (most swaps on the current factory)
    '0x5174703D6Ae67c044459bC41E55019A03b52B9cC', // VINU/WVC 1%   (the most active VINU pool that still has liquidity)
]
// PILOT_POOLS=<addr>[,<addr>] narrows the pilot to a subset of the approved pools: each one approved,
// no duplicates, kept in the approved order (file numbers follow it).
export function parsePilotPools(env: string | undefined): string[] {
    if (!env) return APPROVED_PILOT_POOLS
    const got = env.split(',').map(p => {
        const a = ethers.utils.getAddress(p.trim())
        if (!APPROVED_PILOT_POOLS.includes(a)) throw new Error(`PILOT_POOLS: ${a} is not an approved pilot pool`)
        return a
    })
    if (new Set(got).size !== got.length) throw new Error(`PILOT_POOLS: duplicate pool in ${env}`)
    return APPROVED_PILOT_POOLS.filter(a => got.includes(a))
}
export const PILOT_POOLS = parsePilotPools(process.env.PILOT_POOLS)
export const PILOT_DISCOUNT = ADDR.tieredUnreferenced
export const ZERO = ethers.constants.AddressZero

export type Tier = { threshold: string; discountBps: number }
const vinu = (n: string) => ethers.utils.parseUnits(n, 18).toString()
const DISCOUNTS = [500, 1000, 2500, 5000, 7500]

// Option A: the table both TieredDiscount instances held on 2026-12-22 (100B .. 10T VINU).
export const TIERS_A: Tier[] = ['100000000000', '500000000000', '1000000000000', '5000000000000', '10000000000000'].map((t, i) => ({ threshold: vinu(t), discountBps: DISCOUNTS[i] }))
// Option B: same discount ladder, thresholds / 100 (1B .. 100B VINU) so that the
// VINU balances active traders actually hold reach the first tiers.
export const TIERS_B: Tier[] = ['1000000000', '5000000000', '10000000000', '50000000000', '100000000000'].map((t, i) => ({ threshold: vinu(t), discountBps: DISCOUNTS[i] }))

/** Which pinned table a live table is: 'A', 'B', or null (unexpected drift). */
export function whichTable(thresholds: string[], discounts: number[]): 'A' | 'B' | null {
    const key = (t: Tier[]) => JSON.stringify(t.map(x => [x.threshold, x.discountBps]))
    const live = JSON.stringify(thresholds.map((t, i) => [t, discounts[i]]))
    return live === key(TIERS_A) ? 'A' : live === key(TIERS_B) ? 'B' : null
}

/** Discount in bps for a balance, mirroring TieredDiscount.computeFeeFor (walks tiers until one is missed). */
export function discountFor(balance: bigint, tiers: Tier[]) {
    let d = 0
    for (const t of tiers) {
        if (balance >= BigInt(t.threshold)) d = t.discountBps
        else break
    }
    return d
}

/** A synthetic address (no code, no key): the fork-funded fallback (funded by state override), or the fixed comparison
 *  address at its live balance when there is no survey trader and no discount to show. */
export const FALLBACK_HOLDER = '0x000000000000000000000000000000000000F00D'
export type Holder = {
    address: string
    vinu: bigint
    /** PILOT_HOLDER; the largest trader; the live balance scan; the fork-funded fallback; or the fixed comparison address (FALLBACK_HOLDER at its live balance) */
    source: 'PILOT_HOLDER' | 'trader' | 'scan' | 'fork-funded' | 'fixed'
    /** reaches a tier of the tiers it was picked for (false when no tiers were given) */
    qualifies: boolean
    /** the state override that funds the fallback's VINU balance (null for a live holder) */
    funding: any | null
    /** with a pinned PILOT_HOLDER that does not qualify: a live address that does */
    betterLive?: string
    /** the PILOT_HOLDER that was set, when the fork-funded fallback replaced it */
    requested?: string
    note?: string
}

const vinuOf = async (a: string) => BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [a])).toString())
// balances read concurrently, so a long candidate list still fits the RPC's short state window (see prefetchVinuTransfers)
const largest = async (list: string[]) => {
    if (!list.length) throw new Error('largest(): empty address list')
    const vinu = await mapLimit(list, 8, vinuOf)
    let best = { address: list[0], vinu: -1n }
    list.forEach((a, i) => { if (vinu[i] > best.vinu) best = { address: a, vinu: vinu[i] } })
    return best
}

// Every VINU Transfer sender and receiver, with the first block it appears in, scanned up to `to`.
let transfers: { to: number; first: Map<string, number> } | null = null
const TRANSFER = ethers.utils.id('Transfer(address,address,uint256)')
async function scanTransfers(from: number, to: number, into: Map<string, number>) {
    for (const l of await getLogs({ address: ADDR.VINU, topics: [TRANSFER] }, from, to)) {
        const b = parseInt(String(l.blockNumber), 16)
        for (const t of [l.topics[1], l.topics[2]]) {
            const a = ethers.utils.getAddress(ethers.utils.hexDataSlice(t, 12))
            if (!into.has(a) || into.get(a)! > b) into.set(a, b)
        }
    }
}
/**
 * The full Transfer log scan (logs only: history, no state) up to the current head. rpc.vinuchain.org serves
 * state for only about the last 13 blocks (about 90 s), and the full scan takes longer than that, so a run
 * that pins its reads calls this before pinning; vinuHolderScan then scans only the blocks after it, and every
 * state read (code, balances) stays at the pinned block.
 */
export async function prefetchVinuTransfers() {
    const to = await provider.getBlockNumber()
    const first = new Map<string, number>()
    await scanTransfers(0, to, first)
    transfers = { to, first }
}

/** Thrown by vinuHolderScan when reads are pinned and the full Transfer scan was not prefetched: the scan would
 *  outlast the RPC's state window. The caller prefetches (prefetchVinuTransfers) and restarts at a fresh pin. */
export class TransferScanNeeded extends Error {
    readonly transferScanNeeded = true
    constructor() { super('the holder choice needs the full VINU Transfer scan, which a pinned run must prefetch before it pins') }
}
export const isTransferScanNeeded = (e: any) => e?.transferScanNeeded === true

/**
 * Runs `run`, which pins its reads and may choose a holder. When the holder choice reaches the full VINU Transfer
 * scan (TransferScanNeeded), the scan runs unpinned (logs only); only once it has succeeded does `onRestart` reset the
 * caller's state and `run` run again from the start at a fresh pin; otherwise nothing is scanned. The one restart mechanism shared by
 * check.ts pilot and pilot.ts.
 */
export async function withTransferScan<T>(run: () => Promise<T>, onRestart: () => void = () => {}): Promise<T> {
    try {
        return await run()
    } catch (e: any) {
        if (!isTransferScanNeeded(e)) throw e
        console.log(`\nrestart: ${e.message}. Scanning (logs only), then running again from the start at a fresh block; every line above is discarded\n`)
        await prefetchVinuTransfers()
        onRestart() // only when the retry really follows (a failed scan propagates)
        return run()
    }
}

/** Every address that ever sent or received VINU (Transfer logs up to the pinned block, or the head), EOAs only. */
export async function vinuHolderScan(): Promise<string[]> {
    const pinned = pinnedHead()
    if (pinned !== null && !transfers) throw new TransferScanNeeded()
    const head = pinned ?? (await provider.getBlockNumber())
    if (!transfers) transfers = { to: -1, first: new Map() }
    if (transfers.to < head) { await scanTransfers(transfers.to + 1, head, transfers.first); transfers.to = head }
    // a prefetch past the pin cannot happen (it runs before pinning), but the filter keeps the set exactly "up to head"
    const all = [...transfers.first].filter(([, b]) => b <= head).map(([a]) => a)
    const eoa = await mapLimit(all, 8, async a => ((await codeHash(a)).size === 0 && a !== ethers.constants.AddressZero ? a : null))
    return eoa.filter((a): a is string => a !== null)
}

let balanceSlot: number | null = null
/** A state override giving `holder` exactly `amount` VINU (the balances mapping slot is found by probing, then checked). */
export async function fundVinu(holder: string, amount: bigint) {
    const ov = (slot: number) => ({ [ADDR.VINU]: { stateDiff: { [ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [holder, slot]))]: word(amount) } } })
    const reads = async (slot: number) => {
        const r = await simulate(holder, ADDR.VINU, ABI.erc20.encodeFunctionData('balanceOf', [holder]), ov(slot))
        return r.ok && BigInt(r.result!) === amount
    }
    if (balanceSlot === null) for (let i = 0; i < 20 && balanceSlot === null; i++) if (await reads(i)) balanceSlot = i
    if (balanceSlot === null || !(await reads(balanceSlot))) throw new Error('VINU balances mapping slot not found: the fork-funded fallback cannot be built')
    return ov(balanceSlot)
}

/** The holder pin from the environment ('' = none). A PILOT_HOLDER that is set, even to '', decides alone:
 *  the HOLDER alias counts only while PILOT_HOLDER is unset, so a printed PILOT_HOLDER='' clears both. */
export const holderPin = () => (process.env.PILOT_HOLDER !== undefined ? process.env.PILOT_HOLDER : process.env.HOLDER ?? '').trim()

/**
 * The VINU holder whose eth_calls show the discount, for `tiers` (the table the evidence is for).
 * PILOT_HOLDER if set. Otherwise the largest live balance among `traders` (the survey's
 * tx.origins). With `need` (the evidence must show a discount), a holder that reaches no tier is
 * replaced: first by the largest live balance among every EOA that ever held VINU (a full Transfer
 * scan, so an address that never traded is found), and when no live address qualifies, by the
 * fork-funded fallback (FALLBACK_HOLDER, given the table's third threshold by state override),
 * which is diagnostic evidence, never a live holder. A pinned PILOT_HOLDER that does not qualify
 * is kept, with `betterLive` naming a live address that does (callers fail on it); if none does, the
 * fallback is used, with `requested` naming the pin (a qualifying survey trader is named as `betterLive`
 * without the scan). A pinned PILOT_HOLDER must be an EOA: the discount keys on tx.origin, which a contract
 * never is. With no trader at all and no discount to show, the fixed comparison address FALLBACK_HOLDER is
 * used at its live balance (no scan). So the Transfer scan runs only when a discount must show and neither
 * the pinned holder (if any) nor the largest survey trader qualifies. Balances are always read live.
 */
export async function pickHolder(traders: string[], tiers: Tier[] | null, need: boolean): Promise<Holder> {
    const reaches = (v: bigint) => !!tiers && discountFor(v, tiers) > 0
    const fallback = async (note: string, requested?: string): Promise<Holder> => {
        const vinu = BigInt(tiers![Math.min(2, tiers!.length - 1)].threshold)
        return { address: FALLBACK_HOLDER, vinu, source: 'fork-funded', qualifies: true, funding: await fundVinu(FALLBACK_HOLDER, vinu), ...(requested ? { requested } : {}), note }
    }
    const live = async () => {
        const best = await largest([...new Set([...traders.map(a => ethers.utils.getAddress(a)), ...(await vinuHolderScan())])])
        return reaches(best.vinu) ? best : null
    }
    const env = holderPin()
    if (env) {
        const address = ethers.utils.getAddress(env)
        if (address === ethers.constants.AddressZero) throw new Error('PILOT_HOLDER is the zero address')
        if ((await codeHash(address)).size > 0) throw new Error(`PILOT_HOLDER ${address} is a contract: the discount keys on tx.origin, so the holder must be an EOA`)
        const vinu = await vinuOf(address)
        if (!need || !tiers || reaches(vinu)) return { address, vinu, source: 'PILOT_HOLDER', qualifies: reaches(vinu), funding: null }
        // a qualifying survey trader is enough to name a better live address: no Transfer scan
        const trader = traders.length ? await largest([...new Set(traders.map(a => ethers.utils.getAddress(a)))]) : null
        if (trader && reaches(trader.vinu)) return { address, vinu, source: 'PILOT_HOLDER', qualifies: false, funding: null, betterLive: trader.address }
        const other = await live()
        if (other) return { address, vinu, source: 'PILOT_HOLDER', qualifies: false, funding: null, betterLive: other.address }
        return fallback(`PILOT_HOLDER ${address} reaches no tier and no live address does`, address)
    }
    const best = traders.length ? await largest([...new Set(traders.map(a => ethers.utils.getAddress(a)))]) : null
    if (best && (!need || !tiers || reaches(best.vinu))) return { ...best, source: 'trader', qualifies: reaches(best.vinu), funding: null }
    if (!need || !tiers) {
        // no trader in the survey window, and nothing to show: a fixed comparison address at its live balance (no scan)
        const vinu = await vinuOf(FALLBACK_HOLDER)
        return { address: FALLBACK_HOLDER, vinu, source: 'fixed', qualifies: reaches(vinu), funding: null, note: 'no survey trader and no discount to show: the fixed comparison address' }
    }
    const other = await live()
    if (other) return { ...other, source: 'scan', qualifies: true, funding: null }
    return fallback('no live address reaches a tier')
}

/** Merges eth_call state overrides (stateDiff per address); later ones win on the same slot. */
export function mergeOverrides(...os: any[]) {
    const out: any = {}
    for (const o of os) for (const [a, v] of Object.entries(o || {})) out[a] = { ...(out[a] || {}), ...(v as any), stateDiff: { ...(out[a]?.stateDiff || {}), ...((v as any).stateDiff || {}) } }
    return out
}

/** The fee TieredDiscount returns: fee * (DENOMINATOR - discount) / DENOMINATOR, rounded down. */
export const expectedFee = (fee: number, balance: bigint, tiers: Tier[]) => Number((BigInt(fee) * BigInt(10000 - discountFor(balance, tiers))) / 10000n)

/** Storage slot of OverridableFeeManager.feeManagerOverride[pool] (mapping at slot 3). */
export const ofmOverrideSlot = (pool: string) => ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [pool, 3]))
export const word = (v: string | bigint) => ethers.utils.hexZeroPad(ethers.BigNumber.from(v.toString()).toHexString(), 32)
/** State override setting a pool's OFM override to `fm` (TieredDiscount #2 = pilot ON, 0x0 = pilot OFF). */
export const overrideTo = (pool: string, fm: string) => ({ [ADDR.ofm]: { stateDiff: { [ofmOverrideSlot(pool)]: word(fm) } } })

/**
 * The live prerequisite for turning the pilot on for a pool: it has liquidity, and a quote through
 * it with the pilot ON (override set to TieredDiscount #2 by state override) succeeds with a
 * non-zero output. Input: the non-VINU side, 1/1000 of the pool's balance of it. Shared by pilot.ts,
 * migration.ts and audit.ts. A transport failure throws.
 */
export async function pilotPrerequisite(pool: string): Promise<{ ok: boolean; why?: string; liquidity: string; amountIn?: string; amountOut?: string }> {
    const liquidity = (await must(pool, ABI.pool, 'liquidity')).toString()
    if (liquidity === '0') return { ok: false, why: 'no liquidity', liquidity }
    const [t0, t1, fee] = await Promise.all([must(pool, ABI.pool, 'token0'), must(pool, ABI.pool, 'token1'), must(pool, ABI.pool, 'fee')])
    const tokenIn = t0 === ADDR.VINU ? t1 : t0
    const tokenOut = tokenIn === t0 ? t1 : t0
    const bal = BigInt((await must(tokenIn, ABI.erc20, 'balanceOf', [pool])).toString())
    const amountIn = (bal / 1000n > 0n ? bal / 1000n : 1n).toString()
    const data = ABI.quoter.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 }])
    const r = await simulate('0x1111111111111111111111111111111111111111', ADDR.quoter, data, overrideTo(pool, PILOT_DISCOUNT))
    if (!r.ok) return { ok: false, why: `quote with the pilot on reverts: ${r.error}`, liquidity, amountIn }
    const amountOut = ABI.quoter.decodeFunctionResult('quoteExactInputSingle', r.result!).amountOut.toString()
    return amountOut === '0' ? { ok: false, why: 'quote with the pilot on returns 0', liquidity, amountIn, amountOut } : { ok: true, liquidity, amountIn, amountOut }
}
