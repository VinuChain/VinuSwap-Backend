// The migration plan's fixed parts, shared by migration.ts (which generates from them),
// check.ts and audit.ts (which verify generated files against them, never against
// what migration.ts happened to write).
import { ethers } from 'ethers'
import { ABI, ADDR, call, codeHash, getLogs, mapLimit, must, pad32, provider } from './lib'
import { APPROVED_PILOT_POOLS, holderPin, PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, Tier, ZERO } from './pilot-constants'
import { APPROVED_SAFE, executedSafeTxHashes, safeTxHashLocal, targetSafe } from './safe-constants'

/**
 * The selection environment of this run (normalized: checksummed, comma-separated, no spaces, the
 * effective holder whichever variable set it). migration.ts records it in safe-tx-batch.json so
 * packet.ts prints commands that reproduce it; audit.ts requires the recorded one to equal it.
 * The holder belongs to a start only (its full-mode checks show a discount): ownership and stop
 * packets read no holder, so a PILOT_HOLDER or HOLDER left in the shell is neither read nor recorded.
 */
export function runEnv(intent: string): Record<string, string> {
    const SAFE = targetSafe()
    const env: Record<string, string> = {}
    if (process.env.TARGET_SAFE && SAFE.address !== APPROVED_SAFE.address) {
        env.TARGET_SAFE = SAFE.address
        env.EXPECT_OWNERS = SAFE.owners.join(',')
        env.EXPECT_THRESHOLD = String(SAFE.threshold)
    }
    if (process.env.PILOT_POOLS) env.PILOT_POOLS = PILOT_POOLS.join(',')
    const holderEnv = intent === 'start' ? holderPin() : ''
    if (holderEnv) env.PILOT_HOLDER = ethers.utils.getAddress(holderEnv)
    return env
}

/**
 * The evidence holder migration.ts records in safe-tx-batch.json (state.evidenceHolder) from the holder pilot.ts
 * wrote to discount-pilot.json (`h`, simulations.holder). packet.ts pins it in every full-mode check it prints, unless
 * it is fork-funded (never pinned) or the run has its own PILOT_HOLDER (printed as is).
 * `pin` is this run's PILOT_HOLDER (runEnv), which must be the pin pilot.ts ran with, or its holder.
 * audit.ts re-derives the same record on its own (it must not import this).
 */
export function evidenceHolderRecord(h: any, pin: string | undefined): { address: string; source: string; requested: string | null } {
    if (!h?.address || !h?.source) throw new Error('discount-pilot.json has no evidence holder: run pilot.ts first')
    // the pin pilot.ts was run with (recorded separately: a pin that reaches no tier, with no live
    // holder that does, is replaced by the fork-funded fallback)
    const requested: string | null = h.requested !== undefined ? h.requested : h.source === 'PILOT_HOLDER' ? h.address : null
    if (pin && pin !== requested && pin !== h.address) throw new Error(`PILOT_HOLDER is ${pin}, but discount-pilot.json was generated for ${h.address}${requested ? ` (PILOT_HOLDER ${requested})` : ' (no PILOT_HOLDER)'}: re-run pilot.ts with the same PILOT_HOLDER`)
    return { address: h.address, source: h.source, requested }
}

// loaded on first use, so importing this module (a stop audit, packet.ts) never needs the survey snapshot
const snapshotOf = () => require('../../docs/owner-actions/state-snapshot.json')
// every pool of the nine pinned factories at a fixed block (poolGate requires each in the live scan)
export const KNOWN_POOLS: { block: number; factories: Record<string, string[]> } = require('./known-pools.json')

export type Status = 'live' | 'pilot' | 'abandoned' | 'other-product'

// Every contract the deployer EOA owned at survey time, by role. A contract the EOA owns
// that is not listed here aborts migration.ts: classify it first.
export const ROLE: Record<string, { name: string; status: Status }> = {
    [ADDR.tieredUnreferenced]: { name: 'TieredDiscount #2 (pilot instance)', status: 'pilot' },
    [ADDR.ofm]: { name: 'OverridableFeeManager (routes all current-factory pools)', status: 'live' },
    [ADDR.tieredLegacy]: { name: 'TieredDiscount #1 (immutable feeManager of the 6 legacy pools)', status: 'live' },
    [ADDR.controller]: { name: 'Controller (owns current factory 0xd74d...3EEe)', status: 'live' },
    [ADDR.legacyController]: { name: 'Legacy Controller (owns legacy factories 0x822F...5939 and 0x9070...54C5)', status: 'live' },
    '0x80eC2B3D1540e821eA39Bfad64E5F085280D73D3': { name: 'Controller, abandoned generation (nonce 0)', status: 'abandoned' },
    '0x437623BB855375031eeC8e604613f0C7ee5A3682': { name: 'Controller, abandoned generation (nonce 4)', status: 'abandoned' },
    '0x0FF7fe919b73001c58Df1366b26678B9FA406E61': { name: 'TieredDiscount, abandoned generation (nonce 11)', status: 'abandoned' },
    '0x2534D552942fda31B45845c7Eab7C587999D17b9': { name: 'Controller, abandoned generation (nonce 32)', status: 'abandoned' },
    '0x5Ad5Ee945f9369Dee868E713C209884f662c8773': { name: 'TieredDiscount, abandoned generation (nonce 39)', status: 'abandoned' },
    '0x71c3698d3F454f24EA85eb6657988C09Abd91A85': { name: 'Controller, abandoned generation (nonce 65)', status: 'abandoned' },
    '0x43ee0DA720f86E3C65556b97672Fb7269631e8B9': { name: 'TieredDiscount, abandoned generation (nonce 72)', status: 'abandoned' },
    '0x92f0b30d68f6D59d72e0Ab9542d252D5B08911E9': { name: 'Controller, abandoned Dec-2024 rehearsal (nonce 231)', status: 'abandoned' },
    '0x04F806E320705aAD4F9B3aFb126571C768Ff3edb': { name: 'TieredDiscount, abandoned Dec-2024 rehearsal (nonce 238)', status: 'abandoned' },
    '0xb35A86BdC32683C07Dd65449D2BdD45736FB5345': { name: 'Controller, abandoned Dec-2024 rehearsal (nonce 240)', status: 'abandoned' },
    '0xfd1854E205a5C39720320a2C92f75aa0b92A319A': { name: 'TieredDiscount, abandoned Dec-2024 rehearsal (nonce 247)', status: 'abandoned' },
    '0x122B5f5347aC4456A9E7BdC6610B4d2214f81199': { name: 'OverridableFeeManager, abandoned Dec-2024 rehearsal (nonce 249)', status: 'abandoned' },
    '0xcA396A95E0EB8B6804e25F9db131780a60564047': { name: 'VinuNFT Marketplace (VinuNFT-Backend deployments/vinuchain-207.json)', status: 'other-product' },
    // bytecode carries VinuEarn/contracts/VinuEarnFactory.sol's deployTokenPool (0x5f957307) and deployLpPool (0x7f4e2088)
    '0xd6b0fAc41dA0298e1804ea4AF56AE986a37b4cb9': { name: 'VinuEarnFactory (VinuEarn staking; nonce 142)', status: 'other-product' },
}
export const MIGRATED = (s: Status) => s === 'live' || s === 'pilot' || s === 'abandoned'

// Execution order of the live contracts (canary target first); the abandoned ones follow in ROLE order.
const LIVE_ORDER = [ADDR.tieredUnreferenced, ADDR.ofm, ADDR.tieredLegacy, ADDR.controller, ADDR.legacyController]
/** The 17 EOA transferOwnership targets, in the order they must be sent. */
export const MIGRATION_ORDER: string[] = [
    ...LIVE_ORDER,
    ...Object.entries(ROLE).filter(([, r]) => r.status === 'abandoned').map(([a]) => a),
]

// The canary: TieredDiscount #2 updateInfo, either table B or the table-A no-op.
export const encUpdate = (t: Tier[]) => ABI.tiered.encodeFunctionData('updateInfo', [ADDR.VINU, t.map(x => x.threshold), t.map(x => x.discountBps)])
export const CANARY = { to: PILOT_DISCOUNT, B: encUpdate(TIERS_B), A: encUpdate(TIERS_A) }

// Files migration.ts owns in docs/owner-actions/vinusafe/ (it replaces only these): the two canary
// names, the table-B update after a table-A canary (01b), and ON (02..09) / OFF (90..99) files for
// an approved pilot pool or the withdrawn VINU/VIR pool of the first packet. Any other name
// (notes, backups, exports) is never touched.
const POOL_TAGS = [...APPROVED_PILOT_POOLS, '0xd93fdA8e8a5027C0Be24d0ad62ee4683ce027a2A'].map(p => p.slice(2, 8).toLowerCase())
const GENERATED_RE = new RegExp(`^(01-canary-td2-updateInfo-tiersB|01alt-canary-td2-updateInfo-tiersA-noop|01b-td2-updateInfo-tiersB|0[2-9]-pilot-on-(${POOL_TAGS.join('|')})|9[0-9]-pilot-off-(${POOL_TAGS.join('|')}))\\.json$`)
export const isGeneratedSafeFile = (name: string) => GENERATED_RE.test(name)

/**
 * What a generated Safe file must do, derived from its name and the selected pilot pools alone
 * (never from the file): target, exact calldata, UI name, the tier table it leaves and the pool it
 * switches. `pilotPools` is the batch's selection; ON/OFF index i is pilotPools[i] (02+i / 90+i),
 * and the name's tag must be that pool's. Returns null for a name that is not a generated file.
 */
export function expectedSafeAction(file: string, pilotPools: string[]): { to: string; data: string; name: string; kind: 'canary' | 'table' | 'on' | 'off'; table?: 'A' | 'B'; pool?: string } | null {
    const base = file.replace(/^vinusafe\//, '').replace(/\.json$/, '')
    if (base === '01-canary-td2-updateInfo-tiersB') return { to: CANARY.to, data: CANARY.B, name: '01_canary_TD2_updateInfo_tiersB', kind: 'canary', table: 'B' }
    if (base === '01alt-canary-td2-updateInfo-tiersA-noop') return { to: CANARY.to, data: CANARY.A, name: '01alt_canary_TD2_updateInfo_tiersA_noop', kind: 'canary', table: 'A' }
    if (base === '01b-td2-updateInfo-tiersB') return { to: CANARY.to, data: CANARY.B, name: '01b_TD2_updateInfo_tiersB', kind: 'table', table: 'B' }
    const m = base.match(/^(0[2-9]|9[0-9])-pilot-(on|off)-([0-9a-f]{6})$/)
    if (!m) return null
    const on = m[2] === 'on'
    const i = Number(m[1]) - (on ? 2 : 90)
    const pool = pilotPools[i]
    if (!pool || pool.slice(2, 8).toLowerCase() !== m[3] || (on ? !m[1].startsWith('0') : !m[1].startsWith('9'))) return null
    const fm = on ? PILOT_DISCOUNT : ZERO
    return { to: ADDR.ofm, data: ABI.ofm.encodeFunctionData('setFeeManagerOverride', [pool, fm]), name: `${m[1]}_pilot_${on ? 'ON' : 'OFF'}_${pool.slice(0, 8)}`, kind: on ? 'on' : 'off', pool }
}

// The nine factories the deployer created, each owned by its Controller (never by the EOA, and
// never moved by this plan). Pinned: checks compare the regenerated inventory and the live
// owners against this list, never against each other.
export const FACTORY_CONTROLLERS: [string, string][] = [
    [ADDR.factory, ADDR.controller], // current factory
    [ADDR.legacyFactory1, ADDR.legacyController],
    [ADDR.legacyFactory2, ADDR.legacyController],
    ['0x28f9ea921d0Ee26F2215D1350712A7072dAaA997', '0x80eC2B3D1540e821eA39Bfad64E5F085280D73D3'],
    ['0xAe48D8fA70AFa9E00CCc89BE31546B8c5F0C3C42', '0x437623BB855375031eeC8e604613f0C7ee5A3682'],
    ['0x92520202681617C4cD4876BBba43Ca7d343bb5Ae', '0x2534D552942fda31B45845c7Eab7C587999D17b9'],
    ['0xdF4CB15C88a3Ba786BAf2989E78c288075e410e5', '0x71c3698d3F454f24EA85eb6657988C09Abd91A85'],
    ['0x2bFeAD669038dBb79008fCFF6f73ac9A3550D386', '0x92f0b30d68f6D59d72e0Ab9542d252D5B08911E9'],
    ['0xbACabff6cf93366B161596d1B418b559a52c975e', '0xb35A86BdC32683C07Dd65449D2BdD45736FB5345'],
]
/** Differences between a list of factory → Controller pairs and the pinned nine (empty = identical as a set, no duplicates). */
export function factoryPairProblems(pairs: [string, string][]): string[] {
    const key = ([f, c]: [string, string]) => `${f.toLowerCase()}>${c.toLowerCase()}`
    const want = new Set(FACTORY_CONTROLLERS.map(key))
    const got = pairs.map(key)
    const out: string[] = []
    if (new Set(got).size !== got.length) out.push('duplicate pairs')
    for (const k of want) if (!got.includes(k)) out.push(`missing ${k}`)
    for (const k of got) if (!want.has(k)) out.push(`unexpected ${k}`)
    return out
}

export type TableUpdate = { table: 'A' | 'B'; nonce: number; safeTxHash: string; txHash: string; block: number }
/**
 * Every pinned-table updateInfo on TieredDiscount #2 (table B, or table A: the no-op canary or a
 * later restore) that `safe` executed at a nonce below `liveNonce`, in nonce order. The first one is
 * the canary; the last one is the table TieredDiscount #2 should hold now, if it holds a pinned table.
 * Shared by migration.ts and check.ts so the two can never disagree.
 */
export async function tableUpdates(safe: string, liveNonce: number, executed: { safeTxHash: string; txHash: string; block: number }[]): Promise<TableUpdate[]> {
    const out: TableUpdate[] = []
    for (let k = 0; k < liveNonce; k++) for (const table of ['B', 'A'] as const) {
        const h = safeTxHashLocal(safe, CANARY.to, CANARY[table], k).toLowerCase()
        const hit = executed.find(e => e.safeTxHash === h)
        if (hit) out.push({ table, nonce: k, safeTxHash: h, txHash: hit.txHash, block: hit.block })
    }
    return out
}
export { executedSafeTxHashes }

/** A TieredDiscount's live table (thresholds/discounts read until the array ends). */
export async function tieredTable(td: string, block: string | number = 'latest') {
    const thresholds: string[] = []
    const discounts: number[] = []
    for (let i = 0; i < 64; i++) {
        const t = await call(td, ABI.tiered, 'thresholds', [i], {}, block) // reverts past the end of the array
        if (t === null) break
        thresholds.push(t.toString())
        discounts.push(Number(await must(td, ABI.tiered, 'discounts', [i], {}, block)))
    }
    return { thresholds, discounts }
}

/**
 * Contracts the deployer EOA owns today that ROLE does not classify, found live rather than from the
 * snapshot alone: the snapshot's created/owned contracts, every CREATE address of a deployer nonce the
 * snapshot did not see (snapshot.ownership.deployerNonce up to the live nonce) that has code, and every
 * contract whose OwnershipTransferred / OwnerChanged log after the snapshot block names the EOA as the
 * new owner. Shared by migration.ts (aborts) and check.ts ownership (FAIL).
 */
export async function eoaOwnedOutsidePlan(head: number): Promise<{ address: string; how: string }[]> {
    const snapshot = snapshotOf()
    const how = new Map<string, string>()
    const add = (a: string, why: string) => { const k = ethers.utils.getAddress(a); if (!how.has(k)) how.set(k, why) }
    for (const c of snapshot.ownership.contractsCreatedByDeployer) add(c.address, `created by the deployer at nonce ${c.nonce} (snapshot)`)
    for (const c of snapshot.ownership.currentOwnerOfThoseContracts) add(c.contract, 'named by an ownership event (snapshot)')
    const liveNonce = parseInt(await provider.send('eth_getTransactionCount', [ADDR.deployer, 'latest']), 16)
    const fresh = [...Array(Math.max(0, liveNonce - snapshot.ownership.deployerNonce)).keys()].map(i => snapshot.ownership.deployerNonce + i)
    await mapLimit(fresh, 8, async n => {
        const a = ethers.utils.getContractAddress({ from: ADDR.deployer, nonce: n })
        if ((await codeHash(a)).size > 0) add(a, `created by the deployer at nonce ${n}, after the snapshot`)
    })
    const eoa = pad32(ADDR.deployer)
    const from = snapshot.head.block + 1
    if (from <= head) for (const t of [ABI.ownershipTransferred, ABI.ownerChanged]) {
        for (const l of await getLogs({ topics: [t, null, eoa] }, from, head)) add(l.address, `ownership moved to the deployer at block ${parseInt(String(l.blockNumber), 16)}, after the snapshot`)
    }
    const out: { address: string; how: string }[] = []
    for (const [address, why] of how) {
        if (ROLE[address]) continue
        if ((await call(address, ABI.ownable, 'owner')) === ADDR.deployer) out.push({ address, how: why })
    }
    return out
}

/** The way out when a start is blocked (TieredDiscount #2 holds table A and already routes a pool): migration.ts
 *  refuses to generate the start packet and audit.ts fails such a batch, both with this text. */
export const tableABlockedGuidance = (ofmOwner: string) => `Use PILOT_INTENT=ownership (the table-A no-op canary, routing-only gates); to switch that pool off, use PILOT_INTENT=stop once the Safe owns the OverridableFeeManager (EOA step 2), or before that the OFM's owner (${ofmOwner}) sends setFeeManagerOverride(pool, ${ZERO}) itself`

/**
 * PoolCreated logs of `factories`, in one grouped eth_getLogs scan (all addresses per request) from
 * the earliest factory's creation block, split per factory. One scan instead of one per factory:
 * about 160 requests at block 15.7M instead of about 1,250.
 * Complete or it throws: each factory's nonce is read at `head` first (a state read, so before the long
 * log scan; the RPC keeps state for only ~13 blocks). A factory creates nothing but pools (CREATE2 from
 * createPool), so its nonce is 1 + the pools it created up to `head`, and the scan must return exactly
 * that many distinct pools, none of them twice. A log the RPC drops or repeats cannot pass.
 */
export async function poolCreatedByFactory(factories: string[], head: number): Promise<Record<string, ethers.providers.Log[]>> {
    const snapshot = snapshotOf()
    const topic = ethers.utils.id('PoolCreated(address,address,uint24,int24,address,address)')
    const starts = factories.map(f => {
        const created = snapshot.ownership.ownershipEventsNamingDeployer.find((e: any) => e.contract === f && e.event === 'OwnerChanged' && e.from === ZERO)
        if (!created) throw new Error(`factory ${f}: no creation block in the snapshot`)
        return created.block as number
    })
    const out: Record<string, ethers.providers.Log[]> = Object.fromEntries(factories.map(f => [f, []]))
    if (!factories.length) return out
    const nonces = await mapLimit(factories, 4, async f => parseInt(await provider.send('eth_getTransactionCount', [f, ethers.utils.hexValue(head)]), 16))
    const seen = new Set<string>()
    for (const l of await getLogs({ address: factories, topics: [topic] }, Math.min(...starts), head)) {
        const f = ethers.utils.getAddress(l.address)
        if (!out[f]) throw new Error(`eth_getLogs returned a log from ${f}, which was not asked for`)
        const pool = poolOfLog(l)
        if (seen.has(pool)) throw new Error(`eth_getLogs returned PoolCreated for pool ${pool} twice: the scan is not trustworthy; re-run`)
        seen.add(pool)
        out[f].push(l)
    }
    const short = factories.map((f, i) => ({ f, created: nonces[i] - 1, found: out[f].length })).filter(x => x.created !== x.found)
    if (short.length) throw new Error(`incomplete PoolCreated scan up to block ${head}: ${short.map(x => `factory ${x.f} created ${x.created} pool(s) (nonce ${x.created + 1}), the scan returned ${x.found}`).join('; ')}; re-run`)
    return out
}
/** The pool address a PoolCreated log names. */
export const poolOfLog = (l: ethers.providers.Log) => ethers.utils.getAddress(ethers.utils.defaultAbiCoder.decode(['int24', 'address', 'address'], l.data)[2])

/** Every pool of the pinned factories (FACTORY_CONTROLLERS), from PoolCreated logs since each factory's creation. */
export async function factoryPoolList(head: number): Promise<{ factory: string; pool: string; feeManager: string }[]> {
    const byFactory = await poolCreatedByFactory(FACTORY_CONTROLLERS.map(([f]) => f), head)
    const per = await mapLimit(FACTORY_CONTROLLERS, 3, async ([factory]) =>
        mapLimit(byFactory[factory], 4, async l => {
            const pool = poolOfLog(l)
            return { factory, pool, feeManager: await must(pool, ABI.pool, 'feeManager') }
        }))
    return per.flat()
}

/**
 * What `check.ts pools` requires, shared so migration.ts and audit.ts refuse exactly what the gate refuses
 * (the OFM default, NoDiscount, is checked by each caller): the live scan holds no pool twice, and every
 * pool of the pinned baseline (known-pools.json: all 62 pools of the nine factories at block 15,718,614)
 * under its own factory; the scan itself (poolCreatedByFactory) is reconciled with each factory's nonce, so
 * a pool created after the baseline cannot be missing either. On every Controller that offers the
 * permissionless createStandardPool, the default fee manager for its factory is the OFM (the current
 * factory: a 0x0 there disables createStandardPool, which the recorded state does not expect either) or
 * 0x0 (a legacy factory: createStandardPool reverts); every other pool needs its Controller's
 * owner (the plan's EOA, or the Safe after the migration). Every current-factory pool
 * routes through the OFM with override 0x0, except an approved pilot pool (selected or not), which may be on
 * TieredDiscount #2 unless `strict`; and no legacy-factory pool has TieredDiscount #2 as its (immutable)
 * feeManager or carries any OFM override. `all` is every pool of the nine pinned factories (factoryPoolList).
 * From the same reads, `td2Refs` lists everything that routes through TieredDiscount #2 (a table change on it
 * changes these fees): the OFM default, a pool whose feeManager is it, an OFM-managed pool whose override is it.
 * One read per pool, returned as `overrides`, so the gate decision, the references and the file selection
 * (migration.ts, audit.ts) can never see different states. Any failed
 * read throws (fail-closed).
 */
export async function poolGate(all: { factory: string; pool: string; feeManager: string }[], strict: boolean) {
    // One row per pool, checked before any read (a repeated row would be read twice, and the reads could disagree).
    // Every caller builds `all` from poolCreatedByFactory, which already throws on a repeated pool; this keeps the
    // gate fail-closed on its own input at no RPC cost.
    const rows = new Set<string>()
    for (const { pool } of all) {
        const key = ethers.utils.getAddress(pool) // canonical: the same pool in another letter case is the same row
        if (rows.has(key)) throw new Error(`the pool list holds ${key} more than once: re-run the scan`)
        rows.add(key)
    }
    const ofmDefault: string = await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager')
    const controllerDefault: string = await must(ADDR.controller, ABI.controller, 'defaultFeeManager', [ADDR.factory])
    const createStandardPool = ethers.utils.id('createStandardPool(address,address,address,uint24,uint160)').slice(2, 10)
    const current = all.filter(p => p.factory === ADDR.factory)
    const legacy = all.filter(p => p.factory !== ADDR.factory)
    const poolProblems: string[] = []
    const pilotOn: string[] = []
    const td2Refs: string[] = ofmDefault === PILOT_DISCOUNT ? ['the OFM default (every current-factory pool without an override)'] : []
    const seen = new Set(all.map(p => `${p.factory}>${p.pool}`))
    const baseline = Object.entries(KNOWN_POOLS.factories) as [string, string[]][]
    if (!all.length) poolProblems.push(`the live PoolCreated scan returned no pool at all (the pinned baseline, block ${KNOWN_POOLS.block}, has ${baseline.flatMap(([, p]) => p).length})`)
    else for (const [factory, pools] of baseline) {
        const missing = pools.filter(pool => !seen.has(`${factory}>${pool}`))
        if (missing.length) poolProblems.push(`factory ${factory}: ${missing.length} of its ${pools.length} pinned-baseline pools (block ${KNOWN_POOLS.block}) missing from the live PoolCreated scan: ${missing.join(', ')}`)
    }
    if (controllerDefault !== ADDR.ofm) poolProblems.push(controllerDefault === ZERO
        ? `Controller.defaultFeeManager(current factory) is 0x0, not the OFM: createStandardPool is disabled (it reverts), which the recorded state does not expect`
        : `Controller.defaultFeeManager(current factory) is ${controllerDefault}, not the OFM: anyone can create a current-factory pool with that fee manager through createStandardPool, for every fee tier with a default tick spacing`)
    for (const [factory, controller] of FACTORY_CONTROLLERS) {
        if (factory === ADDR.factory || !(await provider.getCode(controller)).toLowerCase().includes(createStandardPool)) continue
        const d: string = await must(controller, ABI.controller, 'defaultFeeManager', [factory])
        if (d !== ZERO) poolProblems.push(`Controller ${controller}: defaultFeeManager(${factory}) is ${d}, not 0x0: anyone can create a pool of that legacy factory with it through createStandardPool, for every fee tier with a default tick spacing`)
    }
    const overrides: Record<string, string> = {}
    const ref = (pool: string, fm: string, ov: string) => {
        if (fm === PILOT_DISCOUNT) td2Refs.push(`${pool} (feeManager)`)
        else if (fm === ADDR.ofm && ov === PILOT_DISCOUNT) td2Refs.push(`${pool} (OFM override)`)
    }
    for (const { pool, feeManager: fm } of current) {
        const ov = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        overrides[pool] = ov
        ref(pool, fm, ov)
        const pilot = APPROVED_PILOT_POOLS.includes(pool)
        if (ov === PILOT_DISCOUNT && pilot) pilotOn.push(pool)
        const okOverride = ov === ZERO || (pilot && ov === PILOT_DISCOUNT && !strict)
        if (fm !== ADDR.ofm || !okOverride) poolProblems.push(`pool ${pool}: feeManager ${fm}, override ${ov}${pilot ? ' (pilot pool)' : ''}`)
    }
    const managers: Record<string, number> = {}
    for (const { pool, factory, feeManager: fm } of legacy) {
        managers[fm] = (managers[fm] ?? 0) + 1
        if (fm === PILOT_DISCOUNT) poolProblems.push(`legacy pool ${pool} (factory ${factory}): feeManager is TieredDiscount #2`)
        // every legacy pool's OFM override must be 0x0 (inert unless its immutable feeManager is the OFM, but never expected)
        const ov = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool])
        overrides[pool] = ov
        ref(pool, fm, ov)
        if (ov !== ZERO) poolProblems.push(`legacy pool ${pool} (factory ${factory}) has OFM override ${ov}${fm === ADDR.ofm ? ' and routes through the OFM' : ' (its feeManager is not the OFM)'}`)
    }
    return { ofmDefault, controllerDefault, current: current.length, legacy: legacy.length, poolProblems, pilotOn, managers, td2Refs, overrides }
}
