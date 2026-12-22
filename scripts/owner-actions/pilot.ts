// VINU fee-discount pilot: live checks, eth_call simulations (with state
// overrides, nothing is sent) and the exact calldata for turning the pilot on
// and off. Reads docs/owner-actions/state-snapshot.json (from survey.ts) for the
// 90-day swap sample and writes docs/owner-actions/discount-pilot.json.
//
//   npx ts-node --transpile-only scripts/owner-actions/pilot.ts
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, call, codeHash, must, provider, writeJson } from './lib'
import { discountFor, PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, whichTable, ZERO } from './pilot-constants'
import { targetSafe } from './safe-constants'

const snapshot = require('../../docs/owner-actions/state-snapshot.json')

const HOLDER = '0xDAAA428bFA92cB15326986cd490243801659447f' // largest VINU balance among the 22 tx.origins of the last 90 days
const NON_HOLDER = '0x1111111111111111111111111111111111111111'

const ofmOverrideSlot = (pool: string) => ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [pool, 3]))
const thresholdSlot = (i: number) => ethers.BigNumber.from(ethers.utils.keccak256(ethers.utils.hexZeroPad('0x2', 32))).add(i).toHexString()
const word = (v: string | bigint) => ethers.utils.hexZeroPad(ethers.BigNumber.from(v.toString()).toHexString(), 32)

function overrides(pool: string | null, tiers: any[] | null) {
    const o: any = {}
    if (pool) o[ADDR.ofm] = { stateDiff: { [ofmOverrideSlot(pool)]: word(PILOT_DISCOUNT) } }
    if (tiers) {
        const sd: any = {}
        tiers.forEach((t, i) => (sd[ethers.utils.hexZeroPad(thresholdSlot(i), 32)] = word(t.threshold)))
        o[PILOT_DISCOUNT] = { stateDiff: sd }
    }
    return o
}

async function rawCall(from: string, to: string, data: string, ov: any) {
    try {
        return { ok: true, result: await provider.send('eth_call', [{ from, to, data }, 'latest', ov]) }
    } catch (e: any) {
        return { ok: false, error: String(e?.body || e?.message || e).slice(0, 300) }
    }
}

async function quote(from: string, pool: any, tokenIn: string, amountIn: string, ov: any) {
    const tokenOut = tokenIn === pool.token0 ? pool.token1 : pool.token0
    const data = ABI.quoter.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn, fee: pool.fee, sqrtPriceLimitX96: 0 }])
    const r = await rawCall(from, ADDR.quoter, data, ov)
    if (!r.ok) return { error: r.error }
    const d = ABI.quoter.decodeFunctionResult('quoteExactInputSingle', r.result)
    return { amountOut: d.amountOut.toString(), gasEstimate: d.gasEstimate.toString() }
}

function byteDiff(a: string, b: string) {
    const x = Buffer.from(a.slice(2), 'hex')
    const y = Buffer.from(b.slice(2), 'hex')
    const ranges: [number, number][] = []
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if (x[i] !== y[i]) {
            const last = ranges[ranges.length - 1]
            if (last && last[1] === i - 1) last[1] = i
            else ranges.push([i, i])
        }
    }
    return ranges
}

async function main() {
    await assertChain()
    const head = parseInt(await provider.send('eth_blockNumber', []), 16)

    // ---- live state (re-read, not taken from the snapshot) ----
    const pools = snapshot.pools.current
    const overridesLive = []
    for (const p of pools) overridesLive.push({ pool: p.address, pair: p.pair, fee: p.fee, feeManager: await must(p.address, ABI.pool, 'feeManager'), feeManagerOverride: await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [p.address]) })
    const live = {
        block: head,
        overridableFeeManager: {
            address: ADDR.ofm,
            owner: await must(ADDR.ofm, ABI.ofm, 'owner'),
            defaultFeeManager: await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager'),
            controllerDefaultFeeManagerForFactory: await must(ADDR.controller, ABI.controller, 'defaultFeeManager', [ADDR.factory]),
        },
        currentFactoryPools: overridesLive,
        allOverridesZero: overridesLive.every(o => o.feeManagerOverride === ZERO),
        allPoolsRouteThroughOfm: overridesLive.every(o => o.feeManager === ADDR.ofm),
    }

    // ---- both TieredDiscount instances ----
    const tdLegacy = snapshot.feeManagers.tieredDiscount.legacy
    const tdUnref = snapshot.feeManagers.tieredDiscount.unreferenced
    // Both live tables must be one of the pinned tables; anything else is drift to investigate first.
    const tableOf = (td: any) => whichTable(td.tiers.map((t: any) => t.thresholdWei), td.tiers.map((t: any) => t.discountBps))
    if (tableOf(tdLegacy) !== 'A') throw new Error('TieredDiscount #1 no longer holds table A: re-survey and investigate before using this pack')
    if (!tableOf(tdUnref)) throw new Error('TieredDiscount #2 holds neither table A nor B: re-survey and investigate before using this pack')
    if (tdUnref.token !== ADDR.VINU || tdLegacy.token !== ADDR.VINU) throw new Error('a TieredDiscount token is no longer VINU')
    const codeL = (await codeHash(ADDR.tieredLegacy)).code
    const codeU = (await codeHash(ADDR.tieredUnreferenced)).code
    const diff = byteDiff(codeL, codeU)
    const legacyPoolsOnTd1 = snapshot.pools.legacy.filter((p: any) => p.feeManager === ADDR.tieredLegacy).map((p: any) => p.address)
    const refsToTd2 = [...snapshot.pools.current, ...snapshot.pools.legacy].filter((p: any) => p.feeManager === ADDR.tieredUnreferenced || p.feeManagerOverride === ADDR.tieredUnreferenced)

    // ---- calldata ----
    const encOn = (pool: string) => ABI.ofm.encodeFunctionData('setFeeManagerOverride', [pool, PILOT_DISCOUNT])
    const encOff = (pool: string) => ABI.ofm.encodeFunctionData('setFeeManagerOverride', [pool, ZERO])
    const encUpdate = (tiers: any[]) => ABI.tiered.encodeFunctionData('updateInfo', [ADDR.VINU, tiers.map(t => t.threshold), tiers.map(t => t.discountBps)])

    // ---- simulations ----
    const sims: any[] = []
    for (const addr of PILOT_POOLS) {
        const p = pools.find((x: any) => x.address === addr)
        // input: the non-VINU side, ~100 VC worth
        const tokenIn = p.token0 === ADDR.VINU ? p.token1 : p.token0
        const decIn = tokenIn === p.token0 ? p.decimals0 : p.decimals1
        const pxVC = snapshot.prices.priceInVC[tokenIn]
        const amountIn = ethers.utils.parseUnits((100 / pxVC).toFixed(Math.min(decIn, 6)), decIn).toString()
        const scenarios: any = {}
        for (const [name, ov] of Object.entries({
            baseline: {},
            pilotOn_tiersB: overrides(addr, TIERS_B),
            pilotOn_tiersA: overrides(addr, TIERS_A),
        })) {
            scenarios[name] = {
                holder: await quote(HOLDER, p, tokenIn, amountIn, ov),
                nonHolder: await quote(NON_HOLDER, p, tokenIn, amountIn, ov),
                ofmFeeManagerOverride: await rawCall(NON_HOLDER, ADDR.ofm, ABI.ofm.encodeFunctionData('feeManagerOverride', [addr]), ov).then(r => (r.ok ? ethers.utils.getAddress(ethers.utils.hexDataSlice(r.result, 12)) : r)),
                tieredComputeFeeFromHolder: await rawCall(HOLDER, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [p.fee]), ov).then(r => (r.ok ? Number(BigInt(r.result)) : r)),
                ofmComputeFeeFromPool: await rawCall(addr, ADDR.ofm, ABI.ofm.encodeFunctionData('computeFee', [p.fee]), ov).then(r => (r.ok ? Number(BigInt(r.result)) : r)),
                ofmComputeFeeFromHolder: await rawCall(HOLDER, ADDR.ofm, ABI.ofm.encodeFunctionData('computeFee', [p.fee]), ov).then(r => (r.ok ? Number(BigInt(r.result)) : r)),
            }
        }
        sims.push({ pool: addr, pair: p.pair, fee: p.fee, tokenIn, amountIn, holder: HOLDER, holderVinu: snapshot.origins[HOLDER].vinu, nonHolder: NON_HOLDER, scenarios })
    }

    // Safe-originated toggle, simulated with the OFM owner overridden to the target Safe
    const safe = targetSafe().address
    const asSafe = { [ADDR.ofm]: { stateDiff: { ['0x' + '0'.repeat(64)]: word(safe) } } }
    const toggleSims = []
    for (const pool of PILOT_POOLS) for (const [dir, data] of [['on', encOn(pool)], ['off', encOff(pool)]]) {
        const estimateFromEoa = await provider.send('eth_estimateGas', [{ from: ADDR.deployer, to: ADDR.ofm, data }]).then((g: string) => parseInt(g, 16), (e: any) => String(e?.body || e))
        toggleSims.push({
            to: ADDR.ofm, pool, dir, data,
            fromEoaToday: await rawCall(ADDR.deployer, ADDR.ofm, data, {}),
            estimateFromEoaToday: estimateFromEoa,
            fromTargetSafeAfterMigration: await rawCall(safe, ADDR.ofm, data, asSafe),
            fromStranger: await rawCall(NON_HOLDER, ADDR.ofm, data, {}),
        })
    }
    if (toggleSims.some(t => !t.fromEoaToday.ok || !t.fromTargetSafeAfterMigration.ok || t.fromStranger.ok)) throw new Error('a toggle simulation failed: ' + JSON.stringify(toggleSims))

    // ---- impact estimate from the 90-day swap sample ----
    const impact: any[] = []
    const vcUsd = snapshot.prices.vcUsd
    for (const addr of [...PILOT_POOLS, ...pools.filter((p: any) => !PILOT_POOLS.includes(p.address)).map((p: any) => p.address)]) {
        const sw = snapshot.swapsByPoolOrigin.filter((s: any) => s.pool === addr) // one row per tx.origin
        if (sw.length === 0) continue
        const p = pools.find((x: any) => x.address === addr)
        const row: any = { pool: addr, pair: p.pair, fee: p.fee, pilot: PILOT_POOLS.includes(addr), swaps90d: sw.reduce((a: number, s: any) => a + s.swaps, 0), distinctOrigins: sw.length, volumeVC90d: 0, lpFeesVC90d: 0, tvlVC: p.tvlVC }
        for (const [k, tiers] of Object.entries({ A: TIERS_A, B: TIERS_B })) {
            let lost = 0
            let qualifying = 0
            let qualifyingSwaps = 0
            for (const s of sw) {
                const d = discountFor(BigInt(snapshot.origins[s.origin].vinu), tiers)
                lost += (s.nominalFeeVC * d) / 1e4
                if (d > 0) { qualifying++; qualifyingSwaps += s.swaps }
            }
            row[`tiers${k}`] = { qualifyingOrigins: qualifying, qualifyingSwaps, lpFeesForegoneVC90d: +lost.toFixed(4) }
        }
        row.volumeVC90d = +sw.reduce((a: number, s: any) => a + s.amountInVC, 0).toFixed(2)
        row.lpFeesVC90d = +sw.reduce((a: number, s: any) => a + s.nominalFeeVC, 0).toFixed(4)
        row.lpFeesUSD90d = +(row.lpFeesVC90d * vcUsd).toFixed(4)
        row.worstCaseForegoneVC90d = +(row.lpFeesVC90d * 0.75).toFixed(4)
        for (const k of ['A', 'B']) row[`tiers${k}`].pctOfLpFees = row.lpFeesVC90d ? +((100 * row[`tiers${k}`].lpFeesForegoneVC90d) / row.lpFeesVC90d).toFixed(2) : 0
        impact.push(row)
    }
    const originBalances = Object.entries(snapshot.origins).map(([a, o]: any) => ({ origin: a, vinu: ethers.utils.formatUnits(o.vinu, 18), tierA_bps: discountFor(BigInt(o.vinu), TIERS_A), tierB_bps: discountFor(BigInt(o.vinu), TIERS_B), isContract: o.codeSize > 0 }))
        .sort((a, b) => Number(b.vinu) - Number(a.vinu))
    const txToCounts: Record<string, number> = {}
    for (const s of snapshot.swapsByPoolOrigin.filter((s: any) => PILOT_POOLS.includes(s.pool))) for (const [to, c] of Object.entries(s.txTo)) txToCounts[to] = (txToCounts[to] || 0) + (c as number)

    writeJson('docs/owner-actions/discount-pilot.json', {
        generatedBy: 'scripts/owner-actions/pilot.ts',
        chainId: 207,
        liveState: live,
        tieredDiscount: {
            legacy: { ...tdLegacy, referencedBy: legacyPoolsOnTd1.map((a: string) => ({ pool: a, how: 'immutable pool.feeManager' })) },
            unreferenced: { ...tdUnref, referencedBy: refsToTd2 },
            runtimeByteDiff: { ranges: diff, note: 'Byte ranges where 0x5881...579E and 0xE86F...65E3 runtime code differ (offsets into runtime code).', codeSize: (codeL.length - 2) / 2 },
        },
        recommendation: {
            pilotInstance: PILOT_DISCOUNT,
            why: 'Unreferenced: no pool and no override points at it, so updateInfo on it changes nothing until setFeeManagerOverride routes a pilot pool to it. Tuning 0x5881...579E would immediately change fees on the six legacy pools that hardwire it.',
            pilotPools: PILOT_POOLS,
            tiers: { A_current: TIERS_A, B_scaledDown100x: TIERS_B },
        },
        calldata: {
            target: ADDR.ofm,
            on: PILOT_POOLS.map(p => ({ pool: p, fn: `setFeeManagerOverride(${p}, ${PILOT_DISCOUNT})`, data: encOn(p) })),
            off: PILOT_POOLS.map(p => ({ pool: p, fn: `setFeeManagerOverride(${p}, ${ZERO})`, data: encOff(p) })),
            updateInfo: {
                target: PILOT_DISCOUNT,
                B: { fn: 'updateInfo(VINU, thresholds/100, same discounts)', data: encUpdate(TIERS_B) },
                A_restore: { fn: 'updateInfo(VINU, current thresholds, same discounts) — byte-for-byte the live table', data: encUpdate(TIERS_A) },
            },
        },
        simulations: { method: 'eth_call with state overrides on OFM.feeManagerOverride[pool] (slot keccak(pool,3)) and TieredDiscount.thresholds (slot keccak(2)+i); nothing sent', quotes: sims, toggles: toggleSims, toggleGasNote: 'estimateFromEoaToday is state-dependent: ON writes a zero slot (about 46.5k); OFF while already off is a no-op write (about 28.5k). OFF while on clears a slot and costs no more than ON; audit.ts re-estimates it live once a pilot pool is on.' },
        impact: { window: snapshot.swapWindow, vcUsd, method: 'nominal LP fee = gross amountIn x fee / 1e6 per Swap event; foregone = nominal x discount(tx.origin VINU balance now) / 1e4', pools: impact, originBalances, pilotPoolTxTo: txToCounts },
    })
}

main().catch(e => { console.error(e); process.exit(1) })
