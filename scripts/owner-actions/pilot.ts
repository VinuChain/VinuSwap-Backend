// VINU fee-discount pilot: live checks, eth_call simulations (with state
// overrides, nothing is sent) and the exact calldata for turning the pilot on
// and off. Reads docs/owner-actions/state-snapshot.json (from survey.ts) for the
// 90-day swap sample and writes docs/owner-actions/discount-pilot.json.
//
//   npx ts-node --transpile-only scripts/owner-actions/pilot.ts
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, codeHash, getLogs, mapLimit, must, pinReadsAt, provider, refusedNotOwner, simulate, writeJson } from './lib'
import { poolCreatedByFactory, poolOfLog, tieredTable } from './plan-constants'
import { discountFor, mergeOverrides, ofmOverrideSlot, overrideTo, pickHolder, PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, Tier, whichTable, withTransferScan, word, ZERO } from './pilot-constants'
import { targetSafe } from './safe-constants'

const snapshot = require('../../docs/owner-actions/state-snapshot.json')

const NON_HOLDER = '0x1111111111111111111111111111111111111111'

const thresholdSlot = (i: number) => ethers.BigNumber.from(ethers.utils.keccak256(ethers.utils.hexZeroPad('0x2', 32))).add(i).toHexString()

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

// a revert is recorded; a transport failure throws (lib.simulate)
const rawCall = (from: string, to: string, data: string, ov: any) => simulate(from, to, data, ov).then(r => (r.ok ? { ok: true, result: r.result! } : { ok: false, error: r.error, reason: r.reason }))

const uintOf = (r: { ok: boolean; result?: string; error?: string }) => (r.ok ? Number(BigInt(r.result!)) : r)

/** A quote that must succeed: a pool that cannot quote cannot carry the pilot, so the run stops. */
async function quote(from: string, pool: any, tokenIn: string, amountIn: string, ov: any) {
    const tokenOut = tokenIn === pool.token0 ? pool.token1 : pool.token0
    const data = ABI.quoter.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn, fee: pool.fee, sqrtPriceLimitX96: 0 }])
    const r = await rawCall(from, ADDR.quoter, data, ov)
    if (!r.ok) throw new Error(`quote on pilot pool ${pool.address} (${pool.pair}) reverted: ${r.error}`)
    const d = ABI.quoter.decodeFunctionResult('quoteExactInputSingle', r.result!)
    return { amountOut: d.amountOut.toString(), gasEstimate: d.gasEstimate.toString() }
}

/** A table under which `holder` (balance `vinu`) reaches exactly tier k (0 = no tier): thresholds 1..k wei, the rest unreachable. */
function tableReaching(k: number, vinu: bigint): Tier[] {
    return TIERS_A.map((t, i) => ({ threshold: (i < k ? BigInt(i + 1) : vinu + 1n + BigInt(i)).toString(), discountBps: t.discountBps }))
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
    // every impact field is labelled 90d: a snapshot surveyed with another SWAP_WINDOW_DAYS would mislabel them
    // (checked first: it needs no RPC, so a wrong snapshot fails before any read)
    if (snapshot.swapWindow?.days !== 90) throw new Error(`state-snapshot.json covers a ${snapshot.swapWindow?.days}-day swap window; the impact fields are 90-day figures: re-run survey.ts without SWAP_WINDOW_DAYS`)
    await assertChain()
    // the holder fallback's Transfer log scan runs only if the holder choice needs it (withTransferScan: scan
    // unpinned, then this whole run again at a fresh pin; the RPC keeps state for only ~13 blocks)
    await withTransferScan(generate)
}

async function generate() {
    const head = parseInt(await provider.send('eth_blockNumber', []), 16)
    // every state read of this run (live state, tables, liquidity, balances, quotes, toggle calls) is at `head`;
    // only the toggles' eth_estimateGas (deliberately left at latest) and eth_gasPrice (takes no block) are unpinned
    pinReadsAt(head)

    // ---- live state (re-read, not taken from the snapshot), every read pinned to `head` (liveState.block) ----
    // The pool list itself is live too: every PoolCreated log of the current factory up to `head`, so a
    // pool created after the snapshot (createStandardPool is permissionless) is covered. The pair label
    // comes from the snapshot when the pool is in it, and is null (with notInSnapshot) when it is not.
    const known = new Map<string, any>(snapshot.pools.current.map((p: any) => [ethers.utils.getAddress(p.address), p]))
    const created = (await poolCreatedByFactory([ADDR.factory], head))[ADDR.factory].map(poolOfLog)
    const overridesLive = await mapLimit(created, 4, async pool => ({
        pool,
        pair: known.get(pool)?.pair ?? null,
        fee: Number(await must(pool, ABI.pool, 'fee', [], {}, head)),
        ...(known.has(pool) ? {} : { notInSnapshot: true }),
        feeManager: await must(pool, ABI.pool, 'feeManager', [], {}, head),
        feeManagerOverride: await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool], {}, head),
    }))
    const missing = [...known.keys()].filter(a => !created.includes(a))
    if (missing.length) throw new Error(`snapshot pools not found in the current factory's PoolCreated logs: ${missing.join(', ')}`)
    // token addresses, pair labels and TVL of the surveyed pools: the pilot pools' quotes and the 90-day impact sample
    const pools = snapshot.pools.current
    const live = {
        block: head,
        overridableFeeManager: {
            address: ADDR.ofm,
            owner: await must(ADDR.ofm, ABI.ofm, 'owner', [], {}, head),
            defaultFeeManager: await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager', [], {}, head),
            controllerDefaultFeeManagerForFactory: await must(ADDR.controller, ABI.controller, 'defaultFeeManager', [ADDR.factory], {}, head),
        },
        currentFactoryPoolCount: overridesLive.length,
        createdSinceSnapshot: overridesLive.filter((o: any) => o.notInSnapshot).map(o => o.pool),
        currentFactoryPools: overridesLive,
        allOverridesZero: overridesLive.every(o => o.feeManagerOverride === ZERO),
        allPoolsRouteThroughOfm: overridesLive.every(o => o.feeManager === ADDR.ofm),
    }

    // ---- both TieredDiscount instances ----
    // Read live (owner, token, table), not from the survey: a table change after the survey would
    // otherwise leave stale tier metadata next to live quotes. Every read is pinned to `head`, the block
    // recorded as readAtBlock (and as liveState.block). DENOMINATOR is a constant.
    const liveTd = async (snap: any) => {
        const t = await tieredTable(snap.address, head)
        return {
            ...snap,
            owner: await must(snap.address, ABI.tiered, 'owner', [], {}, head),
            token: await must(snap.address, ABI.tiered, 'token', [], {}, head),
            tiers: t.thresholds.map((th, i) => ({ index: i, thresholdWei: th, thresholdTokens: ethers.utils.formatUnits(th, 18), discountBps: t.discounts[i] })),
            readAtBlock: head,
        }
    }
    const tdLegacy = await liveTd(snapshot.feeManagers.tieredDiscount.legacy)
    const tdUnref = await liveTd(snapshot.feeManagers.tieredDiscount.unreferenced)
    // Both live tables must be one of the pinned tables; anything else is drift to investigate first.
    const tableOf = (td: any) => whichTable(td.tiers.map((t: any) => t.thresholdWei), td.tiers.map((t: any) => t.discountBps))
    if (tableOf(tdLegacy) !== 'A') throw new Error('TieredDiscount #1 no longer holds table A (read live): investigate before using this pack')
    if (!tableOf(tdUnref)) throw new Error('TieredDiscount #2 holds neither table A nor B (read live): investigate before using this pack')
    const td2TableNow = tableOf(tdUnref)
    // Table A as recorded (the baseline) against each live table, exact thresholds and discounts (whichTable, above:
    // #1 holds table A, #2 table A or B, or the run stopped). After a table-B canary restoring A moves #2's live table.
    const restoreLabel = 'byte-identical to the table TieredDiscount #1 holds live; ' + (td2TableNow === 'A'
        ? 'byte-identical to the table TieredDiscount #2 holds live, so restoring A on #2 changes nothing'
        : "not the table TieredDiscount #2 holds live (table B): restoring A changes #2's live table and returns it to the recorded baseline")
    if (tdUnref.token !== ADDR.VINU || tdLegacy.token !== ADDR.VINU) throw new Error('a TieredDiscount token is no longer VINU')
    const codeL = (await codeHash(ADDR.tieredLegacy)).code
    const codeU = (await codeHash(ADDR.tieredUnreferenced)).code
    const diff = byteDiff(codeL, codeU)
    const legacyPoolsOnTd1 = snapshot.pools.legacy.filter((p: any) => p.feeManager === ADDR.tieredLegacy).map((p: any) => p.address)
    // live, not from the survey: pilot pools that are on now reference TieredDiscount #2
    const refsToTd2 = [
        ...snapshot.pools.legacy.filter((p: any) => p.feeManager === ADDR.tieredUnreferenced).map((p: any) => ({ pool: p.address, how: 'immutable pool.feeManager' })),
        ...overridesLive.filter(o => o.feeManager === ADDR.tieredUnreferenced).map(o => ({ pool: o.pool, how: 'immutable pool.feeManager' })),
        ...overridesLive.filter(o => o.feeManagerOverride === ADDR.tieredUnreferenced).map(o => ({ pool: o.pool, how: 'OFM override (pilot on)' })),
        // the OFM default: every current-factory pool without an override inherits it
        ...(live.overridableFeeManager.defaultFeeManager === ADDR.tieredUnreferenced ? overridesLive.filter(o => o.feeManager === ADDR.ofm && o.feeManagerOverride === ZERO).map(o => ({ pool: o.pool, how: 'OFM default (no override)' })) : []),
    ]

    // ---- calldata ----
    const encOn = (pool: string) => ABI.ofm.encodeFunctionData('setFeeManagerOverride', [pool, PILOT_DISCOUNT])
    const encOff = (pool: string) => ABI.ofm.encodeFunctionData('setFeeManagerOverride', [pool, ZERO])
    const encUpdate = (tiers: any[]) => ABI.tiered.encodeFunctionData('updateInfo', [ADDR.VINU, tiers.map(t => t.threshold), tiers.map(t => t.discountBps)])

    // ---- the evidence holder: must reach a tier of table B (pilot-constants pickHolder) ----
    const holder = await pickHolder(Object.keys(snapshot.origins), TIERS_B, true)
    const HOLDER = holder.address
    if (holder.betterLive) throw new Error(`PILOT_HOLDER ${HOLDER} (${ethers.utils.formatUnits(holder.vinu, 18)} VINU) reaches no tier of table B, but the live address ${holder.betterLive} does: unset PILOT_HOLDER or set it to a qualifying address`)
    if (holder.source === 'fork-funded') console.log(`WARNING no live holder qualifies under table B (${holder.note}): the evidence uses the fork-funded fallback ${HOLDER}, given ${ethers.utils.formatUnits(holder.vinu, 18)} VINU by state override. Diagnostic only; whether to activate is BE#19's decision.`)
    // every eth_call from the holder carries its funding (fallback only)
    const fromHolder = (ov: any) => (holder.funding ? mergeOverrides(ov, holder.funding) : ov)
    // eth_gasPrice takes no block, so it is a live observation, not pinned to `head` (the toggles' eth_estimateGas is deliberately left at latest)
    const gasPrice = BigInt(await provider.send('eth_gasPrice', []))

    // ---- simulations ----
    const sims: any[] = []
    const gasOverheadByTier: any[] = []
    for (const addr of PILOT_POOLS) {
        const p = pools.find((x: any) => x.address === addr)
        if (!p) throw new Error(`pilot pool ${addr} is not a current-factory pool in the snapshot`)
        const liquidity = (await must(addr, ABI.pool, 'liquidity')).toString()
        if (liquidity === '0') throw new Error(`pilot pool ${addr} (${p.pair}) has no liquidity at block ${head}: pick another pool`)
        // input: the non-VINU side, ~100 VC worth
        const tokenIn = p.token0 === ADDR.VINU ? p.token1 : p.token0
        const decIn = tokenIn === p.token0 ? p.decimals0 : p.decimals1
        const pxVC = snapshot.prices.priceInVC[tokenIn]
        const amountIn = ethers.utils.parseUnits((100 / pxVC).toFixed(Math.min(decIn, 6)), decIn).toString()
        const scenarios: any = {}
        for (const [name, ov] of Object.entries({
            baseline: overrideTo(addr, ZERO), // pilot OFF for this pool, whatever its live state
            pilotOn_tiersB: overrides(addr, TIERS_B),
            pilotOn_tiersA: overrides(addr, TIERS_A),
        })) {
            scenarios[name] = {
                holder: await quote(HOLDER, p, tokenIn, amountIn, fromHolder(ov)),
                nonHolder: await quote(NON_HOLDER, p, tokenIn, amountIn, ov),
                ofmFeeManagerOverride: await rawCall(NON_HOLDER, ADDR.ofm, ABI.ofm.encodeFunctionData('feeManagerOverride', [addr]), ov).then(r => (r.ok ? ethers.utils.getAddress(ethers.utils.hexDataSlice(r.result, 12)) : r)),
                tieredComputeFeeFromHolder: uintOf(await rawCall(HOLDER, PILOT_DISCOUNT, ABI.tiered.encodeFunctionData('computeFee', [p.fee]), fromHolder(ov))),
                ofmComputeFeeFromPool: uintOf(await rawCall(addr, ADDR.ofm, ABI.ofm.encodeFunctionData('computeFee', [p.fee]), ov)),
            }
        }
        sims.push({ pool: addr, pair: p.pair, fee: p.fee, liquidity, tokenIn, amountIn, holder: HOLDER, holderVinu: holder.vinu.toString(), nonHolder: NON_HOLDER, scenarios })
        // gas the discount path adds to a swap, per tier the holder reaches (0 = pilot on, no tier reached)
        const baseGas = Number(scenarios.baseline.holder.gasEstimate) // the same pilot-OFF baseline
        for (let k = 0; k <= TIERS_A.length; k++) {
            const g = Number((await quote(HOLDER, p, tokenIn, amountIn, fromHolder(overrides(addr, tableReaching(k, holder.vinu))))).gasEstimate)
            const d = k ? TIERS_A[k - 1].discountBps : 0
            const extraVC = Number(BigInt(g - baseGas) * gasPrice) / 1e18
            // swap size (in VC of input) at which the fee saved equals the extra gas: size x fee/1e6 x d/1e4 = extraVC
            const breakEvenVC = d ? +(extraVC / ((p.fee / 1e6) * (d / 1e4))).toFixed(2) : null
            gasOverheadByTier.push({ pool: addr, pair: p.pair, fee: p.fee, tier: k, discountBps: d, baselineGas: baseGas, gas: g, extraGas: g - baseGas, extraPct: +((100 * (g - baseGas)) / baseGas).toFixed(1), extraCostVC: +extraVC.toFixed(6), breakEvenSwapVC: breakEvenVC })
        }
    }

    // Toggles, simulated from the OFM's live owner (the EOA before migration step 2, the Safe after);
    // the other one and a stranger must be refused. Before step 2 the Safe is also simulated with
    // the owner slot overridden, to show it will pass onlyOwner once it owns the OFM.
    const safe = targetSafe().address
    const ofmOwner = live.overridableFeeManager.owner
    if (ofmOwner !== ADDR.deployer && ofmOwner !== safe) throw new Error(`OFM owner ${ofmOwner} is neither the EOA nor the target Safe`)
    const former = ofmOwner === safe ? ADDR.deployer : null
    const asSafe = { [ADDR.ofm]: { stateDiff: { ['0x' + '0'.repeat(64)]: word(safe) } } }
    const toggleSims = []
    for (const pool of PILOT_POOLS) for (const [dir, data] of [['on', encOn(pool)], ['off', encOff(pool)]]) {
        const fromCurrentOwner = await rawCall(ofmOwner, ADDR.ofm, data, {})
        const estimateFromCurrentOwner = fromCurrentOwner.ok ? parseInt(await provider.send('eth_estimateGas', [{ from: ofmOwner, to: ADDR.ofm, data }]), 16) : null
        toggleSims.push({
            to: ADDR.ofm, pool, dir, data, currentOwner: ofmOwner,
            fromCurrentOwner, estimateFromCurrentOwner,
            fromTargetSafeAfterMigration: ofmOwner === safe ? null : await rawCall(safe, ADDR.ofm, data, asSafe),
            fromFormerOwner: former ? await rawCall(former, ADDR.ofm, data, {}) : null,
            fromStranger: await rawCall(NON_HOLDER, ADDR.ofm, data, {}),
        })
    }
    const toggleBad = toggleSims.filter(t => !t.fromCurrentOwner.ok || (t.fromTargetSafeAfterMigration && !t.fromTargetSafeAfterMigration.ok) || (t.fromFormerOwner && !refusedNotOwner(t.fromFormerOwner, former!)) || !refusedNotOwner(t.fromStranger, NON_HOLDER))
    if (toggleBad.length) throw new Error('a toggle simulation failed: ' + JSON.stringify(toggleBad))

    // ---- impact estimate from the 90-day swap sample ----
    const impact: any[] = []
    // The LP figures need each pool's protocol fee over the whole sample. survey.ts read feeProtocol at 'latest', after
    // the window's last block, so the scan runs from the window's start through this run's pinned block (which covers
    // that read): any SetFeeProtocol from a sampled pool in that range withholds the pool's figures.
    const sampledPools = [...new Set<string>(snapshot.swapsByPoolOrigin.map((s: any) => s.pool))]
    const feeProtocolLogs = sampledPools.length ? await getLogs({ address: sampledPools, topics: [ethers.utils.id('SetFeeProtocol(uint8,uint8,uint8,uint8)')] }, snapshot.swapWindow.fromBlock, head) : []
    const feeProtocolChanges: Record<string, number[]> = {}
    for (const l of feeProtocolLogs) (feeProtocolChanges[ethers.utils.getAddress(l.address)] ??= []).push(parseInt(String(l.blockNumber), 16))
    // null when the survey could not price VC in USD: USD figures are then null, never 0
    const vcUsd: number | null = typeof snapshot.prices.vcUsd === 'number' && Number.isFinite(snapshot.prices.vcUsd) ? snapshot.prices.vcUsd : null
    const priced = snapshot.prices.priceInVC
    for (const addr of [...PILOT_POOLS, ...pools.filter((p: any) => !PILOT_POOLS.includes(p.address)).map((p: any) => p.address)]) {
        const sw = snapshot.swapsByPoolOrigin.filter((s: any) => s.pool === addr) // one row per tx.origin
        if (sw.length === 0) continue
        const p = pools.find((x: any) => x.address === addr)
        const row: any = { pool: addr, pair: p.pair, fee: p.fee, pilot: PILOT_POOLS.includes(addr), swaps90d: sw.reduce((a: number, s: any) => a + s.swaps, 0), distinctOrigins: sw.length, volumeVC90d: 0, lpFeesVC90d: 0, tvlVC: p.tvlVC }
        // every derived figure comes from the unrounded sums; each output is rounded once, when it is written
        const r4 = (v: number) => +v.toFixed(4)
        const lpRaw = sw.reduce((a: number, s: any) => a + s.nominalFeeVC, 0)
        const lostRaw: Record<string, number> = {}
        for (const [k, tiers] of Object.entries({ A: TIERS_A, B: TIERS_B })) {
            let lost = 0
            let qualifying = 0
            let qualifyingSwaps = 0
            for (const s of sw) {
                const d = discountFor(BigInt(snapshot.origins[s.origin].vinu), tiers)
                lost += (s.nominalFeeVC * d) / 1e4
                if (d > 0) { qualifying++; qualifyingSwaps += s.swaps }
            }
            lostRaw[k] = lost
            row[`tiers${k}`] = { qualifyingOrigins: qualifying, qualifyingSwaps, lpFeesForegoneVC90d: r4(lost) }
        }
        row.volumeVC90d = +sw.reduce((a: number, s: any) => a + s.amountInVC, 0).toFixed(2)
        row.lpFeesVC90d = r4(lpRaw)
        row.lpFeesUSD90d = vcUsd === null ? null : r4(lpRaw * vcUsd)
        // VC totals cover only valued swaps: survey.ts counts the rest (input token unpriced or without
        // decimals) per row; a snapshot from before that field cannot tell, so a pool with an unpriced
        // token is flagged as possibly incomplete
        // (an unvalued swap counted 0 VC there, so only swaps in its <1 VC size bucket can be unvalued)
        const unvalued = sw.reduce((a: number, s: any) => a + (s.unvaluedSwaps ?? 0), 0)
        const unpriced = [p.token0, p.token1].filter((t: string) => priced[t] === undefined)
        const maybe = unpriced.length ? sw.filter((s: any) => s.unvaluedSwaps === undefined).reduce((a: number, s: any) => a + (s.sizeBucketsVC?.['<1'] ?? s.swaps), 0) : 0
        row.valuation = unvalued ? { complete: false, unvaluedSwaps: unvalued } : maybe ? { complete: false, unvaluedSwaps: null, possiblyUnvaluedSwaps: maybe, note: `token ${unpriced.join(', ')} has no VC price; up to ${maybe} swap(s) under 1 VC may have paid it in and counted as 0 VC (snapshot taken before survey.ts recorded unvalued swaps)` } : { complete: true, unvaluedSwaps: 0 }
        row.worstCaseForegoneVC90d = r4(lpRaw * 0.75)
        for (const k of ['A', 'B']) row[`tiers${k}`].pctOfLpFees = lpRaw ? +((100 * lostRaw[k]) / lpRaw).toFixed(2) : 0
        // The swap fee is all LP revenue only while the pool's protocol fee is off: with feeProtocol set, the pool
        // pays a direction-specific share (fee / feeProtocol0 or 1) to the protocol first, and the sample keeps no
        // direction per row. Withhold the LP-specific figures then rather than overstate them.
        const changedAt = feeProtocolChanges[addr]
        if (p.feeProtocol || changedAt) {
            row.lpEstimateWithheld = p.feeProtocol
                ? `feeProtocol ${p.feeProtocol} at the survey block: part of each swap fee goes to the protocol (direction-specific), so the LP figures are not computed`
                : `feeProtocol changed between the sample's start and block ${head} (SetFeeProtocol at block ${changedAt.join(', ')}): part of the sampled swap fees may have gone to the protocol, or the recorded feeProtocol may not be the sample's, so the LP figures are not computed`
            for (const f of ['lpFeesVC90d', 'lpFeesUSD90d', 'worstCaseForegoneVC90d']) row[f] = null
            for (const k of ['A', 'B']) row[`tiers${k}`] = { qualifyingOrigins: row[`tiers${k}`].qualifyingOrigins, qualifyingSwaps: row[`tiers${k}`].qualifyingSwaps, lpFeesForegoneVC90d: null, pctOfLpFees: null }
        }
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
            unreferenced: { ...tdUnref, referencedBy: refsToTd2, referencedByScope: `every current-factory pool (live at liveState.block: feeManager, OFM override, OFM default) and the feeManagers of the survey's ${snapshot.pools.legacy.length} legacy pools; check.ts pools covers every pool of the nine factories` },
            runtimeByteDiff: { ranges: diff, note: 'Byte ranges where 0x5881...579E and 0xE86F...65E3 runtime code differ (offsets into runtime code).', codeSize: (codeL.length - 2) / 2 },
        },
        recommendation: {
            pilotInstance: PILOT_DISCOUNT,
            why: (refsToTd2.length
                ? `Referenced now by ${refsToTd2.map(r => `${r.pool} (${r.how})`).join(', ')}: updateInfo on it changes those pools' fees at once.`
                : `Unreferenced in this report's scope (every current-factory pool live: feeManager, OFM override and the OFM default; and the survey's ${snapshot.pools.legacy.length} legacy pools' feeManagers), so updateInfo on it changes nothing there until setFeeManagerOverride routes a pilot pool to it. The complete clearance, every pool of the nine factories with legacy OFM overrides included, is check.ts pools with PILOT_TD2_UNREFERENCED=yes, the gate before every table-B file.`) +
                ' Tuning 0x5881...579E would immediately change fees on the six legacy pools that hardwire it.',
            tieredDiscount2TableNow: td2TableNow ?? 'neither pinned table',
            pilotPools: PILOT_POOLS,
            tiers: { A_original: TIERS_A, B_scaledDown100x: TIERS_B },
        },
        calldata: {
            target: ADDR.ofm,
            on: PILOT_POOLS.map(p => ({ pool: p, fn: `setFeeManagerOverride(${p}, ${PILOT_DISCOUNT})`, data: encOn(p) })),
            off: PILOT_POOLS.map(p => ({ pool: p, fn: `setFeeManagerOverride(${p}, ${ZERO})`, data: encOff(p) })),
            updateInfo: {
                target: PILOT_DISCOUNT,
                B: { fn: 'updateInfo(VINU, thresholds/100, same discounts)', data: encUpdate(TIERS_B) },
                A_restore: { fn: `updateInfo(VINU, table A thresholds, same discounts): the recorded baseline table A; ${restoreLabel}`, data: encUpdate(TIERS_A) },
            },
        },
        simulations: { method: 'eth_call with state overrides on OFM.feeManagerOverride[pool] (slot keccak(pool,3)) and TieredDiscount.thresholds (slot keccak(2)+i); nothing sent', holder: { address: HOLDER, vinu: holder.vinu.toString(), source: holder.source, requested: holder.requested ?? (holder.source === 'PILOT_HOLDER' ? HOLDER : null), sourceMeans: { PILOT_HOLDER: 'pinned by PILOT_HOLDER', trader: 'largest live VINU balance among the survey origins', scan: 'no survey trader reaches a tier of table B: largest live VINU balance among every EOA in the VINU Transfer history', 'fork-funded': 'no live address reaches a tier of table B: a synthetic address funded by state override (diagnostic only)', fixed: 'no survey trader and no discount to show: the fixed comparison address (never chosen here: this report always needs a table-B discount)' }[holder.source], noLiveHolderQualifies: holder.source === 'fork-funded', funding: holder.funding }, quotes: sims, gasOverheadByTier: { method: 'quoter gasEstimate with the pool overridden to TieredDiscount #2 and a threshold table the holder reaches up to tier k, minus the same quote with no override; tiers walk in order, so each extra tier read costs more gas', gasPriceWei: gasPrice.toString(), rows: gasOverheadByTier }, toggles: toggleSims, toggleGasNote: 'estimateFromCurrentOwner is state-dependent: ON writes a zero slot (about 46.5k); OFF while already off is a no-op write (about 28.5k). OFF while on clears a slot and costs no more than ON; audit.ts re-estimates it live once a pilot pool is on.' },
        impact: { window: snapshot.swapWindow, vcUsd, basis: 'undiscounted counterfactual: every sampled swap is valued at its pool fee tier (nominal), as if no discount applied; not realized LP revenue (a swap a running pilot already discounted is counted at the nominal fee too), and every derived figure is computed from unrounded sums and rounded once', method: 'nominal LP fee = gross amountIn x fee / 1e6 per Swap event; foregone = nominal x discount(tx.origin VINU balance now) / 1e4; LP figures only for a pool whose recorded feeProtocol is 0 and that emitted no SetFeeProtocol from the window start through liveState.block (lpEstimateWithheld otherwise)', feeProtocolInWindow: { fromBlock: snapshot.swapWindow.fromBlock, toBlock: head, note: 'through liveState.block, which covers the survey\'s feeProtocol read (at latest, after the window)', pools: sampledPools.length, setFeeProtocolLogs: feeProtocolChanges }, pools: impact, originBalances, pilotPoolTxTo: txToCounts },
    })
}

main().catch(e => { console.error(e); process.exit(1) })
