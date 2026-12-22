// Shared pilot parameters (read by pilot.ts and migration.ts).
import { ethers } from 'ethers'
import { ADDR } from './lib'

const snapshot = require('../../docs/owner-actions/state-snapshot.json')

export const PILOT_POOLS = [
    '0xd93fdA8e8a5027C0Be24d0ad62ee4683ce027a2A', // VINU/VIR 0.3%  (most active VINU pool on the current factory)
    '0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43', // VIR/WVC 0.3%   (most swaps, 2nd volume, 2.4x the TVL of VIR/USDT)
]
export const PILOT_DISCOUNT = ADDR.tieredUnreferenced
export const ZERO = ethers.constants.AddressZero

// Option A: the live table (identical on both TieredDiscount instances).
export const TIERS_A: { threshold: string; discountBps: number }[] = snapshot.feeManagers.tieredDiscount.unreferenced.tiers.map((t: any) => ({ threshold: t.thresholdWei, discountBps: t.discountBps }))
// Option B: same discount ladder, thresholds / 100 (1B .. 100B VINU) so that the
// VINU balances active traders actually hold reach the first tiers.
export const TIERS_B = TIERS_A.map(t => ({ threshold: (BigInt(t.threshold) / 100n).toString(), discountBps: t.discountBps }))
