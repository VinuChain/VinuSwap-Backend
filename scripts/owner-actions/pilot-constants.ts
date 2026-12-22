// Shared pilot parameters (read by pilot.ts, migration.ts, check.ts and audit.ts).
// The tier tables are pinned literals, not derived from live state: regenerating
// after a table change must never turn the new table into the new baseline.
import { ethers } from 'ethers'
import { ADDR } from './lib'

export const APPROVED_PILOT_POOLS = [
    '0xd93fdA8e8a5027C0Be24d0ad62ee4683ce027a2A', // VINU/VIR 0.3%  (most active VINU pool on the current factory)
    '0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43', // VIR/WVC 0.3%   (most swaps, 2nd volume, 2.4x the TVL of VIR/USDT)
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

/** The fee TieredDiscount returns: fee * (DENOMINATOR - discount) / DENOMINATOR, rounded down. */
export const expectedFee = (fee: number, balance: bigint, tiers: Tier[]) => Number((BigInt(fee) * BigInt(10000 - discountFor(balance, tiers))) / 10000n)
