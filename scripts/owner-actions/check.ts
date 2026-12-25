// Read-only checks to run before and after each owner action. Each mode states
// the state it expects and fails (exit code 1) on anything else.
//
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot off A    # before the canary
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot off B    # after the canary (option B)
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot on B     # pilot running on every selected pool
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot off any  # after a stop: overrides cleared, whatever the table
//   (`any` works with every mode: the table is not pinned, and the expected fees follow the live table)
//   PILOT_EXPECT=<pool>:on,<pool>:off \
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot mixed B  # pools in different states
//   npx ts-node --transpile-only scripts/owner-actions/check.ts canary          # the Safe executed the canary (before step 2)
//   npx ts-node --transpile-only scripts/owner-actions/check.ts td2             # right before a TieredDiscount #2 updateInfo file executes
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pools           # every pool of the nine pinned factories, fail-closed
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership pre       # before step 1: all EOA
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership progress  # mid-migration: SAFE… then EOA…
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership post      # done: all SAFE
//
// A pool expected OFF may have no liquidity (a drained pool can still be switched off): its
// override and fee checks still run, and only the quotes are skipped. A pool expected ON must
// have liquidity. PILOT_ACTIVATE=<pool,...> (the gate before ON files) names selected pools expected off
// that are about to be switched on: each must have liquidity, the holder must qualify under table B
// (or the fork-funded fallback is reported as such), and quotes with the pilot switched on by state
// override must show the discount: the holder's pilot-on output exceeds its pilot-off output, and the
// holder-versus-non-holder comparison follows their expected fees; it needs table B and full mode.
// PILOT_ACTIVATE='' (what every other printed pilot check carries) activates nothing.
// Every pilot check reads all state at one block (the head when it starts). When the holder choice needs the
// full VINU Transfer scan (a discount must show and neither the pinned holder, if any, nor the largest survey trader qualifies), the check prefetches
// it unpinned and restarts at a fresh head; otherwise it never scans.
// PILOT_ROUTING_ONLY=yes (every pilot check a stop or ownership packet prints)
// requires only what routes each swap: each pool's override, the OFM default (NoDiscount), the
// OFM fee of each pool expected off (the undiscounted fee), and the table when it is A or B. With
// it, TieredDiscount #2's owner and fees, the pools' fee() of each pool expected on, the holder
// balances, liquidity and quotes only report (a failed read is a WARN), so nothing unrelated to the
// overrides can block a stop. TieredDiscount #2's token is required whenever the table is (A or B).
// The non-holder's expected fee follows its live VINU balance (anyone can send it VINU).
// PILOT_ROUTING_ONLY=no (what a start packet prints) or unset is full mode; anything else is refused.
// `pools` with PILOT_TD2_UNREFERENCED=yes (the gate before a table-B updateInfo file) also refuses an
// approved pilot pool on TieredDiscount #2: nothing may route through it when its table changes.
// PILOT_TD2_UNREFERENCED=no (what every other printed pools check carries) or unset allows them.
// `td2` (the check right before every updateInfo file executes) requires TieredDiscount #2 to be owned by
// the target Safe and to hold exactly table A with the VINU token: what the generated file was built from.
//
// Optional env: PILOT_HOLDER=<EOA holding VINU>, or PILOT_HOLDER='' for no pin (HOLDER is an alias used
// only while PILOT_HOLDER is unset) (default: pilot-constants.ts pickHolder: the largest
// live balance among the survey's traders; if none reaches a tier where a discount is expected, the
// largest EOA from the full VINU Transfer scan; if none does, the fork-funded fallback; with no trader and no
// discount to show, the fixed comparison address 0x000000000000000000000000000000000000F00D),
// PILOT_POOLS=<subset>, and the TARGET_SAFE / EXPECT_OWNERS / EXPECT_THRESHOLD trio of safe-constants.ts.
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, must, pinReadsAt, provider, simulate } from './lib'
import { discountFor, expectedFee, Holder, mergeOverrides, overrideTo, pickHolder, PILOT_DISCOUNT, PILOT_POOLS, Tier, TIERS_A, TIERS_B, whichTable, withTransferScan, ZERO } from './pilot-constants'
import { eoaOwnedOutsidePlan, FACTORY_CONTROLLERS, factoryPairProblems, factoryPoolList, KNOWN_POOLS, MIGRATION_ORDER, poolGate, tableUpdates, tieredTable } from './plan-constants'
import { executedSafeTxHashes, targetSafe, verifySafe } from './safe-constants'

const NON_HOLDER = '0x1111111111111111111111111111111111111111'
const SAFE = targetSafe()
let failed = false
const check = (ok: boolean, msg: string) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`)
    if (!ok) failed = true
}
const raw = async (from: string, to: string, data: string, ov: any = {}) => provider.send('eth_call', [{ from, to, data }, 'latest', ov])
const uint = async (from: string, to: string, data: string, ov: any = {}) => Number(BigInt(await raw(from, to, data, ov)))

/** amountOut, or null when the quote reverts (a transport failure throws). */
async function quote(from: string, tokenIn: string, tokenOut: string, fee: number, amountIn: ethers.BigNumber, ov: any = {}) {
    const data = ABI.quoter.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 }])
    const r = await simulate(from, ADDR.quoter, data, ov)
    return r.ok ? (ABI.quoter.decodeFunctionResult('quoteExactInputSingle', r.result!).amountOut as ethers.BigNumber) : null
}

/** Expected state per pool: every selected pool `on`/`off`, or PILOT_EXPECT=<pool>:on|off,... for `mixed`. */
function expectedStates(mode: 'on' | 'off' | 'mixed'): Record<string, boolean> {
    if (mode !== 'mixed') return Object.fromEntries(PILOT_POOLS.map(p => [p, mode === 'on']))
    if (!process.env.PILOT_EXPECT) throw new Error('pilot mixed needs PILOT_EXPECT=<pool>:on|off,...')
    const want = Object.fromEntries(process.env.PILOT_EXPECT.split(',').map(kv => {
        const [p, st] = kv.split(':')
        if (st !== 'on' && st !== 'off') throw new Error(`PILOT_EXPECT: ${kv} is not <pool>:on|off`)
        return [ethers.utils.getAddress(p.trim()), st === 'on']
    }))
    for (const p of PILOT_POOLS) if (!(p in want)) throw new Error(`PILOT_EXPECT has no state for pilot pool ${p}`)
    for (const p of Object.keys(want)) if (!PILOT_POOLS.includes(p)) throw new Error(`PILOT_EXPECT names ${p}, which is not a selected pilot pool`)
    return want
}

const ROUTING_NOTE = '(informational: PILOT_ROUTING_ONLY=yes)'
const note = (ok: boolean, msg: string) => console.log(`${ok ? 'info' : 'WARN'} ${msg} ${ROUTING_NOTE}`)
/** Full mode: `fn` checks with `check` and a failed read throws. Routing-only: the same checks only report, and a failed read is a WARN. */
async function soft(routing: boolean, what: string, fn: (c: (ok: boolean, msg: string) => void) => Promise<void>) {
    if (!routing) return fn(check)
    try { await fn(note) } catch (e: any) { console.log(`WARN ${what}: ${e.reason ?? e.message} ${ROUTING_NOTE}`) }
}

async function pilot(mode: 'on' | 'off' | 'mixed', table: 'A' | 'B' | 'any') {
    const want = expectedStates(mode)
    const routing = process.env.PILOT_ROUTING_ONLY === 'yes'
    if (process.env.PILOT_ROUTING_ONLY && !['yes', 'no'].includes(process.env.PILOT_ROUTING_ONLY)) throw new Error('PILOT_ROUTING_ONLY must be yes, no or unset')
    // The holder fallback's full VINU Transfer scan runs only when the holder choice reaches it: a discount must
    // show and neither the pinned holder (if any) nor the largest survey trader qualifies (pilot-constants
    // pickHolder). main() then prefetches it and restarts this check at a fresh block (pilot-constants withTransferScan): the RPC keeps state for
    // only ~13 blocks, and the scan takes longer.
    // one block for every read of this check (the quotes with and without the pilot are compared)
    const at = await provider.getBlockNumber()
    pinReadsAt(at)
    console.log(`pilot check: every read at block ${at}`)
    const activate = (process.env.PILOT_ACTIVATE || '').split(',').filter(a => a.trim()).map(a => ethers.utils.getAddress(a.trim()))
    for (const p of activate) if (!PILOT_POOLS.includes(p) || want[p]) throw new Error(`PILOT_ACTIVATE names ${p}, which is not a selected pilot pool expected off`)
    if (activate.length && (routing || table !== 'B')) throw new Error('PILOT_ACTIVATE needs full mode and table B (the pilot is switched on only under table B)')
    if (activate.length) console.log(`PILOT_ACTIVATE: ${activate.join(', ')} about to be switched on: liquidity, a qualifying holder and pilot-on quotes are required`)
    if (routing) console.log(`PILOT_ROUTING_ONLY=yes: required are each pool's override, the OFM default, the OFM fee of each pool expected off${table === 'any' ? '' : ` and table ${table} with the VINU token`}; TieredDiscount #2's owner and fees, the fee() of each pool expected on, the holders, liquidity and quotes are informational`)
    // routing first: what decides every swap's fee manager
    for (const pool of PILOT_POOLS) {
        const override = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        check(override === (want[pool] ? PILOT_DISCOUNT : ZERO), `pool ${pool} feeManagerOverride = ${override} (expected ${want[pool] ? 'TieredDiscount #2: pilot ON' : '0x0: pilot OFF'})`)
    }
    check((await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager')) === ADDR.noDiscount, 'OFM.defaultFeeManager() is still NoDiscount 0xb961…1be (the pilot never touches the default; OFF falls back to it)')
    let tiers: Tier[] | null = null
    const readTable = async () => {
        const t = await tieredTable(PILOT_DISCOUNT) // the whole live array (a pinned table has 5 entries)
        const liveTable = whichTable(t.thresholds, t.discounts)
        if (table === 'any') console.log(`TieredDiscount #2 holds ${liveTable ? `table ${liveTable}` : 'neither pinned table'} (not checked: "any"; expected fees follow the live table)`)
        else check(liveTable === table, `TieredDiscount #2 holds exactly table ${table} (live: ${liveTable ?? 'neither A nor B'})`)
        // the token decides every TieredDiscount #2 fee as much as the table does: required with it
        const token = await must(PILOT_DISCOUNT, ABI.tiered, 'token')
        if (table === 'any') console.log(`TieredDiscount #2 token ${token}${token === ADDR.VINU ? ' (VINU)' : ' (not VINU)'} (not checked: "any")`)
        else check(token === ADDR.VINU, `TieredDiscount #2 token() is VINU (live: ${token})`)
        // the fee a holder gets from TieredDiscount #2 follows its live table (with "any", whatever that is)
        tiers = table === 'A' ? TIERS_A : table === 'B' ? TIERS_B : t.thresholds.map((x, i) => ({ threshold: x, discountBps: t.discounts[i] }))
    }
    // Required reads first (the overrides and the OFM default above, the table when it is A or B, and the
    // undiscounted fee of every pool expected off), so slow or failing informational reads after them can never
    // keep a required check from running: the pinned state is served for only ~13 blocks.
    const routingTableOptional = routing && table === 'any'
    if (!routingTableOptional) await readTable()
    // Off: the OFM default (NoDiscount) answers, so the pool's fee and the undiscounted fee are required in both modes
    const offFee: Record<string, number> = {}
    for (const pool of PILOT_POOLS) {
        if (want[pool]) continue
        const fee = (offFee[pool] = Number(await must(pool, ABI.pool, 'fee')))
        // OFM answers on msg.sender (the pool); in an eth_call from the pool, tx.origin is the pool too
        check((await uint(pool, ADDR.ofm, ABI.ofm.encodeFunctionData('computeFee', [fee]))) === fee, `pool ${pool} (expected OFF): OFM.computeFee(${fee}) from the pool = the undiscounted ${fee}`)
    }
    // informational in routing-only mode from here on
    if (routingTableOptional) await soft(true, 'TieredDiscount #2 table', readTable)
    await soft(routing, 'TieredDiscount #2 owner', async c => {
        const tdOwner = await must(PILOT_DISCOUNT, ABI.tiered, 'owner')
        c(tdOwner === ADDR.deployer || tdOwner === SAFE.address, `TieredDiscount #2 owner ${tdOwner} is the EOA or the target Safe`)
    })
    let holder: Holder | null = null
    let nonVinu: bigint | null = null
    // the evidence must show a discount only where a pool is expected on; in routing-only mode the holder lines
    // are informational and no discount is needed, so pickHolder never scans (it takes the pin, the largest
    // survey trader, or with neither the fixed comparison address)
    const needDiscount = (Object.values(want).some(Boolean) || activate.length > 0) && !routing
    await soft(routing, 'holder balances', async c => {
        const traders = Object.keys(require('../../docs/owner-actions/state-snapshot.json').origins)
        // routing-only never needs a discount, so pickHolder never scans here (no trader and no pin: the fixed comparison address)
        const h = await pickHolder(traders, tiers, needDiscount)
        holder = h
        nonVinu = BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [NON_HOLDER])).toString())
        const tierOf = (v: bigint) => (tiers ? `tier ${discountFor(v, tiers)} bps under the ${table === 'any' ? 'live' : `table-${table}`} thresholds` : 'table unknown')
        console.log(`holder ${h.address} (${h.source}): ${ethers.utils.formatUnits(h.vinu, 18)} VINU (${tierOf(h.vinu)})`)
        if (h.betterLive) c(false, `holder ${h.address} reaches no tier under the ${table === 'any' ? 'live' : `table-${table}`} thresholds while the live address ${h.betterLive} does: unset PILOT_HOLDER or set it to a qualifying address`)
        if (activate.length) c(h.qualifies && (h.source === 'fork-funded' || discountFor(h.vinu, tiers!) > 0), `holder ${h.address} (${h.source}) qualifies under table B for the pools about to be switched on${h.source === 'fork-funded' ? ' (fork-funded fallback: no live holder qualifies; diagnostic evidence)' : ''}`)
        if (h.source === 'fork-funded') console.log(`     no live holder qualifies (${h.note}): the holder checks below use the fork-funded fallback, funded by state override (diagnostic evidence, not a live holder)`)
        // anyone can send VINU to this address: its expected fee follows its live balance, not an assumed zero
        console.log(`non-holder ${NON_HOLDER}: ${ethers.utils.formatUnits(nonVinu, 18)} VINU (${tierOf(nonVinu)})`)
    })
    for (const pool of PILOT_POOLS) {
        const expectOn = want[pool]
        // Off: checked above (required). On: only reported in routing-only mode (the override above decides the routing).
        const f: { fee: number | null } = { fee: null } // set inside soft() below, read by the later blocks
        if (!expectOn) {
            f.fee = offFee[pool]
            console.log(`\npool ${pool} fee ${f.fee} (expected OFF: undiscounted fee checked above)`)
        } else await soft(routing, `OFM fee of ${pool}`, async c => {
            const fee = (f.fee = Number(await must(pool, ABI.pool, 'fee')))
            console.log(`\npool ${pool} fee ${fee} (expected ON)`)
            if (!tiers) throw new Error('TieredDiscount #2 table unknown')
            const poolVinu = BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [pool])).toString())
            const wantPool = expectedFee(fee, poolVinu, tiers)
            const gotPool = await uint(pool, ADDR.ofm, ABI.ofm.encodeFunctionData('computeFee', [fee]))
            c(gotPool === wantPool, `OFM.computeFee(${fee}) from the pool = ${gotPool}, expected ${wantPool}`)
        })
        // TieredDiscount answers on tx.origin, so an eth_call `from` an address is that address's fee
        let wantHolder: number | null = null
        let wantNon: number | null = null
        await soft(routing, `TieredDiscount #2 fees for ${pool}`, async c => {
            const fee = f.fee
            if (!tiers || !holder || nonVinu === null || fee === null) throw new Error('table, holder balances or pool fee unknown')
            const h: Holder = holder
            wantHolder = expectedFee(fee, h.vinu, tiers)
            const gotHolder = await uint(h.address, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [fee]), h.funding ?? {})
            c(gotHolder === wantHolder, `TD2.computeFee(${fee}) from holder (${ethers.utils.formatUnits(h.vinu, 18)} VINU) = ${gotHolder}, expected ${wantHolder}`)
            wantNon = expectedFee(fee, nonVinu, tiers)
            const gotNon = await uint(NON_HOLDER, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [fee]))
            c(gotNon === wantNon, `TD2.computeFee(${fee}) from non-holder (${ethers.utils.formatUnits(nonVinu, 18)} VINU) = ${gotNon}, expected ${wantNon}`)
        })
        await soft(routing, `liquidity and quotes for ${pool}`, async c => {
            const liquidity = BigInt((await must(pool, ABI.pool, 'liquidity')).toString())
            const activating = activate.includes(pool)
            if ((expectOn || activating) && !routing) c(liquidity > 0n, `pool has liquidity (${liquidity})${activating ? ' (about to be switched on)' : ''}`)
            else console.log(`     pool liquidity ${liquidity}${routing ? ' (routing only: quotes skipped)' : liquidity === 0n ? ' (drained: the quotes are skipped; the override and fee checks above still apply)' : ''}`)
            const fee = f.fee
            if (liquidity === 0n || routing || wantHolder === null || wantNon === null || !holder || fee === null) return // for a pool expected ON (full mode) the FAIL above names a drained pool
            // end to end through pool.swap: quoter from holder vs non-holder
            const h: Holder = holder
            const [t0, t1] = await Promise.all([must(pool, ABI.pool, 'token0'), must(pool, ABI.pool, 'token1')])
            const dec1 = Number(await must(t1, ABI.erc20, 'decimals'))
            const amountIn = ethers.utils.parseUnits('100', dec1)
            const qH = await quote(h.address, t1, t0, fee, amountIn, h.funding ?? {})
            const qN = await quote(NON_HOLDER, t1, t0, fee, amountIn)
            c(qH !== null && qN !== null, `quoter answers for 100 token1 -> token0 (holder ${qH ?? 'reverted'}, non-holder ${qN ?? 'reverted'})`)
            if (qH === null || qN === null) return
            // holder vs non-holder: the one with the smaller expected fee gets more out (equal fees, equal outputs)
            const compare = (x: ethers.BigNumber, y: ethers.BigNumber, wx: number, wy: number) => (wx < wy ? x.gt(y) : wx > wy ? x.lt(y) : x.eq(y))
            const rule = (wx: number, wy: number) => (wx < wy ? 'holder must get more' : wx > wy ? 'non-holder has the larger discount: holder must get less' : 'must be equal')
            const wH = expectOn ? wantHolder : fee
            const wN = expectOn ? wantNon : fee
            c(compare(qH, qN, wH, wN), `quoter 100 token1 -> token0: holder ${qH} vs non-holder ${qN} (${rule(wH, wN)})`)
            if (activating) {
                // the same quotes with this pool's override set to TieredDiscount #2 (state override, same block): what ON will do
                const on = overrideTo(pool, PILOT_DISCOUNT)
                const pH = await quote(h.address, t1, t0, fee, amountIn, mergeOverrides(h.funding ?? {}, on))
                const pN = await quote(NON_HOLDER, t1, t0, fee, amountIn, on)
                c(pH !== null && pN !== null, `with the pilot switched on (state override): quoter answers (holder ${pH ?? 'reverted'}, non-holder ${pN ?? 'reverted'})`)
                if (pH === null || pN === null) return
                // the discount itself: the qualifying holder gets more out with the pilot on than with it off
                c(wantHolder < fee && pH.gt(qH), `with the pilot switched on the holder gets more: ${pH} vs ${qH} with it off (expected fee ${wantHolder} < ${fee})`)
                // each account's output follows its own expected fee: more when discounted, unchanged otherwise
                c(wantNon < fee ? pN.gt(qN) : pN.eq(qN), `with the pilot switched on the non-holder gets ${pN} vs ${qN} with it off (${wantNon < fee ? `discounted to ${wantNon}: must get more` : 'no discount: must be equal'})`)
                c(compare(pH, pN, wantHolder, wantNon), `with the pilot switched on: holder ${pH} vs non-holder ${pN} (${rule(wantHolder, wantNon)})`)
            }
        })
    }
}

/** The target Safe executed the canary (table B, or the table-A no-op): required before migration step 2. */
async function canary() {
    const nonce = Number(await must(SAFE.address, ABI.safe, 'nonce'))
    const snapshot = require('../../docs/owner-actions/state-snapshot.json')
    const created = snapshot.safeInfrastructure.safesFromProxyFactory.find((x: any) => x.address === SAFE.address)?.createdBlock ?? 0
    const executed = await executedSafeTxHashes(SAFE.address, created, await provider.getBlockNumber())
    const updates = await tableUpdates(SAFE.address, nonce, executed) // shared with migration.ts
    const hit = updates[0]
    check(!!hit, hit ? `the Safe executed the table-${hit.table} canary at nonce ${hit.nonce} (tx ${hit.txHash}, block ${hit.block})` : `no ExecutionSuccess for the canary on ${SAFE.address} at any nonce below ${nonce}`)
    for (const u of updates.slice(1)) console.log(`     later table update: table ${u.table} at nonce ${u.nonce} (tx ${u.txHash})`)
    const owner = await must(PILOT_DISCOUNT, ABI.tiered, 'owner')
    check(owner === SAFE.address, `TieredDiscount #2 owner() is the Safe (${owner})`)
}

/**
 * Right before a TieredDiscount #2 updateInfo file (01, 01alt, 01b) executes: the Safe owns TieredDiscount #2,
 * and it still holds exactly table A with the VINU token, the state every such file was generated and
 * audited from. The deployer can change the table or token until ownership step 1 without moving the
 * Safe nonce, so a table-A "no-op" could otherwise overwrite fees nobody checked.
 */
async function td2() {
    const owner = await must(PILOT_DISCOUNT, ABI.tiered, 'owner')
    check(owner === SAFE.address, `TieredDiscount #2 owner() is the target Safe ${SAFE.address} (live: ${owner})`)
    const t = await tieredTable(PILOT_DISCOUNT)
    const live = whichTable(t.thresholds, t.discounts)
    check(live === 'A', `TieredDiscount #2 holds exactly table A (live: ${live ?? 'neither A nor B'})`)
    const token = await must(PILOT_DISCOUNT, ABI.tiered, 'token')
    check(token === ADDR.VINU, `TieredDiscount #2 token() is VINU (live: ${token})`)
}

/**
 * Every pool of the nine pinned factories (plan-constants FACTORY_CONTROLLERS), enumerated live from
 * their PoolCreated logs; every pool of the pinned baseline (known-pools.json) must be among them, and no
 * Controller may let anyone create a pool outside it with a fee manager other than the OFM (current
 * factory) or none (plan-constants poolGate). A current-factory pool must route through the OFM with
 * override 0x0, except an approved pilot pool (selected or not: stopping one pool leaves the other
 * running), which may be TieredDiscount #2 unless PILOT_TD2_UNREFERENCED=yes. A legacy-factory pool
 * must never reference TieredDiscount #2 (its feeManager is immutable), and its OFM override must be
 * 0x0 whatever its feeManager. Also
 * the OFM default (NoDiscount) and the Controller's default for the current factory (the OFM). Any
 * failed read aborts with exit 1 (fail-closed).
 */
export async function pools(poolList = factoryPoolList) {
    if (process.env.PILOT_TD2_UNREFERENCED && !['yes', 'no'].includes(process.env.PILOT_TD2_UNREFERENCED)) throw new Error('PILOT_TD2_UNREFERENCED must be yes, no or unset')
    const strict = process.env.PILOT_TD2_UNREFERENCED === 'yes'
    if (strict) console.log('PILOT_TD2_UNREFERENCED=yes: no pool may route through TieredDiscount #2, approved pilot pools included (a table change would move their fees)')
    const head = await provider.getBlockNumber()
    // the same rules migration.ts and audit.ts apply (plan-constants poolGate)
    const g = await poolGate(await poolList(head), strict)
    check(g.ofmDefault === ADDR.noDiscount, `OFM.defaultFeeManager() is NoDiscount (live: ${g.ofmDefault})`)
    console.log(`     ${g.current} current-factory pools and ${g.legacy} legacy-factory pools found from PoolCreated logs up to block ${head} (${FACTORY_CONTROLLERS.length} factories, each scan matching the factory's nonce; ${Object.values(KNOWN_POOLS.factories).flat().length} required from the block-${KNOWN_POOLS.block} baseline)`)
    for (const p of g.pilotOn) console.log(`     pilot ON: ${p}${PILOT_POOLS.includes(p) ? '' : ' (approved, not in this PILOT_POOLS selection)'}`)
    console.log(`     legacy pools by feeManager: ${Object.entries(g.managers).map(([m, n]) => `${m} ×${n}`).join(', ') || 'none'}`)
    // one FAIL per problem, or one summary when there is none
    if (g.poolProblems.length) for (const why of g.poolProblems) check(false, why)
    else check(true, `every pinned-baseline pool found; Controller.defaultFeeManager(current factory) is the OFM and every other createStandardPool Controller's default is 0x0; every one of the ${g.current} current-factory pools routes through the OFM with override 0x0${g.pilotOn.length && !strict ? `, except ${g.pilotOn.length} pilot pool(s) on TieredDiscount #2` : ''}; none of the ${g.legacy} legacy pools references TieredDiscount #2 or has an OFM override`)
}

/** The chain reads of `ownership`, in the order it makes them (the tests pass synthetic ones). */
export const ownershipReads = {
    verifySafe: () => verifySafe(SAFE),
    owner: (contract: string) => must(contract, ABI.ownable, 'owner'),
    factoryOwner: (factory: string) => must(factory, ABI.factory, 'owner'),
    unplanned: async () => eoaOwnedOutsidePlan(await provider.getBlockNumber()),
}
export async function ownership(expect: 'pre' | 'progress' | 'post', reads = ownershipReads) {
    const inv = require('../../docs/owner-actions/migration-inventory.json')
    const steps = require('../../docs/owner-actions/safe-tx-batch.json').eoaTransactions.steps
    const { live, problems } = await reads.verifySafe()
    check(problems.length === 0, `target Safe ${SAFE.address} matches the approved identity (proxy code, masterCopy, VERSION, ${SAFE.threshold}-of-${SAFE.owners.length} owners, no modules, no guard, fallback handler)${problems.length ? ': ' + problems.join('; ') : ''}`)
    check(inv.targetSafe.address === SAFE.address, `inventory was generated for ${inv.targetSafe.address}, this run targets ${SAFE.address}`)
    console.log(`Safe nonce ${live.nonce}`)
    const targets = steps.map((s: any) => s.to)
    check(JSON.stringify(targets) === JSON.stringify(MIGRATION_ORDER), `the ${steps.length} EOA steps are exactly the ${MIGRATION_ORDER.length} VinuSwap contracts of plan-constants.ts, each once, in plan order`)
    const states: string[] = []
    for (const s of steps) {
        const decoded = ABI.ofm.parseTransaction({ data: s.data })
        check(decoded.name === 'transferOwnership' && decoded.args.newOwner === SAFE.address, `step ${s.step} calldata is transferOwnership(${decoded.args.newOwner})`)
        check(s.from === ADDR.deployer && s.value === '0', `step ${s.step} is sent by the deployer EOA with value 0`)
        const o = await reads.owner(s.to)
        const state = o === SAFE.address ? 'SAFE' : o === ADDR.deployer ? 'EOA' : 'OTHER'
        states.push(state)
        const want = expect === 'pre' ? state === 'EOA' : expect === 'post' ? state === 'SAFE' : state !== 'OTHER'
        check(want, `step ${String(s.step).padStart(2)} ${state.padEnd(5)} ${s.to} ${s.contract}`)
    }
    if (expect === 'progress') {
        const firstEoa = states.indexOf('EOA')
        check(firstEoa === -1 || states.slice(firstEoa).every(x => x === 'EOA'), `steps ran in order: ${states.filter(x => x === 'SAFE').length} done, then only EOA-owned steps remain`)
    }
    const pairs = inv.factoriesControlledViaControllers.map((f: any) => [f.factory, f.owner] as [string, string])
    const pairProblems = factoryPairProblems(pairs)
    check(pairProblems.length === 0, `the inventory's ${pairs.length} factory → Controller pairs are exactly the ${FACTORY_CONTROLLERS.length} pinned in plan-constants.ts${pairProblems.length ? ': ' + pairProblems.join('; ') : ''}`)
    for (const [f, c] of FACTORY_CONTROLLERS) check((await reads.factoryOwner(f)) === c, `factory ${f} still owned by its Controller ${c}`)
    // live discovery: anything the EOA owns that the plan does not classify (created or received since the survey)
    const unplanned = await reads.unplanned()
    check(unplanned.length === 0, unplanned.length ? `the EOA owns contracts the plan does not classify: ${unplanned.map(u => `${u.address} (${u.how})`).join('; ')}` : 'the EOA owns no contract outside the plan (snapshot contracts, deployer nonces since the snapshot, ownership events since the snapshot block)')
}

async function main() {
    await assertChain()
    const [mode, a, b] = process.argv.slice(2)
    if (mode === 'pilot' && (a === 'on' || a === 'off' || a === 'mixed') && (b === 'A' || b === 'B' || b === 'any')) {
        // only the holder fallback needs the scan: withTransferScan prefetches it and reruns the whole check (results reset)
        await withTransferScan(() => pilot(a, b), () => { failed = false })
    }
    else if (mode === 'ownership' && (a === 'pre' || a === 'progress' || a === 'post')) await ownership(a)
    else if (mode === 'canary') await canary()
    else if (mode === 'td2') await td2()
    else if (mode === 'pools') await pools()
    else throw new Error('usage: check.ts pilot on|off|mixed A|B|any   |   check.ts canary   |   check.ts td2   |   check.ts pools   |   check.ts ownership pre|progress|post')
    if (failed) process.exit(1)
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1) })
