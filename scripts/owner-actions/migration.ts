// Ownership migration (deployer EOA -> VinuSafe): live inventory, read-only
// simulations and the transaction files. Nothing is signed or sent.
//
//   npx ts-node --transpile-only scripts/owner-actions/migration.ts
//
// Env (all optional):
//   TARGET_SAFE, EXPECT_OWNERS, EXPECT_THRESHOLD  another Safe than the approved one (see safe-constants.ts)
//   PILOT_POOLS=<addr>[,<addr>]                   a subset of the approved pilot pools
//   PILOT_INTENT=start|ownership|stop             start (default): canary if not yet executed, table B (01b)
//                                                 if the Safe chose the table-A canary, ON for every pilot
//                                                 pool still off; never an OFF file (only stop writes those). ownership: only
//                                                 the canary (if not yet executed) and the EOA steps; no
//                                                 ON/OFF, no quote, liquidity or holder, so a dry pilot pool
//                                                 never blocks the migration. stop: only OFF for the pools
//                                                 that are on, from the live Safe nonce. A separate path
//                                                 (stopMain) that reads only the Safe, the OFM's owner and
//                                                 default, the pilot overrides and the nonce; it never reads
//                                                 the inventory, factories, pools or the Safe's history, and
//                                                 everything else it reports (a foreign override, an OFM
//                                                 the Safe does not own, a non-NoDiscount default) is a
//                                                 warning; it never reads TieredDiscount #2. ownership and
//                                                 stop need no pilot.ts run.
//   CONFIRM_SELECTION_CHANGE=yes                  required when the target Safe or the pilot pools differ from
//                                                 the ones the committed safe-tx-batch.json was generated for
//
// The canary counts as done only when the target Safe executed it: an ExecutionSuccess log
// whose safeTxHash is a pinned-table updateInfo on TieredDiscount #2 (table B, or the table-A
// no-op) at some earlier nonce. TieredDiscount #2 must hold the table of the last such update
// (a stop never reads it: OFF does not depend on the table).
// Writes docs/owner-actions/migration-inventory.json, docs/owner-actions/safe-tx-batch.json
// and one VinuSafe-UI transaction file per pending Safe transaction under
// docs/owner-actions/vinusafe/ (replacing only the files it owns). Every read and simulation
// finishes, and must pass, before anything is written.
import { ethers } from 'ethers'
import * as fs from 'fs'
import * as path from 'path'
import { ABI, ADDR, assertChain, call, codeHash, getLogs, iface, mapLimit, must, pad32, provider, refusedNotOwner, simulate, writeJson } from './lib'
import { pilotPrerequisite, PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, Tier, whichTable, ZERO } from './pilot-constants'
import { CANARY, eoaOwnedOutsidePlan, evidenceHolderRecord, tieredTable, factoryPairProblems, isGeneratedSafeFile, MIGRATED, MIGRATION_ORDER, poolCreatedByFactory, poolOfLog, poolGate, ROLE, runEnv, tableABlockedGuidance, tableUpdates } from './plan-constants'
import { APPROVED_SAFE, simulateSafeExec, targetSafe, verifySafe, VINUSAFE } from './safe-constants'

// the survey snapshot is read only by main(): a stop (stopMain) needs no survey

const SAFE = targetSafe()
const INTENT = process.env.PILOT_INTENT || 'start'
if (!['start', 'ownership', 'stop'].includes(INTENT)) throw new Error('PILOT_INTENT must be start, ownership or stop')
const STOP = INTENT === 'stop'
const warnings: string[] = []
/** A problem that aborts start/ownership generation (stop never reaches these reads: see stopMain). */
const essential = (msg: string) => { throw new Error(msg) }
const SAFE_SCHEMA_VERSION = 1 // MULTISIG-P/src/config.json schemaVersion
const STRANGER = '0x000000000000000000000000000000000000dEaD'
const VINUSAFE_DIR = path.join(__dirname, '../../docs/owner-actions/vinusafe')

const sel = (sig: string) => ethers.utils.id(sig).slice(0, 10)
const SELECTORS = {
    transferOwnership: sel('transferOwnership(address)'),
    renounceOwnership: sel('renounceOwnership()'),
    transferFactoryOwnership: sel('transferFactoryOwnership(address,address)'),
    setOwner: sel('setOwner(address)'),
}

function dispatcherSelectors(code: string) {
    const b = Buffer.from(code.slice(2), 'hex')
    const out = new Set<string>()
    for (let i = 0; i < b.length; i++) {
        if (b[i] === 0x63 && i + 5 < b.length) out.add('0x' + b.slice(i + 1, i + 5).toString('hex'))
        if (b[i] >= 0x60 && b[i] <= 0x7f) i += b[i] - 0x5f
    }
    return out
}

const estimate = async (from: string, to: string, data: string) => parseInt(await provider.send('eth_estimateGas', [{ from, to, data }]), 16)
const ownerIs = (who: string, to: string) => ({ [to]: { stateDiff: { [pad32('0x0')]: pad32(who) } } })
const sim = async (from: string, to: string, data: string, ov: any = {}) => {
    const r = await simulate(from, to, data, ov)
    return r.ok ? { ok: true } : { ok: false, error: r.error, reason: r.reason }
}
// The selection this run generates for, recorded so packet.ts can print commands that reproduce it
// (plan-constants runEnv, which audit.ts checks the recorded copy against).
const RUN_ENV: Record<string, string> = runEnv(INTENT)

// keccak256 of the file's canonical (compact) JSON, so line-ending conversion on checkout doesn't matter
const fileKeccak = (tx: any) => ethers.utils.keccak256(ethers.utils.toUtf8Bytes(JSON.stringify(tx)))

function safeTxFile(name: string, to: string, fn: string, args: { name: string; type: string; value: string }[], data: string, nonce: number) {
    return { to, value: '0', inputInfo: args, functionName: fn, data, name, type: 'contract', safeAddress: SAFE.address, version: SAFE_SCHEMA_VERSION, nonce }
}

const BATCH_PATH = path.join(__dirname, '../../docs/owner-actions/safe-tx-batch.json')
const previousBatch = () => (fs.existsSync(BATCH_PATH) ? JSON.parse(fs.readFileSync(BATCH_PATH, 'utf8')) : null)

/** A different target or pool selection than the committed packet needs explicit confirmation. */
function selectionGuard() {
    const prev = previousBatch()
    if (prev) {
        const changes: string[] = []
        if (prev.targetSafe?.address !== SAFE.address) changes.push(`target Safe ${prev.targetSafe?.address} → ${SAFE.address}`)
        if (prev.state?.pilotPools && JSON.stringify(prev.state.pilotPools) !== JSON.stringify(PILOT_POOLS)) changes.push(`pilot pools ${prev.state.pilotPools.join(',')} → ${PILOT_POOLS.join(',')}`)
        if (changes.length && process.env.CONFIRM_SELECTION_CHANGE !== 'yes') throw new Error(`this run would change the committed packet's selection (${changes.join('; ')}). If that is intended, re-run with CONFIRM_SELECTION_CHANGE=yes; otherwise set the environment the packet records (PACKET.md, "Before signing")`)
        if (changes.length) warnings.push(`selection changed with CONFIRM_SELECTION_CHANGE=yes: ${changes.join('; ')}`)
    }
    if (SAFE.address !== APPROVED_SAFE.address) warnings.push(`target Safe ${SAFE.address} is not the owner-approved VinuSafe ${APPROVED_SAFE.address}`)
}

/** Replaces only the generated files in vinusafe/ (exact names), never notes, backups or exports. */
function writeSafeFiles(files: Record<string, any>) {
    for (const f of fs.readdirSync(VINUSAFE_DIR)) if (isGeneratedSafeFile(f)) fs.unlinkSync(path.join(VINUSAFE_DIR, f))
    for (const [k, v] of Object.entries(files)) writeJson(`docs/owner-actions/vinusafe/${k}.json`, v)
}

const setOverrideData = (p: string, fm: string) => ABI.ofm.encodeFunctionData('setFeeManagerOverride', [p, fm])
const overrideArgsOf = (p: string, fm: string) => [{ name: 'pool', type: 'address', value: p }, { name: 'newFeeManager', type: 'address', value: fm }]

const CARRIED_NOTE = 'Carried over unchanged by a PILOT_INTENT=stop run (a stop reads no inventory); regenerate with PILOT_INTENT=ownership or start for current EOA steps.'
const drift = (msg: string) => { throw new Error(`${msg}: investigate before generating`) }
/** The EOA steps a stop carries over from the previous batch, which it does not regenerate (moved from stopMain). */
export function carriedSteps(prev: any) {
    return prev && prev.targetSafe?.address === SAFE.address && prev.eoaTransactions
        ? { ...prev.eoaTransactions, carriedFromBlock: prev.eoaTransactions.carriedFromBlock ?? prev.generatedAtBlock, note: `${String(prev.eoaTransactions.note).replace(CARRIED_NOTE, '').trim()} ${CARRIED_NOTE}` }
        : { note: 'A PILOT_INTENT=stop run reads no inventory: regenerate with PILOT_INTENT=ownership or start for the EOA steps.', steps: [] }
}

/**
 * PILOT_INTENT=stop: OFF files from the minimum of live state. Fatal only: the chain, the Safe's
 * identity and nonce, the OFM's owner/default/override reads, and the Safe-side simulations of the
 * OFF files themselves. Never reads the inventory, factories, pools, the Safe's history or the
 * tier table's consistency; the EOA steps of the previous batch are carried over unchanged (a stop
 * packet prints none).
 */
async function stopMain() {
    await assertChain()
    const head = parseInt(await provider.send('eth_blockNumber', []), 16)
    const { live: safeLive, problems } = await verifySafe(SAFE)
    if (problems.length) throw new Error(`target Safe ${SAFE.address} fails verification:\n  ${problems.join('\n  ')}`)
    const ofmOwner = await must(ADDR.ofm, ABI.ofm, 'owner')
    const ofmDefault = await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager')
    const overrideNow: Record<string, string> = {}
    for (const p of PILOT_POOLS) overrideNow[p] = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [p])
    const on: Record<string, boolean> = Object.fromEntries(PILOT_POOLS.map(p => [p, overrideNow[p] === PILOT_DISCOUNT]))
    const done: string[] = []
    for (const p of PILOT_POOLS) {
        if (![ZERO, PILOT_DISCOUNT].includes(overrideNow[p])) warnings.push(`pool ${p} has a foreign override ${overrideNow[p]}: not the pilot's, so no OFF file for it; investigate separately`)
        else if (!on[p]) done.push(`pilot already OFF for ${p}`)
    }
    if (PILOT_POOLS.some(p => on[p])) {
        if (ofmOwner !== SAFE.address) warnings.push(`the OverridableFeeManager is owned by ${ofmOwner}, not the Safe: the Safe cannot execute these OFF files; ${ofmOwner} must send setFeeManagerOverride(pool, 0x0000000000000000000000000000000000000000) itself`)
        if (ofmDefault !== ADDR.noDiscount) warnings.push(`OFM.defaultFeeManager() is ${ofmDefault}, not NoDiscount ${ADDR.noDiscount}: clearing an override falls back to it, so OFF does not restore the undiscounted fee until setDefaultFeeManager(${ADDR.noDiscount}) runs`)
    }
    const { files, stateAfter } = planStopFiles(on, safeLive)
    const safeTransactions = []
    for (const [file, tx] of Object.entries(files)) {
        const fromSafe = await sim(SAFE.address, tx.to, tx.data, ownerIs(SAFE.address, tx.to))
        const fromStranger = await sim(STRANGER, tx.to, tx.data)
        const exec = await simulateSafeExec(SAFE, tx.to, tx.data, tx.nonce, true, safeLive.nonce)
        if (!fromSafe.ok || !refusedNotOwner(fromStranger, STRANGER) || !exec.ok) throw new Error(`${file}: Safe-side simulation failed (fromSafe ${JSON.stringify(fromSafe)}, stranger ${JSON.stringify(fromStranger)}, exec ${JSON.stringify(exec)})`)
        safeTransactions.push({ file: `vinusafe/${file}.json`, fileKeccak: fileKeccak(tx), nonce: tx.nonce, safeTxHash: exec.safeTxHash, to: tx.to, functionName: tx.functionName, data: tx.data, stateAfter: stateAfter[file], simulated: { innerCallFromSafe: fromSafe, innerCallFromUnrelatedAddressRefusedNotOwner: refusedNotOwner(fromStranger, STRANGER), approveAndExecute: exec } })
    }
    // every file was simulated at the nonce verified above: it must not have moved during the run
    const nonceAfter = Number(await must(SAFE.address, ABI.safe, 'nonce'))
    if (nonceAfter !== safeLive.nonce) throw new Error(`the Safe nonce moved from ${safeLive.nonce} to ${nonceAfter} during generation: run migration.ts again`)
    selectionGuard()
    const prev = previousBatch()
    const carried = carriedSteps(prev)
    writeSafeFiles(files)
    writeJson('docs/owner-actions/safe-tx-batch.json', {
        format: prev?.format ?? 'Index of the VinuSafe UI transaction files in docs/owner-actions/vinusafe/.',
        chainId: 207,
        generatedAtBlock: head,
        targetSafe: { address: SAFE.address, threshold: safeLive.threshold, owners: safeLive.owners, nonceAtGeneration: safeLive.nonce },
        eoaTransactions: carried,
        safeTransactions,
        state: { intent: INTENT, env: RUN_ENV, pilotPools: PILOT_POOLS, pilotPoolsIsSubset: !!process.env.PILOT_POOLS, ofmOwner, ofmDefault, overrides: overrideNow, foreignOverrides: PILOT_POOLS.filter(p => ![ZERO, PILOT_DISCOUNT].includes(overrideNow[p])), pilotOn: Object.fromEntries(PILOT_POOLS.map(p => [p, overrideNow[p] === PILOT_DISCOUNT])), warnings },
        alreadyDone: done,
        neverSend: prev?.neverSend ?? [],
    })
    for (const w of warnings) console.log(`WARNING ${w}`)
    console.log(`stop: target ${SAFE.address} ok; ${safeTransactions.length} OFF file(s) from nonce ${safeLive.nonce}; done: ${done.join('; ') || 'nothing'}`)
}

/**
 * The OFF files a stop writes, from the live nonce: one per pilot pool that is on (moved from stopMain).
 * Leaves `onLive` as it is. Reads the module's PILOT_POOLS and SAFE, fixed when the module loads.
 */
export function planStopFiles(onLive: Record<string, boolean>, safeLive: { nonce: number }) {
    const on = { ...onLive }
    const files: Record<string, any> = {}
    const stateAfter: Record<string, { table: string; on: Record<string, boolean> }> = {}
    let n = safeLive.nonce
    PILOT_POOLS.forEach((p, i) => {
        if (!on[p]) return
        const k = `9${i}-pilot-off-${p.slice(2, 8).toLowerCase()}`
        files[k] = safeTxFile(`9${i}_pilot_OFF_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)', overrideArgsOf(p, ZERO), setOverrideData(p, ZERO), n++)
        on[p] = false
        stateAfter[k] = { table: 'any', on: { ...on } }
    })
    return { files, stateAfter }
}

/**
 * The Safe files a start or ownership run writes, from the live state main() read: only what is still pending,
 * from the live nonce (moved from main), after the start refusal and the table drift check (moved from main too).
 * `pilotPrerequisite` is the one read before each ON file; the OFM owner is read only for the start refusal. Its
 * warnings are returned, not added to the module's. Reads the module's PILOT_POOLS and SAFE, fixed when the module loads.
 */
export async function planStartFiles({ intent, safeLive, tableNow, overrideNow, canary, updates, td2Refs }: { intent: 'start' | 'ownership'; safeLive: { nonce: number }; tableNow: string | null; overrideNow: Record<string, string>; canary: any; updates: any[]; td2Refs: string[] }, pilotPrerequisite: (p: string) => Promise<any>) {
    const INTENT = intent
    const warnings: string[] = []
    const lastUpdate = updates[updates.length - 1]
    const expectedTable = lastUpdate?.table ?? 'A' // TieredDiscount #2 held table A before any Safe update
    // An approved pilot pool already ON under table A: the canary may only be the table-A no-op, and no start
    // packet fits: the approved pilot runs only under table B, and table B would change the fees of what already
    // routes through TieredDiscount #2. Only an ownership packet (canary, routing-only gates) or a stop fits this state.
    if (INTENT === 'start' && td2Refs.length && tableNow === 'A') {
        const ofmOwnerNow = await must(ADDR.ofm, ABI.ofm, 'owner')
        drift(`TieredDiscount #2 holds table A and is already referenced by ${td2Refs.join(', ')}: no start packet fits this state, because the approved pilot runs only under table B, and setting table B would change the fees of what already routes through TieredDiscount #2. ${tableABlockedGuidance(ofmOwnerNow)}`)
    }
    if (tableNow && tableNow !== expectedTable) drift(lastUpdate ? `the Safe's last table update (nonce ${lastUpdate.nonce}) set table ${lastUpdate.table}, but TieredDiscount #2 now holds table ${tableNow}` : `TieredDiscount #2 holds table ${tableNow} but the target Safe never executed a table update`)
    const tiersArg = (t: Tier[]) => [
        { name: '_token', type: 'address', value: ADDR.VINU },
        { name: '_thresholds', type: 'uint256[]', value: JSON.stringify(t.map(x => x.threshold)) },
        { name: '_discounts', type: 'uint16[]', value: JSON.stringify(t.map(x => x.discountBps)) },
    ]
    const setOverride = setOverrideData
    const overrideArgs = overrideArgsOf
    let n = safeLive.nonce
    const files: Record<string, any> = {}
    const done: string[] = []
    // the pilot state after each file, so the packet can print the exact check for that point
    let table: string = tableNow ?? 'any'
    const on: Record<string, boolean> = Object.fromEntries(PILOT_POOLS.map(p => [p, overrideNow[p] === PILOT_DISCOUNT]))
    const stateAfter: Record<string, { table: string; on: Record<string, boolean> }> = {}
    const snap = (k: string) => (stateAfter[k] = { table, on: { ...on } })
    const prerequisites: Record<string, any> = {}
    if (canary.done) done.push(`canary: table ${canary.table} executed by the Safe at nonce ${canary.nonce} (tx ${canary.txHash})`)
    for (const u of updates.slice(1)) done.push(`table update: table ${u.table} executed by the Safe at nonce ${u.nonce} (tx ${u.txHash})`)
    {
        if (!canary.done && td2Refs.length) {
            // table B would change live fees on whatever already routes through TieredDiscount #2: only the no-op
            files['01alt-canary-td2-updateInfo-tiersA-noop'] = safeTxFile('01alt_canary_TD2_updateInfo_tiersA_noop', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_A), CANARY.A, n++)
            snap('01alt-canary-td2-updateInfo-tiersA-noop')
            warnings.push(`TieredDiscount #2 is already referenced by ${td2Refs.join(', ')}: only the table-A no-op canary is generated, and no ON file (table B would change those fees, and the approved pilot runs under table B)`)
        } else {
            if (!canary.done) {
                files['01-canary-td2-updateInfo-tiersB'] = safeTxFile('01_canary_TD2_updateInfo_tiersB', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_B), CANARY.B, n)
                files['01alt-canary-td2-updateInfo-tiersA-noop'] = safeTxFile('01alt_canary_TD2_updateInfo_tiersA_noop', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_A), CANARY.A, n)
                stateAfter['01alt-canary-td2-updateInfo-tiersA-noop'] = { table: 'A', on: { ...on } }
                table = 'B'
                snap('01-canary-td2-updateInfo-tiersB')
                n++
            }
            // ON files only while table B is live (token VINU checked above). A Safe file runs at a fixed
            // nonce after whatever takes the earlier nonces: an ON generated behind 01 or 01b would run
            // under table A if 01alt, or any other transaction, took that nonce. So before the canary a
            // start carries only 01 and 01alt, after the table-A canary only 01b, and the ON files come
            // from the regeneration after table B is live.
            const onAllowed = INTENT === 'start' && tableNow === 'B'
            // a start with table A live and TieredDiscount #2 referenced is refused before this point, so 01b changes no live fee
            if (INTENT === 'start' && table === 'A') {
                files['01b-td2-updateInfo-tiersB'] = safeTxFile('01b_TD2_updateInfo_tiersB', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_B), CANARY.B, n++)
                table = 'B'
                snap('01b-td2-updateInfo-tiersB')
            }
            for (const [i, p] of PILOT_POOLS.entries()) {
                if (!onAllowed) break
                if (on[p]) { done.push(`pilot ON for ${p}`); continue }
                const pre = await pilotPrerequisite(p)
                if (!pre.ok) throw new Error(`pilot pool ${p}: ${pre.why}; the owner must pick another pool (APPROVED_PILOT_POOLS) before starting`)
                prerequisites[p] = pre
                const k = `0${2 + i}-pilot-on-${p.slice(2, 8).toLowerCase()}`
                files[k] = safeTxFile(`0${2 + i}_pilot_ON_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)', overrideArgs(p, PILOT_DISCOUNT), setOverride(p, PILOT_DISCOUNT), n++)
                on[p] = true
                snap(k)
            }
        }
    }
    return { files, done, stateAfter, prerequisites, warnings }
}

/**
 * The evidence holder pilot.ts chose (start only), as the batch records it, and the warning that no live holder
 * qualifies, added to `warnings` (moved from main).
 */
export function evidenceHolderOf(INTENT: string, warnings: string[]) {
    let evidenceHolder: { address: string; source: string; requested: string | null } | null = null
    if (INTENT === 'start') {
        const h = JSON.parse(fs.readFileSync(path.join(__dirname, '../../docs/owner-actions/discount-pilot.json'), 'utf8')).simulations?.holder
        evidenceHolder = evidenceHolderRecord(h, RUN_ENV.PILOT_HOLDER)
        if (h.source === 'fork-funded') warnings.push(`no live holder qualifies under table B: the pilot evidence uses the fork-funded fallback ${h.address} (state-override funding, diagnostic only). The ON files are still generated; whether to activate is BE#19's decision`)
    }
    return evidenceHolder
}

/** Every VinuSwap contract's EOA step, in plan order, done or not, from the live inventory (moved from main). */
export function eoaStepsOf(inventory: any[], xfer: string) {
    const migrated = inventory.filter(o => MIGRATED(o.status))
    if (migrated.length !== MIGRATION_ORDER.length || migrated.some(o => !MIGRATION_ORDER.includes(o.address))) throw new Error('migrated inventory differs from MIGRATION_ORDER')
    const ordered = MIGRATION_ORDER.map(a => migrated.find(o => o.address === a))
    return ordered.map((o, i) => ({
        step: i + 1, from: ADDR.deployer, to: o.address, value: '0', data: xfer,
        fn: `transferOwnership(${SAFE.address})`, contract: o.name, ownerAtGeneration: o.state, pending: o.state === 'EOA',
        gasEstimate: o.transferOwnership?.gasEstimate ?? null,
        verifyAfter: { call: `owner()`, to: o.address, expect: SAFE.address },
    }))
}

async function main() {
    if (STOP) return stopMain()
    const snapshot = require('../../docs/owner-actions/state-snapshot.json')
    await assertChain()
    const head = parseInt(await provider.send('eth_blockNumber', []), 16)
    const gasPrice = BigInt(await provider.send('eth_gasPrice', []))
    const vc = (gas: number) => Number((BigInt(gas) * gasPrice) / 10n ** 12n) / 1e6

    // ---- target Safe: must match the pinned, owner-approved identity ----
    const { live: safeLive, problems } = await verifySafe(SAFE)
    if (problems.length) throw new Error(`target Safe ${SAFE.address} fails verification:\n  ${problems.join('\n  ')}`)
    const payeeOf = async (ctrl: string) => ({ controller: ctrl, shares: (await must(ctrl, ABI.controller, 'shares', [SAFE.address])).toString(), totalShares: (await must(ctrl, ABI.controller, 'totalShares')).toString() })
    const payee = { current: await payeeOf(ADDR.controller), legacy: await payeeOf(ADDR.legacyController) }
    const safe = { ...SAFE, ...safeLive, isControllerPayee: { current: payee.current.shares !== '0', legacy: payee.legacy.shares !== '0' }, controllerShares: payee }

    // ---- inventory: every contract in ROLE, plus anything else the EOA owns ----
    const candidates = [...new Set([
        ...Object.keys(ROLE),
        ...snapshot.ownership.contractsCreatedByDeployer.map((c: any) => c.address),
        ...snapshot.ownership.currentOwnerOfThoseContracts.map((c: any) => c.contract),
    ].map((a: string) => ethers.utils.getAddress(a)))]
    const xfer = ABI.controller.encodeFunctionData('transferOwnership', [SAFE.address])
    const inventory = []
    for (const address of candidates) {
        const owner = await call(address, ABI.ownable, 'owner')
        const role = ROLE[address]
        if (!role) {
            if (owner === ADDR.deployer) essential(`${address} is owned by the EOA but not classified in ROLE`)
            continue
        }
        if (owner === null) { essential(`${address} (${role.name}): owner() read failed`); continue }
        const state = owner === ADDR.deployer ? 'EOA' : owner === SAFE.address ? 'SAFE' : 'OTHER'
        // another product moves to its own owner in its own repo: any owner is fine for it here
        if (state === 'OTHER' && MIGRATED(role.status)) essential(`${address} (${role.name}) is owned by ${owner}, neither the EOA nor the target Safe`)
        const code = (await codeHash(address)).code
        const sels = dispatcherSelectors(code)
        const slot0 = ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_getStorageAt', [address, '0x0', 'latest']), 12))
        const ownerInSlot0 = slot0 === owner
        // the Safe-side simulations override slot 0, so every contract this batch migrates must keep its owner there
        if (MIGRATED(role.status) && !ownerInSlot0) essential(`${address}: owner() is not stored in slot 0, so the Safe-side overrides would be wrong`)
        const entry: any = {
            address, ...role, runtimeCodeSize: (code.length - 2) / 2, owner, state, ownerInSlot0,
            // PUSH4 operands in the runtime: a selector the contract dispatches OR one it calls out to
            // (the Controller calls factory.setOwner), so presence alone is not an external function
            selectorBytesPresent: Object.fromEntries(Object.entries(SELECTORS).map(([k, s]) => [k, sels.has(s)])),
        }
        if (!MIGRATED(role.status) && state === 'EOA') {
            // other products: not in this batch, but record that the same transfer works from the EOA
            entry.transferOwnership = { data: xfer, simulateFromEoa: await sim(ADDR.deployer, address, xfer), gasEstimate: await estimate(ADDR.deployer, address, xfer), simulateFromUnrelatedAddress: await sim(STRANGER, address, xfer) }
            if (!entry.transferOwnership.simulateFromEoa.ok || !refusedNotOwner(entry.transferOwnership.simulateFromUnrelatedAddress, STRANGER)) essential(`${address}: transferOwnership simulation failed: ${JSON.stringify(entry.transferOwnership)}`)
        }
        if (MIGRATED(role.status) && state === 'EOA') {
            entry.transferOwnership = {
                data: xfer,
                simulateFromEoa: await sim(ADDR.deployer, address, xfer),
                gasEstimate: await estimate(ADDR.deployer, address, xfer),
                // with the owner slot set to the Safe: the Safe passes onlyOwner, the EOA no longer does
                simulateSafePassesOnlyOwnerAfter: await sim(SAFE.address, address, xfer, ownerIs(SAFE.address, address)),
                simulateEoaRejectedAfter: await sim(ADDR.deployer, address, xfer, ownerIs(SAFE.address, address)),
                ownerReadsSafeAfter: ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_call', [{ to: address, data: ABI.ownable.encodeFunctionData('owner') }, 'latest', ownerIs(SAFE.address, address)]), 12)) === SAFE.address,
            }
            const t = entry.transferOwnership
            if (!t.simulateFromEoa.ok || !t.simulateSafePassesOnlyOwnerAfter.ok || !refusedNotOwner(t.simulateEoaRejectedAfter, ADDR.deployer) || !t.ownerReadsSafeAfter) essential(`${address}: transferOwnership simulations failed: ${JSON.stringify(t)}`)
        }
        inventory.push(entry)
    }
    for (const a of Object.keys(ROLE)) if (!inventory.some(e => e.address === a)) essential(`${a} (${ROLE[a].name}) missing from the inventory`)
    // live discovery past the snapshot: contracts the deployer created or received since the survey
    const unplanned = await eoaOwnedOutsidePlan(head)
    if (unplanned.length) essential(`the EOA owns contracts the plan does not classify (${unplanned.map(u => `${u.address}: ${u.how}`).join('; ')}): classify them in plan-constants ROLE (and re-run survey.ts) first`)

    // ---- factories controlled through each Controller ----
    const factories = snapshot.ownership.currentOwnerOfThoseContracts.filter((x: any) => inventory.some(o => o.address === x.owner) && x.contract !== x.owner)
    // one grouped scan, reconciled with each factory's nonce at a fresh block: `head` is older by now (the inventory
    // above takes longer than the RPC's ~13-block state window), so the scan's own block bounds both the nonce reads
    // and the logs (a pool created since `head` is included; generatedAtBlock stays `head`)
    const scanHead = parseInt(await provider.send('eth_blockNumber', []), 16)
    const poolLogs = await poolCreatedByFactory(factories.map((f: any) => f.contract), scanHead)
    const factoryPools = await mapLimit(factories, 3, async (f: any) => {
        const ownerNow = await must(f.contract, ABI.factory, 'owner')
        if (ownerNow !== f.owner) essential(`factory ${f.contract} is now owned by ${ownerNow}, not its Controller ${f.owner}`)
        const pools = await mapLimit(poolLogs[f.contract], 4, async (l: any) => {
            const pool = poolOfLog(l)
            const t0 = await must(pool, ABI.pool, 'token0')
            const t1 = await must(pool, ABI.pool, 'token1')
            return {
                pool, feeManager: await must(pool, ABI.pool, 'feeManager'), liquidity: (await must(pool, ABI.pool, 'liquidity')).toString(),
                // token balances are reporting only (a third-party token may not answer balanceOf): null when unavailable
                balance0: (await call(t0, ABI.erc20, 'balanceOf', [pool]))?.toString() ?? null, balance1: (await call(t1, ABI.erc20, 'balanceOf', [pool]))?.toString() ?? null,
            }
        })
        return { factory: f.contract, owner: f.owner, poolCount: pools.length, poolsWithLiquidity: pools.filter(p => p.liquidity !== '0').length, pools }
    })
    const pairProblems = factoryPairProblems(factoryPools.map(f => [f.factory, f.owner] as [string, string]))
    if (pairProblems.length) essential(`factory → Controller pairs differ from plan-constants FACTORY_CONTROLLERS: ${pairProblems.join('; ')}`)

    // ---- fresh-Safe alternative: gas for createProxyWithNonce, 5 placeholder owners, threshold 3 ----
    const safeIface = iface(['function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)'])
    const factoryIface = iface(['function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)'])
    const placeholderOwners = [1, 2, 3, 4, 5].map(i => ethers.utils.getAddress('0x' + (0x1000 + i).toString(16).padStart(40, '0')))
    const initializer = safeIface.encodeFunctionData('setup', [placeholderOwners, 3, ZERO, '0x', VINUSAFE.fallbackHandler, ZERO, 0, ZERO])
    const createData = factoryIface.encodeFunctionData('createProxyWithNonce', [VINUSAFE.masterCopy, initializer, head])
    // a comparison only: an unavailable estimate is recorded as null and never blocks the approved migration
    let createGas: number | null = null
    try { createGas = await estimate(ADDR.deployer, VINUSAFE.proxyFactory, createData) } catch (e: any) { console.log(`note fresh-Safe gas estimate unavailable (${e.message?.slice(0, 120)}); recorded as null`) }

    // ---- Safe-side transactions: only what is still pending, nonces from the live Safe nonce ----
    const tdNow = await tieredTable(PILOT_DISCOUNT)
    const tableNow = whichTable(tdNow.thresholds, tdNow.discounts)
    if (!tableNow) drift('TieredDiscount #2 holds neither pinned table A nor B')
    // every updateInfo file rewrites the token too: the 01alt no-op and every table file are exact only while it is VINU
    const tdToken = await must(PILOT_DISCOUNT, ABI.tiered, 'token')
    if (tdToken !== ADDR.VINU) drift(`TieredDiscount #2 token() is ${tdToken}, not VINU ${ADDR.VINU}: an updateInfo file would change it`)
    // check.ts pools is a gate of every start/ownership packet: one pass of reads (plan-constants poolGate, shared
    // with check.ts and audit.ts) gives its verdict, everything that routes through TieredDiscount #2 today (an
    // immutable pool feeManager, an OFM override, or the OFM default) and the pilot pools' overrides the files and
    // gates are built from, so none of them can disagree.
    const gate = await poolGate(factoryPools.flatMap(f => f.pools.map(p => ({ factory: f.factory, pool: p.pool, feeManager: p.feeManager }))), false)
    const ofmDefault = gate.ofmDefault
    const td2Refs = gate.td2Refs
    const overrideNow: Record<string, string> = {}
    const liquidityNow: Record<string, string> = {}
    for (const p of PILOT_POOLS) {
        if (!(p in gate.overrides)) throw new Error(`pilot pool ${p} is not in the live PoolCreated scan`)
        overrideNow[p] = gate.overrides[p]
        if (![ZERO, PILOT_DISCOUNT].includes(overrideNow[p])) throw new Error(`pool ${p} has an unexpected override ${overrideNow[p]}`)
        liquidityNow[p] = (await must(p, ABI.pool, 'liquidity')).toString()
    }
    // One scan of the Safe's history: executions (canary and table updates) and approvals (gas history).
    const safeCreated = snapshot.safeInfrastructure.safesFromProxyFactory.find((x: any) => x.address === SAFE.address)?.createdBlock ?? 0
    const safeEvents = { approveHash: ethers.utils.id('ApproveHash(bytes32,address)'), executionSuccess: ethers.utils.id('ExecutionSuccess(bytes32,uint256)') }
    const safeLogs = await getLogs({ address: SAFE.address, topics: [[safeEvents.approveHash, safeEvents.executionSuccess]] }, safeCreated, head)
    const executed = safeLogs.filter(l => l.topics[0] === safeEvents.executionSuccess).map(l => ({ safeTxHash: l.topics[1].toLowerCase(), txHash: l.transactionHash, block: parseInt(String(l.blockNumber), 16) }))
    const updates = await tableUpdates(SAFE.address, safeLive.nonce, executed)
    const canary: any = updates.length ? { done: true, ...updates[0] } : { done: false }
    // OFF clears an override back to the OFM default, so the pilot works only while the default is NoDiscount.
    // Every printed gate (check.ts pilot and pools) requires the NoDiscount default too, so no packet is generated without it.
    if (ofmDefault !== ADDR.noDiscount) drift(`OFM.defaultFeeManager() is ${ofmDefault}, not NoDiscount ${ADDR.noDiscount}: clearing an override would fall back to it, so the pilot's OFF would not restore the undiscounted fee, and every gate of the packet would fail. The OFM's owner must first set it back with setDefaultFeeManager(${ADDR.noDiscount}), a transaction outside this packet`)
    // generate nothing in a state check.ts pools refuses, or every packet would be unusable (the Controller default is
    // one of poolGate's problems). The OFM default is reported above.
    if (gate.poolProblems.length) drift(`check.ts pools, a gate of every packet, would fail: ${gate.poolProblems.join('; ')}. Resolve it first: a routing problem needs a transaction outside this packet, a missing pool a complete PoolCreated scan`)
    const { files, done, stateAfter, prerequisites, warnings: planWarnings } = await planStartFiles({ intent: INTENT as 'start' | 'ownership', safeLive, tableNow, overrideNow, canary, updates, td2Refs }, pilotPrerequisite)
    warnings.push(...planWarnings)
    // No OFF file here: start prepares only what it switches on, ownership only the canary. OFF
    // comes from stopMain (PILOT_INTENT=stop), built from the live overrides at stop time.

    // Safe-side simulations and the safeTxHash each signer must see. protocol-kit 1.3.0 fills
    // operation 0, safeTxGas 0 (VinuSafe 1.4.1, gasPrice 0), baseGas 0, gasPrice 0, gasToken 0x0,
    // refundReceiver 0x0. Each file is simulated twice: the inner call from the Safe, and the full
    // approveHash + execTransaction path from the Safe's owners (target owner slot set to the Safe).
    const safeTransactions = []
    for (const [file, tx] of Object.entries(files)) {
        const fromSafe = await sim(SAFE.address, tx.to, tx.data, ownerIs(SAFE.address, tx.to))
        const fromStranger = await sim(STRANGER, tx.to, tx.data)
        const exec = await simulateSafeExec(SAFE, tx.to, tx.data, tx.nonce, true, safeLive.nonce)
        if (!fromSafe.ok || !refusedNotOwner(fromStranger, STRANGER) || !exec.ok) throw new Error(`${file}: Safe-side simulation failed (fromSafe ${JSON.stringify(fromSafe)}, stranger ${JSON.stringify(fromStranger)}, exec ${JSON.stringify(exec)})`)
        safeTransactions.push({ file: `vinusafe/${file}.json`, fileKeccak: fileKeccak(tx), nonce: tx.nonce, safeTxHash: exec.safeTxHash, to: tx.to, functionName: tx.functionName, data: tx.data, stateAfter: stateAfter[file], simulated: { innerCallFromSafe: fromSafe, innerCallFromUnrelatedAddressRefusedNotOwner: refusedNotOwner(fromStranger, STRANGER), approveAndExecute: exec } })
    }
    // Real cost of a Safe transaction on this Safe: gasUsed of its past approveHash / execTransaction txs.
    const pastGas: Record<string, number[]> = { approveHash: [], executionSuccess: [] }
    for (const [k, topic] of Object.entries(safeEvents)) {
        const logs = safeLogs.filter(l => l.topics[0] === topic) // the one scan above
        pastGas[k] = await mapLimit([...new Set(logs.map(l => l.transactionHash))], 6, async h => parseInt((await provider.send('eth_getTransactionReceipt', [h])).gasUsed, 16))
    }
    const range = (xs: number[]) => (xs.length ? { count: xs.length, min: Math.min(...xs), median: [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)], max: Math.max(...xs) } : null)
    const safeTxCost = { approveHash: range(pastGas.approveHash), execTransaction: range(pastGas.executionSuccess) }

    // ---- ordered EOA steps: every VinuSwap contract, done or not, so checks never lose one ----
    const eoaSteps = eoaStepsOf(inventory, xfer)
    const pendingGas = eoaSteps.reduce((a, s) => a + (s.gasEstimate || 0), 0)

    const deployerBalanceVC = Number(ethers.utils.formatEther(await provider.send('eth_getBalance', [ADDR.deployer, 'latest'])))
    const ownershipState = { safe: eoaSteps.filter(s => s.ownerAtGeneration === 'SAFE').length, eoa: eoaSteps.filter(s => s.ownerAtGeneration === 'EOA').length }

    selectionGuard()

    // ---- the evidence holder pilot.ts chose (start only): every full-mode check the packet prints pins it ----
    const evidenceHolder = evidenceHolderOf(INTENT, warnings)

    // every file was simulated at the nonce verified above: the last read before writing, so a nonce that moved
    // at any point of the run (simulations, receipts, balances) leaves nothing on disk
    const nonceAfter = Number(await must(SAFE.address, ABI.safe, 'nonce'))
    if (nonceAfter !== safeLive.nonce) throw new Error(`the Safe nonce moved from ${safeLive.nonce} to ${nonceAfter} during generation: run migration.ts again`)

    // ---- every read done and validated: write (only the files this generator owns) ----
    writeSafeFiles(files)
    writeJson('docs/owner-actions/migration-inventory.json', {
        generatedBy: 'scripts/owner-actions/migration.ts', chainId: 207, block: head,
        gasPriceWei: gasPrice.toString(),
        targetSafe: safe,
        inventory,
        poolScanBlock: scanHead, // the PoolCreated scan and its nonce reconciliation ran up to this block (taken after `block`, right before the scan)
        factoriesControlledViaControllers: factoryPools.map(f => ({ ...f, pools: f.pools.filter(p => p.liquidity !== '0' || p.balance0 !== '0' || p.balance1 !== '0') })),
        freshSafeAlternative: { proxyFactory: VINUSAFE.proxyFactory, singleton: VINUSAFE.masterCopy, fallbackHandler: VINUSAFE.fallbackHandler, owners: '5 placeholders', threshold: 3, gasEstimate: createGas, costVC: createGas === null ? null : vc(createGas), calldataShape: 'createProxyWithNonce(singleton, setup(owners, 3, 0x0, 0x, fallbackHandler, 0x0, 0, 0x0), saltNonce)' },
        safeTransactionGasFromHistory: safeTxCost,
        costs: { eoaTransferStepsPending: eoaSteps.filter(s => s.pending).length, pendingEoaGas: pendingGas, pendingEoaCostVC: vc(pendingGas), deployerBalanceVC },
    })
    writeJson('docs/owner-actions/safe-tx-batch.json', {
        format: 'Index of the VinuSafe UI (MULTISIG-P, schemaVersion 1) transaction files in docs/owner-actions/vinusafe/: each entry references one file by path and fileKeccak (keccak256 of the file\'s compact JSON) and repeats its to/data/functionName; the files themselves are the source. Load one file at a time via "Load a transaction file" and check that the UI shows the listed nonce and safeTxHash.',
        chainId: 207,
        generatedAtBlock: head,
        targetSafe: { address: SAFE.address, threshold: safe.threshold, owners: safe.owners, nonceAtGeneration: safeLive.nonce },
        eoaTransactions: { note: 'Sent by the deployer EOA, not by the Safe. Unsigned; to/data only. Execute pending steps in order; verify owner() == targetSafe after each.', steps: eoaSteps },
        safeTransactions,
        state: { intent: INTENT, env: RUN_ENV, pilotPools: PILOT_POOLS, pilotPoolsIsSubset: !!process.env.PILOT_POOLS, ownership: ownershipState, tieredDiscount2Table: tableNow, tableUpdates: updates, canary, tieredDiscount2References: td2Refs, evidenceHolder, pilotOn: Object.fromEntries(PILOT_POOLS.map(p => [p, overrideNow[p] === PILOT_DISCOUNT])), poolLiquidity: liquidityNow, pilotPrerequisites: prerequisites, warnings },
        alreadyDone: done,
        neverSend: [
            'renounceOwnership() on any contract',
            'Controller.transferFactoryOwnership(...) — the factories stay owned by their Controllers; the Safe controls them by owning the Controllers',
            'factory.setOwner(...) directly (only the Controller can call it anyway)',
        ],
    })
    for (const w of warnings) console.log(`WARNING ${w}`)
    console.log(`target ${SAFE.address} ok; ${inventory.length} inventory entries; ${eoaSteps.filter(s => s.pending).length}/${eoaSteps.length} EOA steps pending; ${safeTransactions.length} Safe files from nonce ${safeLive.nonce}; done: ${done.join('; ') || 'nothing'}`)
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1) })
