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
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pools           # every current-factory pool, fail-closed
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership pre       # before step 1: all EOA
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership progress  # mid-migration: SAFE… then EOA…
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership post      # done: all SAFE
//
// A pool expected OFF may have no liquidity (a drained pool can still be switched off): its
// override and fee checks still run, and only the quotes are skipped. A pool expected ON must
// have liquidity, except with PILOT_STOPPING=yes: while the pilot is being stopped (every check a
// stop packet prints), only routing is checked (overrides, OFM default, TieredDiscount #2 owner,
// token, table and fees, with eth_calls that need no liquidity), and liquidity and quotes are
// informational for every pool, so a drained pool still ON never blocks its own OFF.
//
// Optional env: PILOT_HOLDER=<address holding VINU> (default: the largest live balance among the
// survey's traders), PILOT_POOLS=<subset>, and the TARGET_SAFE / EXPECT_OWNERS / EXPECT_THRESHOLD
// trio of safe-constants.ts.
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, call, getLogs, must, provider, simulate } from './lib'
import { APPROVED_PILOT_POOLS, discountFor, expectedFee, pickHolder, PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, whichTable, ZERO } from './pilot-constants'
import { FACTORY_CONTROLLERS, factoryPairProblems, MIGRATION_ORDER, tableUpdates } from './plan-constants'
import { executedSafeTxHashes, targetSafe, verifySafe } from './safe-constants'

const NON_HOLDER = '0x1111111111111111111111111111111111111111'
const SAFE = targetSafe()
let failed = false
const check = (ok: boolean, msg: string) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`)
    if (!ok) failed = true
}
const raw = async (from: string, to: string, data: string) => provider.send('eth_call', [{ from, to, data }, 'latest'])
const uint = async (from: string, to: string, data: string) => Number(BigInt(await raw(from, to, data)))

/** amountOut, or null when the quote reverts (a transport failure throws). */
async function quote(from: string, tokenIn: string, tokenOut: string, fee: number, amountIn: ethers.BigNumber) {
    const data = ABI.quoter.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 }])
    const r = await simulate(from, ADDR.quoter, data)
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

async function pilot(mode: 'on' | 'off' | 'mixed', table: 'A' | 'B' | 'any') {
    const want = expectedStates(mode)
    const stopping = process.env.PILOT_STOPPING === 'yes'
    if (process.env.PILOT_STOPPING && !stopping) throw new Error('PILOT_STOPPING must be yes or unset')
    if (stopping) console.log('PILOT_STOPPING=yes: routing only; liquidity and quotes are informational for every pool')
    check((await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager')) === ADDR.noDiscount, 'OFM.defaultFeeManager() is still NoDiscount 0xb961…1be (the pilot never touches the default)')
    const tdOwner = await must(PILOT_DISCOUNT, ABI.tiered, 'owner')
    check(tdOwner === ADDR.deployer || tdOwner === SAFE.address, `TieredDiscount #2 owner ${tdOwner} is the EOA or the target Safe`)
    check((await must(PILOT_DISCOUNT, ABI.tiered, 'token')) === ADDR.VINU, 'TieredDiscount #2 token() is VINU')
    const thresholds: string[] = []
    const discounts: number[] = []
    for (let i = 0; i < 64; i++) { // the whole live array (a pinned table has 5 entries)
        const t = await call(PILOT_DISCOUNT, ABI.tiered, 'thresholds', [i]) // reverts past the end of the array
        if (t === null) break
        thresholds.push(BigInt(t).toString())
        discounts.push(Number(await must(PILOT_DISCOUNT, ABI.tiered, 'discounts', [i])))
    }
    const liveTable = whichTable(thresholds, discounts)
    if (table === 'any') console.log(`TieredDiscount #2 holds ${liveTable ? `table ${liveTable}` : 'neither pinned table'} (not checked: "any"; expected fees follow the live table)`)
    else check(liveTable === table, `TieredDiscount #2 holds exactly table ${table} (live: ${liveTable ?? 'neither A nor B'})`)
    // the fee a holder gets from TieredDiscount #2 follows its live table (with "any", whatever that is)
    const tiers = table === 'A' ? TIERS_A : table === 'B' ? TIERS_B : thresholds.map((t, i) => ({ threshold: t, discountBps: discounts[i] }))

    const { address: HOLDER, vinu: holderVinu } = await pickHolder(Object.keys(require('../../docs/owner-actions/state-snapshot.json').origins))
    console.log(`holder ${HOLDER}: ${ethers.utils.formatUnits(holderVinu, 18)} VINU (tier ${discountFor(holderVinu, tiers)} bps under the ${table === 'any' ? 'live' : `table-${table}`} thresholds)`)
    check(BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [NON_HOLDER])).toString()) === 0n, `non-holder ${NON_HOLDER} holds no VINU`)
    for (const pool of PILOT_POOLS) {
        const expectOn = want[pool]
        const [t0, t1, fee] = await Promise.all([must(pool, ABI.pool, 'token0'), must(pool, ABI.pool, 'token1'), must(pool, ABI.pool, 'fee')])
        const override = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        console.log(`\npool ${pool} fee ${fee}`)
        check(override === (expectOn ? PILOT_DISCOUNT : ZERO), `feeManagerOverride = ${override} (expected ${expectOn ? 'TieredDiscount #2: pilot ON' : '0x0: pilot OFF'})`)
        const liquidity = BigInt((await must(pool, ABI.pool, 'liquidity')).toString())
        if (expectOn && !stopping) check(liquidity > 0n, `pool has liquidity (${liquidity})`)
        else console.log(`     pool liquidity ${liquidity}${stopping ? ' (stopping: the quotes below are skipped; the override and fee checks still apply)' : liquidity === 0n ? ' (drained: the quotes below are skipped; the override and fee checks still apply)' : ''}`)
        // TieredDiscount answers on tx.origin, so an eth_call `from` the holder is the holder's fee
        const wantHolder = expectedFee(fee, holderVinu, tiers)
        const gotHolder = await uint(HOLDER, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [fee]))
        check(gotHolder === wantHolder, `TD2.computeFee(${fee}) from holder (${ethers.utils.formatUnits(holderVinu, 18)} VINU) = ${gotHolder}, expected ${wantHolder} under table ${table}`)
        const gotNon = await uint(NON_HOLDER, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [fee]))
        check(gotNon === fee, `TD2.computeFee(${fee}) from non-holder = ${gotNon}, expected ${fee}`)
        // OFM answers on msg.sender (the pool); in an eth_call from the pool, tx.origin is the pool too
        const poolVinu = BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [pool])).toString())
        const wantPool = expectOn ? expectedFee(fee, poolVinu, tiers) : fee
        const gotPool = await uint(pool, ADDR.ofm, ABI.ofm.encodeFunctionData('computeFee', [fee]))
        check(gotPool === wantPool, `OFM.computeFee(${fee}) from the pool = ${gotPool}, expected ${wantPool}`)
        if (liquidity === 0n || stopping) continue // nothing to quote, or stopping; for a pool expected ON (not stopping) the FAIL above names a drained pool
        // end to end through pool.swap: quoter from holder vs non-holder
        const dec1 = Number(await must(t1, ABI.erc20, 'decimals'))
        const amountIn = ethers.utils.parseUnits('100', dec1)
        const qH = await quote(HOLDER, t1, t0, fee, amountIn)
        const qN = await quote(NON_HOLDER, t1, t0, fee, amountIn)
        check(qH !== null && qN !== null, `quoter answers for 100 token1 -> token0 (holder ${qH ?? 'reverted'}, non-holder ${qN ?? 'reverted'})`)
        if (qH === null || qN === null) continue
        const discounted = expectOn && wantHolder < fee
        check(discounted ? qH.gt(qN) : qH.eq(qN), `quoter 100 token1 -> token0: holder ${qH} vs non-holder ${qN} (${discounted ? 'holder must get more' : 'must be equal'})`)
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
 * Every pool the current factory created (enumerated live from its PoolCreated logs, not from a
 * file): feeManager is the OFM, and its override is 0x0, except an approved pilot pool (selected
 * or not: stopping one pool leaves the other running), which may be TieredDiscount #2. Also the OFM default (NoDiscount) and the Controller's default for the
 * factory (the OFM). Any failed read aborts with exit 1 (fail-closed).
 */
async function pools() {
    const snapshot = require('../../docs/owner-actions/state-snapshot.json')
    check((await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager')) === ADDR.noDiscount, 'OFM.defaultFeeManager() is NoDiscount')
    check((await must(ADDR.controller, ABI.controller, 'defaultFeeManager', [ADDR.factory])) === ADDR.ofm, 'Controller.defaultFeeManager(current factory) is the OFM')
    const created = snapshot.ownership.ownershipEventsNamingDeployer.find((e: any) => e.contract === ADDR.factory && e.event === 'OwnerChanged' && e.from === ZERO)
    if (!created) throw new Error('state-snapshot.json has no creation block for the current factory')
    const logs = await getLogs({ address: ADDR.factory, topics: [ethers.utils.id('PoolCreated(address,address,uint24,int24,address,address)')] }, created.block, await provider.getBlockNumber())
    const all = logs.map(l => ethers.utils.getAddress(ethers.utils.defaultAbiCoder.decode(['int24', 'address', 'address'], l.data)[2]))
    check(all.length > 0, `${all.length} current-factory pools found from PoolCreated logs`)
    let on = 0
    for (const pool of all) {
        const fm = await must(pool, ABI.pool, 'feeManager')
        const ov = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        const pilot = APPROVED_PILOT_POOLS.includes(pool)
        const okOverride = ov === ZERO || (pilot && ov === PILOT_DISCOUNT)
        if (ov === PILOT_DISCOUNT && pilot) { on++; console.log(`     pilot ON: ${pool}${PILOT_POOLS.includes(pool) ? '' : ' (approved, not in this PILOT_POOLS selection)'}`) }
        if (fm !== ADDR.ofm || !okOverride) check(false, `pool ${pool}: feeManager ${fm}, override ${ov}${pilot ? ' (pilot pool)' : ''}`)
    }
    check(!failed, `every one of the ${all.length} pools routes through the OFM with override 0x0${on ? `, except ${on} pilot pool(s) on TieredDiscount #2` : ''}`)
}

async function ownership(expect: 'pre' | 'progress' | 'post') {
    const inv = require('../../docs/owner-actions/migration-inventory.json')
    const steps = require('../../docs/owner-actions/safe-tx-batch.json').eoaTransactions.steps
    const { live, problems } = await verifySafe(SAFE)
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
        const o = await must(s.to, ABI.ownable, 'owner')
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
    for (const [f, c] of FACTORY_CONTROLLERS) check((await must(f, ABI.factory, 'owner')) === c, `factory ${f} still owned by its Controller ${c}`)
}

async function main() {
    await assertChain()
    const [mode, a, b] = process.argv.slice(2)
    if (mode === 'pilot' && (a === 'on' || a === 'off' || a === 'mixed') && (b === 'A' || b === 'B' || b === 'any')) await pilot(a, b)
    else if (mode === 'ownership' && (a === 'pre' || a === 'progress' || a === 'post')) await ownership(a)
    else if (mode === 'canary') await canary()
    else if (mode === 'pools') await pools()
    else throw new Error('usage: check.ts pilot on|off|mixed A|B|any   |   check.ts canary   |   check.ts pools   |   check.ts ownership pre|progress|post')
    if (failed) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
