// Read-only checks to run before and after each owner action.
//
//   npx ts-node --transpile-only scripts/owner-actions/check.ts pilot      # pilot state of every pilot pool
//   npx ts-node --transpile-only scripts/owner-actions/check.ts ownership  # owner() of every migrated contract
//
// Optional env: HOLDER=<address holding VINU above tier 1>, TARGET_SAFE=<safe>.
// Exit code 1 if an invariant that must always hold is broken.
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, call, provider } from './lib'
import { PILOT_DISCOUNT, PILOT_POOLS, ZERO } from './pilot-constants'

const HOLDER = process.env.HOLDER || '0xDAAA428bFA92cB15326986cd490243801659447f'
const NON_HOLDER = '0x1111111111111111111111111111111111111111'
const TARGET_SAFE = process.env.TARGET_SAFE || ADDR.payee
let failed = false
const check = (ok: boolean, msg: string) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`)
    if (!ok) failed = true
}
const raw = async (from: string, to: string, data: string) => provider.send('eth_call', [{ from, to, data }, 'latest'])

async function quote(from: string, pool: string, tokenIn: string, tokenOut: string, fee: number, amountIn: ethers.BigNumber) {
    const data = ABI.quoter.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 }])
    return ABI.quoter.decodeFunctionResult('quoteExactInputSingle', await raw(from, ADDR.quoter, data)).amountOut as ethers.BigNumber
}

async function pilot() {
    check((await call(ADDR.ofm, ABI.ofm, 'defaultFeeManager')) === ADDR.noDiscount, 'OFM.defaultFeeManager() is still NoDiscount 0xb961...1be (pilot must not touch the default)')
    const holderVinu: ethers.BigNumber = await call(ADDR.VINU, ABI.erc20, 'balanceOf', [HOLDER])
    const holderFeeFor3000 = Number(await call(PILOT_DISCOUNT, ABI.tiered, 'computeFeeFor', [3000, HOLDER]))
    console.log(`holder ${HOLDER}: ${ethers.utils.formatUnits(holderVinu, 18)} VINU -> TD2.computeFeeFor(3000) = ${holderFeeFor3000}`)
    for (const pool of PILOT_POOLS) {
        const [t0, t1, fee] = await Promise.all([call(pool, ABI.pool, 'token0'), call(pool, ABI.pool, 'token1'), call(pool, ABI.pool, 'fee')])
        const override = await call(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        const on = override === PILOT_DISCOUNT
        console.log(`\npool ${pool} fee ${fee}: feeManagerOverride = ${override} -> pilot ${on ? 'ON' : override === ZERO ? 'OFF' : 'UNEXPECTED'}`)
        check(override === ZERO || override === PILOT_DISCOUNT, 'override is 0x0 (off) or TieredDiscount #2 (on)')
        // TieredDiscount answers on tx.origin: an eth_call `from` the holder
        const tdFromHolder = Number(BigInt(await raw(HOLDER, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [fee]))))
        const tdFromNon = Number(BigInt(await raw(NON_HOLDER, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [fee]))))
        console.log(`TD2.computeFee(${fee}) from holder = ${tdFromHolder}, from non-holder = ${tdFromNon}`)
        // OFM answers on msg.sender (the pool): call it `from` the pool to see the routing
        const ofmFromPool = Number(BigInt(await raw(pool, ADDR.ofm, ABI.ofm.encodeFunctionData('computeFee', [fee]))))
        const expectFromPool = on ? Number(await call(PILOT_DISCOUNT, ABI.tiered, 'computeFeeFor', [fee, pool])) : fee
        check(ofmFromPool === expectFromPool, `OFM.computeFee(${fee}) from the pool = ${ofmFromPool} (expected ${expectFromPool}: ${on ? 'TD2 applied to tx.origin = pool in an eth_call' : 'NoDiscount'})`)
        // end to end through pool.swap: quoter from holder vs non-holder
        const amountIn = ethers.utils.parseUnits('100', 18)
        const qH = await quote(HOLDER, pool, t1, t0, fee, amountIn)
        const qN = await quote(NON_HOLDER, pool, t1, t0, fee, amountIn)
        const discounted = on && tdFromHolder < fee
        check(discounted ? qH.gt(qN) : qH.eq(qN), `quoter 100 token1 -> token0: holder ${qH.toString()} vs non-holder ${qN.toString()} (${discounted ? 'holder must get more' : 'must be equal'})`)
    }
}

async function ownership() {
    const inv = require('../../docs/owner-actions/migration-inventory.json')
    const steps = require('../../docs/owner-actions/safe-tx-batch.json').eoaTransactions.steps
    const owners = await call(TARGET_SAFE, ABI.safe, 'getOwners')
    const threshold = Number(await call(TARGET_SAFE, ABI.safe, 'getThreshold'))
    check(JSON.stringify(owners) === JSON.stringify(inv.targetSafe.owners) && threshold === inv.targetSafe.threshold, `target Safe ${TARGET_SAFE} still has the recorded owners and threshold ${threshold}`)
    for (const s of steps) {
        const o = await call(s.to, ABI.ownable, 'owner')
        const state = o === TARGET_SAFE ? 'SAFE' : o === ADDR.deployer ? 'EOA ' : 'OTHER'
        check(state !== 'OTHER', `step ${String(s.step).padStart(2)} ${state} ${s.to} ${s.contract}`)
    }
    for (const [f, c] of [[ADDR.factory, ADDR.controller], [ADDR.legacyFactory1, ADDR.legacyController], [ADDR.legacyFactory2, ADDR.legacyController]]) {
        check((await call(f, ABI.factory, 'owner')) === c, `factory ${f} still owned by its Controller ${c}`)
    }
}

async function main() {
    await assertChain()
    const mode = process.argv[2]
    if (mode === 'pilot') await pilot()
    else if (mode === 'ownership') await ownership()
    else throw new Error('usage: check.ts pilot|ownership')
    if (failed) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
