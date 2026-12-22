// Read-only checks to run before and after each owner action. Each mode states
// the state it expects and fails (exit code 1) on anything else.
//
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot off A    # before the canary
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot off B    # after the canary (option B)
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot on B     # pilot running
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership pre       # before step 1: all EOA
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership progress  # mid-migration: SAFE… then EOA…
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership post      # done: all SAFE
//
// Optional env: HOLDER=<address holding VINU>, PILOT_POOLS=<subset>, and the
// TARGET_SAFE / EXPECT_OWNERS / EXPECT_THRESHOLD trio of safe-constants.ts.
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, call, must, provider } from './lib'
import { expectedFee, PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, whichTable, ZERO } from './pilot-constants'
import { targetSafe, verifySafe } from './safe-constants'

const HOLDER = process.env.HOLDER || '0xDAAA428bFA92cB15326986cd490243801659447f'
const NON_HOLDER = '0x1111111111111111111111111111111111111111'
const SAFE = targetSafe()
let failed = false
const check = (ok: boolean, msg: string) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`)
    if (!ok) failed = true
}
const raw = async (from: string, to: string, data: string) => provider.send('eth_call', [{ from, to, data }, 'latest'])
const uint = async (from: string, to: string, data: string) => Number(BigInt(await raw(from, to, data)))

async function quote(from: string, tokenIn: string, tokenOut: string, fee: number, amountIn: ethers.BigNumber) {
    const data = ABI.quoter.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 }])
    return ABI.quoter.decodeFunctionResult('quoteExactInputSingle', await raw(from, ADDR.quoter, data)).amountOut as ethers.BigNumber
}

async function pilot(expectOn: boolean, table: 'A' | 'B') {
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

    const holderVinu = BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [HOLDER])).toString())
    check(BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [NON_HOLDER])).toString()) === 0n, `non-holder ${NON_HOLDER} holds no VINU`)
    for (const pool of PILOT_POOLS) {
        const [t0, t1, fee] = await Promise.all([must(pool, ABI.pool, 'token0'), must(pool, ABI.pool, 'token1'), must(pool, ABI.pool, 'fee')])
        const override = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        console.log(`\npool ${pool} fee ${fee}`)
        check(override === (expectOn ? PILOT_DISCOUNT : ZERO), `feeManagerOverride = ${override} (expected ${expectOn ? 'TieredDiscount #2: pilot ON' : '0x0: pilot OFF'})`)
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
        const amountIn = ethers.utils.parseUnits('100', 18)
        const qH = await quote(HOLDER, t1, t0, fee, amountIn)
        const qN = await quote(NON_HOLDER, t1, t0, fee, amountIn)
        const discounted = expectOn && wantHolder < fee
        check(discounted ? qH.gt(qN) : qH.eq(qN), `quoter 100 token1 -> token0: holder ${qH} vs non-holder ${qN} (${discounted ? 'holder must get more' : 'must be equal'})`)
    }
}

async function ownership(expect: 'pre' | 'progress' | 'post') {
    const inv = require('../../docs/owner-actions/migration-inventory.json')
    const steps = require('../../docs/owner-actions/safe-tx-batch.json').eoaTransactions.steps
    const { live, problems } = await verifySafe(SAFE)
    check(problems.length === 0, `target Safe ${SAFE.address} matches the approved identity (proxy code, masterCopy, VERSION, ${SAFE.threshold}-of-${SAFE.owners.length} owners, no modules, no guard, fallback handler)${problems.length ? ': ' + problems.join('; ') : ''}`)
    check(inv.targetSafe.address === SAFE.address, `inventory was generated for ${inv.targetSafe.address}, this run targets ${SAFE.address}`)
    console.log(`Safe nonce ${live.nonce}`)
    const expectedSteps = inv.inventory.filter((e: any) => ['live', 'pilot', 'abandoned'].includes(e.status)).length
    check(steps.length === expectedSteps && steps.length > 0, `${steps.length} EOA steps, one per VinuSwap contract in the inventory (${expectedSteps})`)
    const states: string[] = []
    for (const s of steps) {
        const decoded = ABI.ofm.parseTransaction({ data: s.data })
        check(decoded.name === 'transferOwnership' && decoded.args.newOwner === SAFE.address, `step ${s.step} calldata is transferOwnership(${decoded.args.newOwner})`)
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
    for (const [f, c] of [[ADDR.factory, ADDR.controller], [ADDR.legacyFactory1, ADDR.legacyController], [ADDR.legacyFactory2, ADDR.legacyController]]) {
        check((await must(f, ABI.factory, 'owner')) === c, `factory ${f} still owned by its Controller ${c}`)
    }
}

async function main() {
    await assertChain()
    const [mode, a, b] = process.argv.slice(2)
    if (mode === 'pilot' && (a === 'on' || a === 'off') && (b === 'A' || b === 'B')) await pilot(a === 'on', b)
    else if (mode === 'ownership' && (a === 'pre' || a === 'progress' || a === 'post')) await ownership(a)
    else throw new Error('usage: check.ts pilot on|off A|B   |   check.ts ownership pre|progress|post')
    if (failed) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
