// Shared pilot parameters (read by pilot.ts, migration.ts, check.ts and audit.ts).
// The tier tables are pinned literals, not derived from live state: regenerating
// after a table change must never turn the new table into the new baseline.
import { ethers } from 'ethers'
import { ABI, ADDR, must, simulate } from './lib'

// Chosen from the 90-day survey (discount-pilot.md, "Pilot pools"). VINU/VIR 0.3%
// (0xd93f…7a2A) was the first choice until its only position was withdrawn at block
// 15,704,226; generators refuse any pool with no liquidity or a failing quote.
export const APPROVED_PILOT_POOLS = [
    '0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43', // VIR/WVC 0.3%  (most swaps on the current factory)
    '0x5174703D6Ae67c044459bC41E55019A03b52B9cC', // VINU/WVC 1%   (the most active VINU pool that still has liquidity)
]
// PILOT_POOLS=<addr>[,<addr>] narrows the pilot to a subset of the approved pools.
export const PILOT_POOLS = process.env.PILOT_POOLS
    ? process.env.PILOT_POOLS.split(',').map(p => {
        const a = ethers.utils.getAddress(p.trim())
        if (!APPROVED_PILOT_POOLS.includes(a)) throw new Error(`PILOT_POOLS: ${a} is not an approved pilot pool`)
        return a
    })
    : APPROVED_PILOT_POOLS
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

/**
 * The VINU holder whose eth_calls show the discount: PILOT_HOLDER if set, otherwise the largest
 * live VINU balance among `candidates` (the survey's tx.origins). Balances are read live, never
 * taken from the snapshot, so a trader leaving the 90-day sample does not break regeneration.
 */
export async function pickHolder(candidates: string[]) {
    const env = process.env.PILOT_HOLDER || process.env.HOLDER
    const list = env ? [ethers.utils.getAddress(env)] : [...new Set(candidates.map(a => ethers.utils.getAddress(a)))]
    let best = { address: list[0], vinu: -1n }
    for (const a of list) {
        const v = BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [a])).toString())
        if (v > best.vinu) best = { address: a, vinu: v }
    }
    return best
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
