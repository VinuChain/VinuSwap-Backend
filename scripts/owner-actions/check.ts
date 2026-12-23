// Read-only checks to run before and after each owner action. Each mode states
// the state it expects and fails (exit code 1) on anything else.
//
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot off A    # before the canary
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot off B    # after the canary (option B)
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot on B     # pilot running on every selected pool
//   PILOT_EXPECT=<pool>:on,<pool>:off \
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot mixed B  # pools in different states
//   npx ts-node --transpile-only scripts/owner-actions/check.ts canary          # the Safe executed the canary (before step 2)
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership pre       # before step 1: all EOA
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership progress  # mid-migration: SAFE… then EOA…
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership post      # done: all SAFE
//
// Optional env: PILOT_HOLDER=<address holding VINU> (default: the largest live balance among the
// survey's traders), PILOT_POOLS=<subset>, and the TARGET_SAFE / EXPECT_OWNERS / EXPECT_THRESHOLD
// trio of safe-constants.ts.
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, call, must, provider, simulate } from './lib'
import { discountFor, expectedFee, pickHolder, PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, whichTable, ZERO } from './pilot-constants'
import { CANARY, MIGRATION_ORDER } from './plan-constants'
import { executedSafeTxHashes, safeTxHashLocal, targetSafe, verifySafe } from './safe-constants'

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

async function pilot(mode: 'on' | 'off' | 'mixed', table: 'A' | 'B') {
    const want = expectedStates(mode)
    const tiers = table === 'A' ? TIERS_A : TIERS_B
    check((await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager')) === ADDR.noDiscount, 'OFM.defaultFeeManager() is still NoDiscount 0xb961…1be (the pilot never touches the default)')
    const tdOwner = await must(PILOT_DISCOUNT, ABI.tiered, 'owner')
    check(tdOwner === ADDR.deployer || tdOwner === SAFE.address, `TieredDiscount #2 owner ${tdOwner} is the EOA or the target Safe`)
    check((await must(PILOT_DISCOUNT, ABI.tiered, 'token')) === ADDR.VINU, 'TieredDiscount #2 token() is VINU')
    const thresholds: string[] = []
    const discounts: number[] = []
    for (let i = 0; i < tiers.length + 1; i++) {
        const t = await call(PILOT_DISCOUNT, ABI.tiered, 'thresholds', [i]) // reverts past the end of the array
        if (t === null) break
        thresholds.push(BigInt(t).toString())
        discounts.push(Number(await must(PILOT_DISCOUNT, ABI.tiered, 'discounts', [i])))
    }
    check(whichTable(thresholds, discounts) === table, `TieredDiscount #2 holds exactly table ${table} (live: ${whichTable(thresholds, discounts) ?? 'neither A nor B'})`)

    const { address: HOLDER, vinu: holderVinu } = await pickHolder(Object.keys(require('../../docs/owner-actions/state-snapshot.json').origins))
    console.log(`holder ${HOLDER}: ${ethers.utils.formatUnits(holderVinu, 18)} VINU (tier ${discountFor(holderVinu, tiers)} bps under table ${table})`)
    check(BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [NON_HOLDER])).toString()) === 0n, `non-holder ${NON_HOLDER} holds no VINU`)
    for (const pool of PILOT_POOLS) {
        const expectOn = want[pool]
        const [t0, t1, fee] = await Promise.all([must(pool, ABI.pool, 'token0'), must(pool, ABI.pool, 'token1'), must(pool, ABI.pool, 'fee')])
        const override = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        console.log(`\npool ${pool} fee ${fee}`)
        check(override === (expectOn ? PILOT_DISCOUNT : ZERO), `feeManagerOverride = ${override} (expected ${expectOn ? 'TieredDiscount #2: pilot ON' : '0x0: pilot OFF'})`)
        const liquidity = BigInt((await must(pool, ABI.pool, 'liquidity')).toString())
        check(liquidity > 0n, `pool has liquidity (${liquidity})`)
        if (liquidity === 0n) continue // nothing below can be quoted; the FAIL above names it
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
    let hit: any = null
    for (let k = 0; k < nonce && !hit; k++) for (const t of ['B', 'A'] as const) {
        const h = safeTxHashLocal(SAFE.address, CANARY.to, CANARY[t], k).toLowerCase()
        const e = executed.find(x => x.safeTxHash === h)
        if (e) { hit = { table: t, nonce: k, ...e }; break }
    }
    check(!!hit, hit ? `the Safe executed the table-${hit.table} canary at nonce ${hit.nonce} (tx ${hit.txHash}, block ${hit.block})` : `no ExecutionSuccess for the canary on ${SAFE.address} at any nonce below ${nonce}`)
    const owner = await must(CANARY.to, ABI.tiered, 'owner')
    check(owner === SAFE.address, `TieredDiscount #2 owner() is the Safe (${owner})`)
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
    const pairs = inv.factoriesControlledViaControllers.map((f: any) => [f.factory, f.owner])
    check(pairs.length === 9, `${pairs.length} factory → Controller pairs recorded (expected 9: 3 surveyed, 6 abandoned generations)`)
    for (const [f, c] of [[ADDR.factory, ADDR.controller], [ADDR.legacyFactory1, ADDR.legacyController], [ADDR.legacyFactory2, ADDR.legacyController]]) {
        check(pairs.some(([pf, pc]: string[]) => pf === f && pc === c), `pair ${f} → ${c} is recorded`)
    }
    for (const [f, c] of pairs) check((await must(f, ABI.factory, 'owner')) === c, `factory ${f} still owned by its Controller ${c}`)
}

async function main() {
    await assertChain()
    const [mode, a, b] = process.argv.slice(2)
    if (mode === 'pilot' && (a === 'on' || a === 'off' || a === 'mixed') && (b === 'A' || b === 'B')) await pilot(a, b)
    else if (mode === 'ownership' && (a === 'pre' || a === 'progress' || a === 'post')) await ownership(a)
    else if (mode === 'canary') await canary()
    else throw new Error('usage: check.ts pilot on|off|mixed A|B   |   check.ts canary   |   check.ts ownership pre|progress|post')
    if (failed) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
