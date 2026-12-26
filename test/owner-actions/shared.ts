// What the owner-actions specs share: the environment they start from, how to load a script afresh, the pilot pools of
// the fake chain and the planner's input.
import * as path from 'path'
import { ethers } from 'ethers'

const { ADDR } = require('../../scripts/owner-actions/lib')

export const OA = path.resolve(__dirname, '..', '..', 'scripts', 'owner-actions')
/** The variables these specs must start without: what selects the packet, the Safe, the holder and the checks, plus the fake chain's. */
export const OA_ENV = ['PILOT_INTENT', 'PILOT_POOLS', 'PILOT_HOLDER', 'HOLDER', 'TARGET_SAFE', 'EXPECT_OWNERS', 'EXPECT_THRESHOLD', 'PILOT_TD2_UNREFERENCED', 'PILOT_EXPECT', 'PILOT_ROUTING_ONLY', 'PILOT_ACTIVATE', 'OA_FAKE_CHAIN']

/** Loads `script` from `dir` as if for the first time: the scripts read the environment when they load. */
export function freshRequire(script: string, dir = OA) {
    forget(dir)
    return require(path.join(dir, script))
}
export function forget(dir = OA) {
    for (const k of Object.keys(require.cache)) if (k.startsWith(dir)) delete require.cache[k]
}
/** Clears OA_ENV and returns a function that puts it back. */
export function clearEnv() {
    const saved = OA_ENV.map(k => [k, process.env[k]] as const)
    OA_ENV.forEach(k => delete process.env[k])
    return () => saved.forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v })
}

/** The fields every synthetic chain state has in common: the addresses, and the approved pilot pools (`p1`: `token0`/WVC, `p2`: VINU/WVC). */
export const pilotChain = (p1: string, p2: string, token0: string) => ({
    block: 250_000,
    addr: { VINU: ADDR.VINU, ofm: ADDR.ofm, noDiscount: ADDR.noDiscount, quoter: ADDR.quoter, controller: ADDR.controller, factory: ADDR.factory },
    vinuSlot: 0,
    controllerDefault: ADDR.ofm,
    pools: {
        [p1]: { token0, token1: ADDR.WVC, fee: 3000, liquidity: '1000000', feeManager: ADDR.ofm, createdBlock: 10 },
        [p2]: { token0: ADDR.VINU, token1: ADDR.WVC, fee: 10000, liquidity: '1000000', feeManager: ADDR.ofm, createdBlock: 11 },
    },
    decimals: { [token0]: 18, [ADDR.WVC]: 18 },
})

/** The canary as the planner reads it: executed at the nonce before `nonce` with `table`, or not done. */
export const canaryRecord = (nonce: number, table?: 'A' | 'B') => (table ? { done: true, table, nonce: nonce - 1, txHash: '0x' + '11'.repeat(32), block: 1 } : { done: false })

/** planStartFiles' input, as migration.ts's main() builds it. `on`: which pilot pools use TieredDiscount #2 now. */
export function startInput(intent: 'start' | 'ownership', nonce: number, s: { table: 'A' | 'B' | null; canary?: 'A' | 'B'; refs?: string[] }, on: Record<string, boolean>) {
    const canary = canaryRecord(nonce, s.canary)
    const overrideNow = Object.fromEntries(Object.entries(on).map(([p, isOn]) => [p, isOn ? ADDR.tieredUnreferenced : ethers.constants.AddressZero]))
    return { intent, safeLive: { nonce }, tableNow: s.table, overrideNow, canary, updates: s.canary ? [canary] : [], td2Refs: s.refs ?? [] }
}
