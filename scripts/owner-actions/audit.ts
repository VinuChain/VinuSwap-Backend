// Read-only audit of every payload and reference in docs/owner-actions.
//
//   npx ts-node --transpile-only scripts/owner-actions/audit.ts
//
// 1. Calldata: every `data` hex string in the owner-action JSON files is decoded
//    against the known ABIs, re-encoded (must be byte-identical), and simulated with
//    eth_call (the VinuSafe `inputInfo`/`functionName` are checked per file in 1b):
//      - from the target contract's current owner() (the deployer EOA today);
//      - from the target Safe, with the Ownable owner slot (slot 0) overridden to
//        the Safe, for every action the Safe sends after the migration;
//      - for each transfer still pending: with the owner slot set to the Safe,
//        owner() reads the Safe, the Safe passes onlyOwner and the EOA is refused;
//      - from an unrelated address, which must be refused by onlyOwner itself
//        (OpenZeppelin 4's "Ownable: caller is not the owner", or OpenZeppelin 5's
//        OwnableUnauthorizedAccount for that address); an RPC failure aborts the audit.
//    Each payload must also be the exact action the plan allows on that target:
//    transferOwnership(Safe) on the 17 contracts of MIGRATION_ORDER (VinuNFT/VinuEarn only
//    as inventory references, never as executable steps); setFeeManagerOverride only on the
//    OverridableFeeManager, for an approved pilot pool (an executable ON file also needs
//    liquidity and a working quote); updateInfo only on TieredDiscount #2, with exactly
//    pinned table A or B. The EOA steps must be MIGRATION_ORDER, in order, from the
//    deployer, value 0, each with a boolean `pending` that matches its owner at generation
//    and its live owner.
// 1b. VinuSafe files: exactly the generated set listed in safe-tx-batch.json, which must be the
//    set the live state requires (derived independently: for start/ownership from the Safe's
//    ExecutionSuccess history (canary), TieredDiscount #2's table and references and the
//    pilot overrides; for a stop, OFF for the selected pools on now), in nonce
//    order from the live Safe nonce (only the 01/01alt canary pair shares a nonce); each
//    file does exactly what its name says (plan-constants expectedSafeAction: target,
//    calldata, UI name, the table or pool state it leaves), for the batch's pool selection,
//    which must be this run's, and only actions its PILOT_INTENT allows (start: canary, table B
//    and ON, never OFF; stop: OFF for a pool that is on; ownership: the canary); each file's
//    functionName and inputInfo (count, names, types, values) match its calldata; safeTxHash
//    read from the Safe and recomputed off chain; the signing path simulated, including a
//    VinuSafe UI executor. What PACKET.md shows and prints is reconciled with this run: the
//    Safe (threshold, owners, nonce, verified live), the command environment (plan-constants
//    runEnv), each file's recorded signing path and gas, and for start/ownership the canary,
//    the ownership counts and the evidence holder.
// 2. Addresses: every full address in the Markdown docs is checksum-checked and
//    classified live (contract / EOA / VINU-only holder); one with no code, nonce, native or
//    VINU balance fails unless documented as empty (the canonical Safe contracts, the
//    synthetic fork-funded evidence holder FALLBACK_HOLDER, and a PILOT_HOLDER pin it
//    replaced); every shortened 0xabcd…1234 form must match exactly one full address from a
//    pinned source (the docs, the generated packet files, the snapshot without its rolling
//    90-day trader sample), so a later survey can never make an old reference unresolvable.
// 3. Links: every relative Markdown link must resolve to a file or directory, and a #heading in
//    it to a heading of that Markdown file (headingAnchors refuses a heading it can't be sure of).
// 4. PACKET.md: exactly what packet.ts renders from the audited files (signers compare the UI
//    against it), and no **FAILED** result.
//
// A PILOT_INTENT=stop batch gets a scoped audit: only 1b (with the exact coverage below) and 4.
// A stop run reads no inventory and carries the EOA steps over unchanged, so the EOA steps, the
// reference payloads, the addresses and the links are not re-audited for it. Its OFF files must be
// exactly one per selected pool whose override is TieredDiscount #2 now (an empty stop batch fails
// while a pool is on). It reads only the batch's pools and never TieredDiscount #2 (no OFF depends on it).
//
// Fee-economics gates in 1b, every intent: an ON or OFF file fails unless the OFM default is
// NoDiscount (OFF falls back to the default); a file that sets table B (01, 01b) fails while
// anything routes through TieredDiscount #2 (plan-constants poolGate td2Refs); an ON file needs table
// B live and token VINU (a file queued behind a table-B file could run under table A if another
// transaction took that nonce). Every updateInfo file (01, 01alt, 01b) is generated from table A with
// the VINU token, so it fails unless TieredDiscount #2 holds exactly table A and token VINU live
// (otherwise the table-A "no-op" would change live fees). The batch's recorded pilot state (pilotOn,
// the table for start/ownership, the overrides and foreign overrides for a stop) and every file's
// stateAfter, which the printed gates and "Check after it executes" lines assert, must equal the
// state derived independently from live reads. A start/ownership batch fails on a foreign override
// (neither 0x0 nor TieredDiscount #2) on a selected pool.
//
// Writes docs/owner-actions/audit.json. Exit code 1 on any failure.
import { ethers } from 'ethers'
import * as fs from 'fs'
import * as path from 'path'
import { ABI, ADDR, assertChain, call, CHAIN_ID, mapLimit, must, NOT_OWNER, ownerOverride, PILOT_INTENTS, provider, refusedNotOwner, simulate, STRANGER, tieredTable, writeJson, ZERO } from './lib'
import { APPROVED_PILOT_POOLS, FALLBACK_HOLDER, pilotPrerequisite, PILOT_DISCOUNT, PILOT_POOLS, whichTable } from './pilot-constants'
import { expectedSafeAction, isGeneratedSafeFile, MIGRATED, MIGRATION_ORDER, factoryPoolList, poolGate, ROLE, runEnv, tableABlockedGuidance, tableUpdates } from './plan-constants'
import { executedSafeTxHashes, safeCreatedBlock, simulateSafeExec, targetSafe, verifySafe } from './safe-constants'
import { render as renderPacket } from './packet'

const DOCS = path.join(__dirname, '../../docs/owner-actions')
const SAFE = targetSafe().address
const VINUSAFE_JSON = fs.readdirSync(path.join(DOCS, 'vinusafe')).filter(f => f.endsWith('.json'))
const SAFE_FILES = VINUSAFE_JSON.filter(isGeneratedSafeFile).map(f => `vinusafe/${f}`)
const IGNORED_FILES = VINUSAFE_JSON.filter(f => !isGeneratedSafeFile(f)).map(f => `vinusafe/${f}`) // not generated, not part of the packet
const PAYLOAD_FILES = ['safe-tx-batch.json', 'discount-pilot.json', 'migration-inventory.json', ...SAFE_FILES]
const MD_FILES = fs.readdirSync(DOCS).filter(f => /\.md$/i.test(f))
// A PILOT_HOLDER pin the fork-funded fallback replaced (recorded in discount-pilot.json as `requested`, never used):
// it may be any address, even an unused one, and is checked only by the holder rules.
const supersededPin = (): string[] => {
    const h = JSON.parse(fs.readFileSync(path.join(DOCS, 'discount-pilot.json'), 'utf8')).simulations?.holder
    return h?.source === 'fork-funded' && typeof h.requested === 'string' ? [h.requested.toLowerCase()] : []
}
// Addresses the docs name although they are empty on chain 207: the canonical Safe contracts, the synthetic
// fork-funded evidence holder (never a live account) and supersededPin. Read on first use: a scoped stop
// audit never needs the survey snapshot.
let expectedEmptySet: Set<string> | null = null
const expectedEmpty = () => (expectedEmptySet ??= new Set([...Object.values(JSON.parse(fs.readFileSync(path.join(DOCS, 'state-snapshot.json'), 'utf8')).safeInfrastructure.canonicalAddressesCodeSize).map((c: any) => c.address.toLowerCase()), FALLBACK_HOLDER.toLowerCase(), ...supersededPin()]))

let failures = 0
export const fail = (msg: string) => { failures++; console.log(`FAIL ${msg}`) }
const ok = (msg: string) => console.log(`ok   ${msg}`)
/** Starts one part of the audit. The function it returns prints the part's ok line, and returns true, only if nothing has failed since. */
export function startPart() {
    const before = failures
    return (msg: () => string) => {
        const clean = failures === before
        if (clean) ok(msg())
        return clean
    }
}

const DECODERS = [ABI.ofm, ABI.tiered, ABI.controller, ABI.factory, ABI.ownable]
function decode(data: string) {
    for (const i of DECODERS) {
        try {
            const tx = i.parseTransaction({ data })
            const reencoded = i.encodeFunctionData(tx.functionFragment, tx.args)
            return { signature: tx.signature, args: tx.functionFragment.inputs.map((p, k) => ({ name: p.name, type: p.type, value: norm(tx.args[k]) })), canonical: reencoded.toLowerCase() === data.toLowerCase() }
        } catch { /* try next */ }
    }
    return null
}
const norm = (v: any): any => Array.isArray(v) ? v.map(norm) : ethers.BigNumber.isBigNumber(v) ? v.toString() : typeof v === 'string' && ethers.utils.isAddress(v) ? ethers.utils.getAddress(v) : v

// The exact action the plan allows on each target; anything else fails.
function intent(to: string, sig: string, args: any[]): string | null {
    const a = (k: number) => args[k].value
    const target = ethers.utils.getAddress(to)
    switch (sig) {
        case 'transferOwnership(address)':
            if (!ROLE[target]) return `transferOwnership on ${target}, which is not in the ownership inventory`
            return a(0) === ethers.utils.getAddress(SAFE) ? null : `newOwner ${a(0)} is not the target Safe ${SAFE}`
        case 'setFeeManagerOverride(address,address)':
            if (target !== ADDR.ofm) return `setFeeManagerOverride sent to ${target}, not the OverridableFeeManager`
            if (!APPROVED_PILOT_POOLS.includes(a(0))) return `pool ${a(0)} is not an approved pilot pool`
            return [ethers.utils.getAddress(PILOT_DISCOUNT), ZERO].includes(a(1)) ? null : `newFeeManager ${a(1)} is neither TieredDiscount #2 nor 0x0`
        case 'updateInfo(address,uint256[],uint16[])':
            if (target !== ethers.utils.getAddress(PILOT_DISCOUNT)) return `updateInfo sent to ${target}, not TieredDiscount #2 (TieredDiscount #1 would change the six legacy pools at once)`
            if (a(0) !== ethers.utils.getAddress(ADDR.VINU)) return `token ${a(0)} is not VINU`
            return whichTable(a(1).map(String), a(2).map(Number)) ? null : 'the table is neither pinned table A nor B'
        default:
            return `unexpected function ${sig}`
    }
}

type Payload = { to: string; data: string; sources: string[] }
function collect(): Payload[] {
    const byKey = new Map<string, Payload>()
    const walk = (node: any, where: string, target: string | undefined, file: string) => {
        if (Array.isArray(node)) return node.forEach((n, k) => walk(n, `${where}[${k}]`, target, file))
        if (!node || typeof node !== 'object') return
        const t = [node.to, node.target, node.address].find(v => typeof v === 'string' && ethers.utils.isAddress(v)) ?? target
        if (typeof node.data === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(node.data)) {
            if (!t) { fail(`${file}${where}: calldata without a target`); return }
            const key = `${t.toLowerCase()}:${node.data.toLowerCase()}`
            const p: Payload = byKey.get(key) || { to: ethers.utils.getAddress(t), data: node.data.toLowerCase(), sources: [] }
            p.sources.push(`${file}${where || '$'}`)
            byKey.set(key, p)
        }
        for (const [k, v] of Object.entries(node)) walk(v, `${where}.${k}`, t, file)
    }
    for (const f of PAYLOAD_FILES) walk(JSON.parse(fs.readFileSync(path.join(DOCS, f), 'utf8')), '', undefined, f)
    return [...byKey.values()]
}

async function sim(from: string, to: string, data: string, override?: string) {
    const r = await simulate(from, to, data, override ? ownerOverride(to, override) : {}) // transport failures throw
    if (!r.ok) return { ok: false, error: r.error, reason: r.reason }
    const gas = override ? null : parseInt(await provider.send('eth_estimateGas', [{ from, to, data }]), 16)
    return { ok: true, gas }
}


export async function auditCalldata() {
    const payloads = collect()
    const out: any[] = []
    for (const p of payloads) {
        const okIfClean = startPart()
        const label = `${p.sources[0]} → ${p.to}`
        const d = decode(p.data)
        if (!d) { fail(`${label}: calldata does not decode against any known ABI`); out.push({ ...p, decoded: null }); continue }
        if (!d.canonical) fail(`${label}: calldata is not the canonical ABI encoding of ${d.signature}`)
        const why = intent(p.to, d.signature, d.args)
        if (why) fail(`${label}: ${why}`)
        const owner: string | null = await call(p.to, ABI.ownable, 'owner')
        if (!owner) { fail(`${label}: target has no owner()`); out.push({ ...p, decoded: d, currentOwner: null }); continue }
        const fromOwner = await sim(owner, p.to, p.data)
        if (!fromOwner.ok) fail(`${label}: reverts from current owner ${owner}: ${fromOwner.error}`)
        let fromSafe: any = null
        let afterTransfer: any = null
        const ownerReadsSafeWithOverride = async () => {
            const r = await simulate(STRANGER, p.to, ABI.ownable.encodeFunctionData('owner'), ownerOverride(p.to, SAFE))
            return r.ok && ethers.utils.getAddress(ethers.utils.hexDataSlice(r.result!, 12)) === ethers.utils.getAddress(SAFE)
        }
        const inventoryOnly = d.signature === 'transferOwnership(address)' && !MIGRATED(ROLE[p.to]?.status)
        // another product's transfer may appear only as an inventory reference, never as a step to execute
        if (inventoryOnly && p.sources.some(src => !src.startsWith('migration-inventory.json'))) fail(`${label}: transferOwnership on ${p.to} (${ROLE[p.to]?.name}) appears outside the inventory (${p.sources.join(', ')}); it is not part of this packet`)
        const executable = p.sources.some(src => src.startsWith('vinusafe/') || src.startsWith('safe-tx-batch.json.safeTransactions'))
        if (d.signature !== 'transferOwnership(address)') {
            if (!(await ownerReadsSafeWithOverride())) fail(`${label}: owner slot override did not take (owner() is ${owner})`)
            fromSafe = await sim(SAFE, p.to, p.data, SAFE)
            if (!fromSafe.ok) fail(`${label}: reverts from the Safe after migration: ${fromSafe.error}`)
            // an executable ON file needs a live pool; references (discount-pilot.json) and OFF never do
            if (executable && d.signature === 'setFeeManagerOverride(address,address)' && d.args[1].value !== ZERO) {
                const pre = await pilotPrerequisite(d.args[0].value)
                if (!pre.ok) fail(`${label}: pilot ON file for pool ${d.args[0].value}: ${pre.why}`)
            }
        } else if (!inventoryOnly && owner === ADDR.deployer) {
            // Part 1 columns (b)-(d): after the transfer the Safe owns it, passes onlyOwner, and the EOA is refused
            afterTransfer = { ownerReadsSafe: await ownerReadsSafeWithOverride(), safePassesOnlyOwner: await sim(SAFE, p.to, p.data, SAFE), eoaRefused: await sim(ADDR.deployer, p.to, p.data, SAFE) }
            if (!afterTransfer.ownerReadsSafe || !afterTransfer.safePassesOnlyOwner.ok || !refusedNotOwner(afterTransfer.eoaRefused, ADDR.deployer)) fail(`${label}: post-transfer simulations failed: ${JSON.stringify(afterTransfer)}`)
        }
        const fromStranger = await sim(STRANGER, p.to, p.data)
        if (!refusedNotOwner(fromStranger, STRANGER)) fail(`${label}: from an unrelated address it ${fromStranger.ok ? 'succeeds' : `reverts with "${fromStranger.reason ?? fromStranger.error}"`}, not onlyOwner's refusal ("${NOT_OWNER}" or OwnableUnauthorizedAccount)`)
        okIfClean(() => `${d.signature} on ${p.to}${inventoryOnly ? ' (inventory only: another product, not in this packet)' : ''}: decodes, canonical, intent ok; owner ${owner === ADDR.deployer ? 'EOA' : owner} ok${fromSafe ? ', Safe ok' : ''}${afterTransfer ? ', after transfer: owner()=Safe, Safe passes, EOA refused' : ''}, stranger refused by onlyOwner (${p.sources.length} source${p.sources.length > 1 ? 's' : ''})`)
        out.push({ to: p.to, data: p.data, sources: p.sources, decoded: d, inventoryOnly, currentOwner: owner, simulations: { fromCurrentOwner: fromOwner, fromSafeAfterMigration: fromSafe, afterTransfer, fromUnrelatedAddress: fromStranger } })
    }
    return out
}

async function auditAddresses() {
    const okIfClean = startPart()
    const full = new Map<string, Set<string>>() // lower → "file:line" refs
    const short: { text: string; ref: string }[] = []
    const known = new Set<string>()
    // Shortened forms may name an address or a 32-byte hash (init-code hashes in verification.md).
    // Pinned sources only: discount-pilot.json and the snapshot's trader sample (origins,
    // swapsByPoolOrigin) roll with every survey, so a shortened form must not depend on them.
    const snapshot = JSON.parse(fs.readFileSync(path.join(DOCS, 'state-snapshot.json'), 'utf8'))
    delete snapshot.origins
    delete snapshot.swapsByPoolOrigin
    const pinnedTexts = [...PAYLOAD_FILES.filter(f => f !== 'discount-pilot.json'), 'verification/results.json'].map(f => fs.readFileSync(path.join(DOCS, f), 'utf8')).concat(JSON.stringify(snapshot))
    for (const text of pinnedTexts) for (const m of text.matchAll(/0x(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?![0-9a-fA-F])/g)) known.add(m[0].toLowerCase())
    for (const f of MD_FILES) {
        fs.readFileSync(path.join(DOCS, f), 'utf8').split('\n').forEach((line, n) => {
            for (const m of line.matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)) {
                const lower = m[0].toLowerCase()
                if (m[0] !== lower && m[0] !== m[0].toUpperCase().replace('0X', '0x') && m[0] !== ethers.utils.getAddress(lower)) fail(`${f}:${n + 1}: ${m[0]} has a bad checksum`)
                if (!full.has(lower)) full.set(lower, new Set())
                full.get(lower)!.add(`${f}:${n + 1}`)
                known.add(lower)
            }
            for (const m of line.matchAll(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g)) known.add(m[0].toLowerCase())
            for (const m of line.matchAll(/0x([0-9a-fA-F]{2,10})…([0-9a-fA-F]{2,10})(?![0-9a-fA-F])/g)) short.push({ text: m[0], ref: `${f}:${n + 1}` })
        })
    }
    const addresses = await mapLimit([...full.keys()], 8, async a => {
        const [code, nonce, bal] = await Promise.all([provider.send('eth_getCode', [a, 'latest']), provider.send('eth_getTransactionCount', [a, 'latest']), provider.send('eth_getBalance', [a, 'latest'])])
        // an address holding only VINU (no native balance, never sent a transaction) is still a live holder
        const vinu = code === '0x' && parseInt(nonce, 16) === 0 && BigInt(bal) === 0n ? BigInt((await must(ADDR.VINU, ABI.erc20, 'balanceOf', [a])).toString()) : 0n
        const kind = code !== '0x' ? 'contract' : parseInt(nonce, 16) > 0 || BigInt(bal) > 0n ? 'eoa' : vinu > 0n ? 'vinu-holder' : 'unused'
        return { address: ethers.utils.getAddress(a), kind, codeBytes: (code.length - 2) / 2, nonce: parseInt(nonce, 16), refs: [...full.get(a)!] }
    })
    for (const a of addresses) {
        const empty = expectedEmpty().has(a.address.toLowerCase())
        if (a.kind === 'unused' && !empty) fail(`${a.refs[0]}: ${a.address} has no code, nonce or balance on chain 207`)
        if (empty && a.kind === 'contract') fail(`${a.refs[0]}: ${a.address} is documented as empty but has code`)
    }
    const shortened = short.map(s => {
        const [, pre, suf] = s.text.match(/0x([0-9a-fA-F]+)…([0-9a-fA-F]+)/)!
        const matches = [...known].filter(k => k.slice(2).startsWith(pre.toLowerCase()) && k.endsWith(suf.toLowerCase()))
        if (matches.length !== 1) fail(`${s.ref}: ${s.text} matches ${matches.length} known full addresses or hashes`)
        return { ...s, resolves: matches.map(m => (m.length === 42 ? ethers.utils.getAddress(m) : m)) }
    })
    okIfClean(() => `${addresses.length} full addresses checked (${addresses.filter(a => a.kind === 'contract').length} contracts, ${addresses.filter(a => a.kind === 'eoa').length} EOAs, ${addresses.filter(a => a.kind === 'vinu-holder').length} VINU-only holders, ${addresses.filter(a => a.kind === 'unused').length} documented empty); all ${shortened.length} shortened forms resolve uniquely`)
    return { addresses, shortened }
}

/**
 * The executable EOA steps: exactly MIGRATION_ORDER, in order, each transferOwnership(Safe) from the
 * deployer, value 0; each with a boolean `pending` that is true exactly when the EOA owned the
 * contract at generation, and still matches the live owner (pending: the EOA; done: the Safe).
 */
async function auditEoaSteps() {
    const okIfClean = startPart()
    const batch = JSON.parse(fs.readFileSync(path.join(DOCS, 'safe-tx-batch.json'), 'utf8'))
    const steps = batch.eoaTransactions.steps
    const want = ABI.ofm.encodeFunctionData('transferOwnership', [SAFE]).toLowerCase()
    if (JSON.stringify(steps.map((x: any) => x.to)) !== JSON.stringify(MIGRATION_ORDER)) fail(`safe-tx-batch.json EOA steps are not exactly MIGRATION_ORDER (${steps.length} steps vs ${MIGRATION_ORDER.length})`)
    steps.forEach((x: any, i: number) => {
        if (x.step !== i + 1 || x.from !== ADDR.deployer || x.value !== '0' || String(x.data).toLowerCase() !== want) fail(`EOA step ${i + 1} (${x.to}): step/from/value/data not step ${i + 1}, ${ADDR.deployer}, 0, transferOwnership(${SAFE})`)
    })
    for (const x of steps) {
        if (typeof x.pending !== 'boolean' || !['EOA', 'SAFE'].includes(x.ownerAtGeneration) || x.pending !== (x.ownerAtGeneration === 'EOA')) { fail(`EOA step ${x.step} (${x.to}): pending ${JSON.stringify(x.pending)} with ownerAtGeneration ${JSON.stringify(x.ownerAtGeneration)}`); continue }
        const live = await must(x.to, ABI.ownable, 'owner')
        const want = x.pending ? ADDR.deployer : SAFE
        if (live !== want) fail(`EOA step ${x.step} (${x.to}): recorded ${x.pending ? 'pending' : 'done'}, but owner() is ${live} now, not ${want}: regenerate with migration.ts`)
    }
    // the ownership summary PACKET.md prints (and the check.ts ownership pre/progress/post gate it picks) counts these steps
    const counts = { safe: steps.filter((x: any) => x.ownerAtGeneration === 'SAFE').length, eoa: steps.filter((x: any) => x.ownerAtGeneration === 'EOA').length }
    if (JSON.stringify(batch.state.ownership) !== JSON.stringify(counts)) fail(`safe-tx-batch.json records ownership ${JSON.stringify(batch.state.ownership)}, but its steps count ${JSON.stringify(counts)}`)
    const clean = okIfClean(() => `${steps.length} EOA steps are MIGRATION_ORDER in order, each transferOwnership(${SAFE}) from the deployer with value 0; ${steps.filter((x: any) => x.pending).length} pending, each flag matching its live owner`)
    return { steps: steps.length, ok: clean }
}

/** inputInfo exactly as the VinuSafe UI shows it: one entry per ABI input, same name, type and value. */
function uiProblems(file: any): string[] {
    const out: string[] = []
    const d = decode(file.data)
    if (!d) return ['calldata does not decode']
    const frag = DECODERS.map(i => { try { return i.getFunction(file.data.slice(0, 10)) } catch { return null } }).find(Boolean)!
    if (file.functionName !== d.signature) out.push(`functionName ${file.functionName} != ${d.signature}`)
    if (!Array.isArray(file.inputInfo)) return [...out, 'inputInfo missing (the UI maps over it)']
    if (file.inputInfo.length !== frag.inputs.length) out.push(`inputInfo has ${file.inputInfo.length} entries, the function ${frag.inputs.length}`)
    frag.inputs.forEach((inp, k) => {
        const ii = file.inputInfo[k]
        if (!ii || typeof ii !== 'object' || Array.isArray(ii)) { out.push(`inputInfo[${k}] is ${JSON.stringify(ii)}, not an object`); return }
        if (ii.name !== inp.name) out.push(`inputInfo[${k}].name ${ii.name} != ${inp.name}`)
        if (ii.type !== inp.type) out.push(`inputInfo[${k}].type ${ii.type} != ${inp.type}`)
        let v: any
        try { v = ii.type.endsWith('[]') ? JSON.parse(ii.value) : ii.value } catch { out.push(`inputInfo[${k}].value is not JSON`); return }
        if (JSON.stringify(norm(v)) !== JSON.stringify(d.args[k].value)) out.push(`inputInfo[${k}].value differs from the calldata`)
    })
    return out
}

/** A stop must switch off exactly the selected pools that are on now, no more and no fewer. */
export function refuseWrongStop({ pools, liveOverride, actions }: { pools: string[]; liveOverride: Record<string, string>; actions: any[] }, fail: (msg: string) => void) {
    const need = pools.filter(p => liveOverride[p] === PILOT_DISCOUNT).sort()
    const have = actions.filter((a: any) => a?.kind === 'off').map((a: any) => a.pool).sort()
    if (JSON.stringify(need) !== JSON.stringify(have)) fail(`stop batch switches off ${have.join(',') || 'nothing'}, but the selected pools on now are ${need.join(',') || 'none'}: regenerate with PILOT_INTENT=stop`)
}

/** No start batch fits while TieredDiscount #2 holds table A and already routes a pool. */
export function refuseBlockedStart({ intent, liveTable, td2Refs, ofmOwner }: { intent: string; liveTable: string | null; td2Refs: string[]; ofmOwner: string }, fail: (msg: string) => void) {
    if (intent === 'start' && liveTable === 'A' && td2Refs.length) fail(`a start batch while TieredDiscount #2 holds table A and is referenced by ${td2Refs.join(', ')}: the approved pilot runs only under table B, and setting table B would change the fees of what already routes through TieredDiscount #2. ${tableABlockedGuidance(ofmOwner)}`)
}

/**
 * The Safe files the live state requires of a start or ownership batch, derived independently of migration.ts.
 * A stop batch is checked by refuseWrongStop instead.
 */
export function requiredSafeFiles({ canaryLive, td2Refs, intent, liveTable, pools, onLive }: { canaryLive: any; td2Refs: string[]; intent: 'start' | 'ownership'; liveTable: string | null; pools: string[]; onLive: Record<string, boolean> }) {
    const req: string[] = []
    if (!canaryLive.done && td2Refs.length) req.push('01alt-canary-td2-updateInfo-tiersA-noop')
    else {
        if (!canaryLive.done) req.push('01-canary-td2-updateInfo-tiersB', '01alt-canary-td2-updateInfo-tiersA-noop')
        if (intent === 'start' && canaryLive.done && liveTable === 'A' && !td2Refs.length) req.push('01b-td2-updateInfo-tiersB')
        if (intent === 'start' && liveTable === 'B') pools.forEach((p, i) => { if (!onLive[p]) req.push(`0${2 + i}-pilot-on-${p.slice(2, 8).toLowerCase()}`) })
    }
    return req.map(f => `vinusafe/${f}.json`).sort()
}

/** The pilot state after each listed file, from what each file does. */
export function expectedStateAfter({ intent, liveTable, onLive, batch, actions }: { intent: string; liveTable: string | null; onLive: Record<string, boolean>; batch: any; actions: any[] }) {
    const expectedAfter: Record<string, { table: string; on: Record<string, boolean> }> = {}
    let table: string = intent === 'stop' ? 'any' : liveTable ?? 'any'
    const on = { ...onLive }
    batch.safeTransactions.forEach((t: any, i: number) => {
        const a = actions[i]
        if (!a) return
        if (a.kind === 'canary' && a.table === 'A') { expectedAfter[t.file] = { table: 'A', on: { ...on } }; return } // 01alt: the alternative, not on the running path
        if (a.kind === 'canary' || a.kind === 'table') table = a.table
        if (a.kind === 'on') on[a.pool] = true
        if (a.kind === 'off') { on[a.pool] = false; table = 'any' }
        expectedAfter[t.file] = { table, on: { ...on } }
    })
    return expectedAfter
}

async function auditSafeFiles(head: number) {
    const okIfClean = startPart()
    const batch = JSON.parse(fs.readFileSync(path.join(DOCS, 'safe-tx-batch.json'), 'utf8'))
    // the Safe read once, live: identity checks below, and its nonce for every file
    const spec = targetSafe()
    const { live: safeLive, problems: safeProblems } = await verifySafe(spec)
    const nonce = safeLive.nonce
    const out: any[] = []
    if (batch.targetSafe.address !== SAFE) fail(`safe-tx-batch.json targets ${batch.targetSafe.address}, not ${SAFE}`)
    // the batch must be the one this run's selection and intent would generate (a failed regeneration leaves the old batch behind)
    const intent = batch.state.intent
    if (process.env.PILOT_INTENT && process.env.PILOT_INTENT !== intent) fail(`safe-tx-batch.json was generated with PILOT_INTENT=${intent}, this run expects ${process.env.PILOT_INTENT}: regenerate with migration.ts`)
    const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b)
    // what PACKET.md shows and prints, reconciled with this run: the Safe (identity, threshold, owners,
    // nonce) and the selection environment every printed command carries
    {
        for (const p of safeProblems) fail(`target Safe ${spec.address}: ${p}`)
        const shown = batch.targetSafe
        const members = (xs: string[]) => [...(xs ?? [])].map(x => x.toLowerCase()).sort()
        if (shown.threshold !== safeLive.threshold || !same(members(shown.owners), members(safeLive.owners))) fail(`safe-tx-batch.json shows the Safe as ${shown.threshold}-of-${shown.owners?.length} (${(shown.owners ?? []).join(', ')}), live ${safeLive.threshold}-of-${safeLive.owners.length} (${safeLive.owners.join(', ')})`)
        if (shown.nonceAtGeneration !== nonce) fail(`safe-tx-batch.json shows Safe nonce ${shown.nonceAtGeneration} at generation, live ${nonce}: regenerate with migration.ts`)
    }
    if (!same(batch.state.env ?? {}, runEnv(intent))) fail(`safe-tx-batch.json records the command environment ${JSON.stringify(batch.state.env ?? {})}, but this run's selection is ${JSON.stringify(runEnv(intent))}: the packet's commands would check a different selection; regenerate with migration.ts`)
    const pools: string[] = batch.state.pilotPools
    if (JSON.stringify(pools) !== JSON.stringify(PILOT_POOLS)) fail(`safe-tx-batch.json was generated for pilot pools ${pools.join(',')}, this run selects ${PILOT_POOLS.join(',')}`)
    if (pools.some(p => !APPROVED_PILOT_POOLS.includes(p))) fail(`safe-tx-batch.json selects a pool that is not approved: ${pools.join(',')}`)
    // exact one-to-one coverage: the generated files on disk are exactly the files the batch lists, each once
    const listed: string[] = batch.safeTransactions.map((t: any) => t.file)
    if (new Set(listed).size !== listed.length) fail(`safe-tx-batch.json lists a file more than once: ${listed.join(', ')}`)
    const onDisk = [...SAFE_FILES].sort()
    if (JSON.stringify([...listed].sort()) !== JSON.stringify(onDisk)) fail(`generated files on disk (${onDisk.join(', ') || 'none'}) differ from safe-tx-batch.json (${listed.join(', ') || 'none'})`)
    if (IGNORED_FILES.length) console.log(`note ${IGNORED_FILES.join(', ')}: not generated by migration.ts, not part of the packet, not audited`)
    // execution order: nonces from the live nonce, +1 per file, except the 01/01alt canary alternatives (same nonce, never both)
    const isCanary = (f: string) => /\/01(alt)?-canary-/.test(f)
    let expect = nonce
    batch.safeTransactions.forEach((t: any, i: number) => {
        const prev = batch.safeTransactions[i - 1]
        const sharesWithPrev = prev && isCanary(prev.file) && isCanary(t.file) && prev.file !== t.file
        if (sharesWithPrev) { if (t.nonce !== prev.nonce) fail(`${t.file}: nonce ${t.nonce}, but the canary alternatives must share nonce ${prev.nonce}`); return }
        if (t.nonce !== expect) fail(`${t.file}: nonce ${t.nonce}, expected ${expect} (files must run in order from the live Safe nonce ${nonce}; regenerate with migration.ts)`)
        expect = t.nonce + 1
    })
    // only the batch's own pools: a pool outside the selection never blocks this batch
    const liveOverride: Record<string, string> = {}
    for (const p of pools) liveOverride[p] = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [p])
    const ofmOwner = await must(ADDR.ofm, ABI.ofm, 'owner')
    const ofmDefault = await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager')
    const actions = batch.safeTransactions.map((t: any) => expectedSafeAction(t.file, pools))
    // migration.ts generates no start/ownership packet without it (every printed gate requires it)
    if (intent !== 'stop' && ofmDefault !== ADDR.noDiscount) fail(`OFM.defaultFeeManager() is ${ofmDefault}, not NoDiscount ${ADDR.noDiscount}: every gate of this packet would fail and OFF would not restore the undiscounted fee`)
    if (intent === 'stop') refuseWrongStop({ pools, liveOverride, actions }, fail)
    // fee-economics gates, read live
    const setsB = (a: any) => a && (a.kind === 'canary' || a.kind === 'table') && a.table === 'B'
    // every start/ownership batch: the required file set below depends on what routes through TieredDiscount #2
    // check.ts pools (a gate of every start/ownership packet) with the same rules and the same single pass of
    // reads (plan-constants poolGate, the Controller default included), which also yields the TieredDiscount #2
    // references; the OFM default fails above
    let td2Refs: string[] = []
    let poolScanBlock: number | null = null
    if (intent !== 'stop') {
        // a fresh block for the scan: its factory nonce reads need state the RPC keeps for only ~13 blocks, and `head`
        // is older by now (the payload and address audits ran first)
        poolScanBlock = parseInt(await provider.send('eth_blockNumber', []), 16)
        const gate = await poolGate(await factoryPoolList(poolScanBlock), false)
        td2Refs = gate.td2Refs
        // every pilot state below is derived from liveOverride: it must be what the gate's single pass read
        for (const p of pools) if (gate.overrides[p] !== liveOverride[p]) fail(`pool ${p}: override ${liveOverride[p]}, then ${gate.overrides[p]} in the pools gate's read: the routing changed during the audit; re-run`)
        if (gate.ofmDefault !== ofmDefault) fail(`OFM.defaultFeeManager() changed during the audit (${ofmDefault}, then ${gate.ofmDefault}): re-run`)
        for (const why of gate.poolProblems) fail(`${why}: check.ts pools, a gate of this packet, would fail`)
    }
    const writesInfo = (a: any) => a && (a.kind === 'canary' || a.kind === 'table')
    // TieredDiscount #2 (table and token) is read for every start/ownership batch (its gates print the
    // table) and never for a stop (no OFF depends on it)
    const needTd2 = intent !== 'stop'
    const live = needTd2 ? await tieredTable(PILOT_DISCOUNT) : null
    const liveTable = live ? whichTable(live.thresholds, live.discounts) : null
    const liveToken = needTd2 ? await must(PILOT_DISCOUNT, ABI.tiered, 'token') : null
    // every start/ownership packet's gates (check.ts td2, pilot) require the VINU token, whatever files the batch holds
    if (needTd2 && liveToken !== ADDR.VINU) fail(`TieredDiscount #2 token() is ${liveToken}, not VINU: every gate of this packet would fail, ON would discount on the wrong token, and an updateInfo would change it`)
    // no start batch fits while TieredDiscount #2 holds table A and already routes a pool: the approved pilot runs only
    // under table B, which would change those fees (migration.ts refuses to generate it; both print plan-constants tableABlockedGuidance)
    refuseBlockedStart({ intent, liveTable, td2Refs, ofmOwner }, fail)
    // The pilot state the batch records, derived independently from live state: what each printed gate
    // and "Check after it executes" asserts. Foreign overrides (neither 0x0 nor TieredDiscount #2) are
    // derived live, never taken from the batch.
    const foreignLive = pools.filter(p => ![ZERO, PILOT_DISCOUNT].includes(liveOverride[p]))
    const onLive: Record<string, boolean> = Object.fromEntries(pools.map(p => [p, liveOverride[p] === PILOT_DISCOUNT]))
    if (!same(batch.state.pilotOn, onLive)) fail(`safe-tx-batch.json records pilotOn ${JSON.stringify(batch.state.pilotOn)}, live ${JSON.stringify(onLive)}: regenerate with migration.ts`)
    if (intent === 'stop') {
        if (!same([...(batch.state.foreignOverrides ?? [])].sort(), [...foreignLive].sort())) fail(`safe-tx-batch.json records foreign overrides ${JSON.stringify(batch.state.foreignOverrides ?? [])}, live ${JSON.stringify(foreignLive)}: the stop gates would check the wrong pools; regenerate with PILOT_INTENT=stop`)
        for (const p of pools) if (batch.state.overrides?.[p] !== liveOverride[p]) fail(`safe-tx-batch.json records override ${batch.state.overrides?.[p]} for ${p}, live ${liveOverride[p]}`)
        // the stop packet prints the OFM's owner and default as its state at generation
        if (batch.state.ofmOwner !== ofmOwner) fail(`safe-tx-batch.json records the OverridableFeeManager owner ${batch.state.ofmOwner}, live ${ofmOwner}: regenerate with PILOT_INTENT=stop`)
        if (batch.state.ofmDefault !== ofmDefault) fail(`safe-tx-batch.json records the OverridableFeeManager default ${batch.state.ofmDefault}, live ${ofmDefault}: regenerate with PILOT_INTENT=stop`)
    } else {
        if (batch.state.tieredDiscount2Table !== liveTable) fail(`safe-tx-batch.json records TieredDiscount #2 table ${batch.state.tieredDiscount2Table}, live ${liveTable}: its gates would check the wrong table; regenerate with migration.ts`)
        // the evidence holder every printed full-mode check pins: pilot.ts's, as migration.ts records it (start only)
        let holderWant: any = null
        if (intent === 'start') {
            const h = JSON.parse(fs.readFileSync(path.join(DOCS, 'discount-pilot.json'), 'utf8')).simulations?.holder
            holderWant = h?.address ? { address: h.address, source: h.source, requested: h.requested !== undefined ? h.requested : h.source === 'PILOT_HOLDER' ? h.address : null } : 'missing from discount-pilot.json'
        }
        // migration.ts's pin rule: a PILOT_HOLDER in this run's environment must be the pin pilot.ts ran with, or its holder
        const pinNow = runEnv(intent).PILOT_HOLDER
        if (intent === 'start' && pinNow && typeof holderWant === 'object' && pinNow !== holderWant.requested && pinNow !== holderWant.address) fail(`PILOT_HOLDER is ${pinNow}, but discount-pilot.json was generated for ${holderWant.address}${holderWant.requested ? ` (PILOT_HOLDER ${holderWant.requested})` : ' (no PILOT_HOLDER)'}: the packet's full-mode checks would pin a holder the evidence does not use; re-run pilot.ts with the same PILOT_HOLDER`)
        if (!same(batch.state.evidenceHolder ?? null, holderWant)) fail(`safe-tx-batch.json records evidence holder ${JSON.stringify(batch.state.evidenceHolder ?? null)}, but discount-pilot.json gives ${JSON.stringify(holderWant)}: the packet's checks would pin the wrong holder; regenerate with migration.ts`)
        // migration.ts refuses a foreign override outside a stop: the ON files and gates assume 0x0 or the pilot's
        if (foreignLive.length) fail(`pilot pools ${foreignLive.map(p => `${p} (override ${liveOverride[p]})`).join(', ')} carry a foreign override (neither 0x0 nor TieredDiscount #2): a ${intent} batch assumes none; investigate, or regenerate with PILOT_INTENT=stop`)
        // the canary the packet reports (and whose check.ts canary gate it prints), from the Safe's own ExecutionSuccess logs
        const snapshot = JSON.parse(fs.readFileSync(path.join(DOCS, 'state-snapshot.json'), 'utf8'))
        const updates = await tableUpdates(SAFE, nonce, await executedSafeTxHashes(SAFE, safeCreatedBlock(snapshot, SAFE), head))
        const canaryLive = updates.length ? { done: true, ...updates[0] } : { done: false }
        if (!same(batch.state.canary, canaryLive)) fail(`safe-tx-batch.json records the canary as ${JSON.stringify(batch.state.canary)}, live ${JSON.stringify(canaryLive)}: regenerate with migration.ts`)
        // migration.ts's drift rule: TieredDiscount #2 must hold the table the Safe's last update set (table A before any)
        const lastUpdate = updates[updates.length - 1]
        const tableExpected = lastUpdate?.table ?? 'A'
        if (liveTable !== tableExpected) fail(lastUpdate ? `the Safe's last table update (nonce ${lastUpdate.nonce}) set table ${lastUpdate.table}, but TieredDiscount #2 holds ${liveTable ? `table ${liveTable}` : 'neither pinned table'}: someone else changed it; investigate before generating` : `TieredDiscount #2 holds ${liveTable ? `table ${liveTable}` : 'neither pinned table'} but the Safe never executed a table update: investigate before generating`)
        // the files this state requires, derived independently of migration.ts: before the canary 01 and
        // 01alt (only 01alt while anything routes through TieredDiscount #2); after a table-A canary, 01b
        // (start, nothing routing through it); with table B live, an ON file per selected pool still off (start)
        const required = requiredSafeFiles({ canaryLive, td2Refs, intent, liveTable, pools, onLive })
        if (!same(required, [...listed].sort())) fail(`the batch lists ${listed.join(', ') || 'no file'}, but this state (${intent}; canary ${canaryLive.done ? 'executed' : 'not executed'}; table ${liveTable ?? 'neither'}; ${td2Refs.length ? 'TieredDiscount #2 referenced' : 'TieredDiscount #2 unreferenced'}) requires ${required.join(', ') || 'no file'}: regenerate with migration.ts`)
    }
    const expectedAfter = expectedStateAfter({ intent, liveTable, onLive, batch, actions })
    for (const t of batch.safeTransactions) {
        const file = JSON.parse(fs.readFileSync(path.join(DOCS, t.file), 'utf8'))
        if (ethers.utils.keccak256(ethers.utils.toUtf8Bytes(JSON.stringify(file))) !== t.fileKeccak) fail(`${t.file} does not match its fileKeccak in safe-tx-batch.json`)
        if (file.to !== t.to || file.data !== t.data || file.functionName !== t.functionName) fail(`${t.file}: to/data/functionName differ from safe-tx-batch.json`)
        if (file.safeAddress !== SAFE || file.type !== 'contract' || file.version !== 1 || file.value !== '0' || file.nonce !== t.nonce) fail(`${t.file}: safeAddress/type/version/value/nonce not as expected`)
        for (const why of uiProblems(file)) fail(`${t.file}: ${why}`)
        // the file does exactly what its name says, derived independently of migration.ts's output
        const want = expectedSafeAction(t.file, pools)
        if (!want) fail(`${t.file}: not a file the plan generates for pools ${pools.join(',')}`)
        else {
            if (file.to !== want.to || file.data.toLowerCase() !== want.data.toLowerCase() || file.name !== want.name) fail(`${t.file}: does not do what its name says (expected ${want.name}: to ${want.to}, data ${want.data.slice(0, 10)}…)`)
            const allowed = intent === 'stop' ? ['off'] : intent === 'ownership' ? ['canary'] : ['canary', 'table', 'on']
            if (!allowed.includes(want.kind)) fail(`${t.file}: a ${want.kind} file in a PILOT_INTENT=${intent} batch`)
            if (want.kind === 'on' && liveOverride[want.pool!] !== ZERO) fail(`${t.file}: ON for ${want.pool}, which is not off now (override ${liveOverride[want.pool!]})`)
            if (want.kind === 'off' && intent === 'stop' && liveOverride[want.pool!] !== PILOT_DISCOUNT) fail(`${t.file}: stop OFF for ${want.pool}, which is not on now (override ${liveOverride[want.pool!]})`)
            if (want.kind === 'off' && intent === 'stop' && ofmOwner !== SAFE) fail(`${t.file}: the OverridableFeeManager is owned by ${ofmOwner}, not the Safe, so the Safe cannot execute this OFF; ${ofmOwner} must send setFeeManagerOverride(${want.pool}, ${ZERO})`)
            // start and ownership batches fail once on the default above; a stop checks it per OFF file
            if (want.kind === 'off' && intent === 'stop' && ofmDefault !== ADDR.noDiscount) fail(`${t.file}: OFM.defaultFeeManager() is ${ofmDefault}, not NoDiscount: an override cleared by OFF falls back to it, so the pilot cannot be switched off (setDefaultFeeManager(${ADDR.noDiscount}) first)`)
            if (!same(t.stateAfter, expectedAfter[t.file])) fail(`${t.file}: records stateAfter ${JSON.stringify(t.stateAfter)}, but the state after it is ${JSON.stringify(expectedAfter[t.file])} (derived from live state): its "Check after it executes" would assert the wrong state`)
            if (writesInfo(want) && liveTable !== 'A') fail(`${t.file}: TieredDiscount #2 holds ${liveTable ? `table ${liveTable}` : 'neither pinned table'}, not table A, which every updateInfo file is generated from${want.table === 'A' ? ' (the "no-op" would change the tiers)' : ''}: regenerate with migration.ts`)
            if (setsB(want) && td2Refs.length) fail(`${t.file}: sets table B, but TieredDiscount #2 is referenced by ${td2Refs.join(', ')} (table B would change those fees)`)
            if (want.kind === 'on') {
                // ON only while table B is live: a file queued behind 01/01b would run under table A if 01alt or any other transaction took that nonce
                if (liveTable !== 'B') fail(`${t.file}: ON needs table B live (the approved pilot runs under table B, and an ON queued behind a table-B file could run under table A), but TieredDiscount #2 holds ${liveTable ?? 'neither pinned table'}`)
            }
        }
        // the inner call must be refused from an unrelated address by onlyOwner itself
        const fromStranger = await simulate(STRANGER, file.to, file.data)
        if (!refusedNotOwner(fromStranger, STRANGER)) fail(`${t.file}: from an unrelated address the inner call ${fromStranger.ok ? 'succeeds' : `reverts with "${fromStranger.reason ?? fromStranger.error}"`}, not onlyOwner's refusal`)
        // one simulation: it reads safeTxHash from the Safe, recomputes it off chain (EIP-712), and runs the signing path
        const exec = await simulateSafeExec(spec, file.to, file.data, file.nonce, true, nonce)
        if (exec.safeTxHash !== t.safeTxHash) fail(`${t.file}: safeTxHash ${t.safeTxHash} != live getTransactionHash ${exec.safeTxHash}`)
        if (!exec.safeTxHashMatchesLocalEip712) fail(`${t.file}: off-chain EIP-712 hash differs from the Safe's getTransactionHash`)
        if (!exec.uiExecutable) fail(`${t.file}: ${exec.uiProblem}`)
        if (!exec.withoutApprovalRevertsGS025) fail(`${t.file}: with no approvals execTransaction must revert with GS025, got ${exec.withoutApprovalReason}`)
        if (!exec.ok) fail(`${t.file}: approveHash + execTransaction simulation failed: ${JSON.stringify(exec)}`)
        // what PACKET.md shows for this file (approvals, executor, gas minimum and limit) must be this simulation's result
        if (!same(t.simulated?.approveAndExecute, exec)) {
            // an owner's "Sign On-Chain" since generation changes only the approval fields (and possibly the
            // simulated executor): expected mid-signing; regenerating gives the same nonce and safeTxHash
            const rec = t.simulated?.approveAndExecute ?? {}
            const changed = Object.keys({ ...rec, ...exec }).filter(k => !same(rec[k], (exec as any)[k]))
            const approvalOnly = changed.every(k => ['existingApprovals', 'approvalsStillNeeded', 'approvers', 'approveHash', 'executor'].includes(k))
            fail(approvalOnly && exec.safeTxHash === t.safeTxHash
                ? `${t.file}: approvals changed since generation (${changed.join(', ')}; now ${exec.existingApprovals.length} on chain, ${exec.approvalsStillNeeded} still needed): expected once an owner has signed; regenerate (same nonce and safeTxHash ${exec.safeTxHash}) so the packet shows the current approvals`
                : `${t.file}: safe-tx-batch.json shows the signing path as ${JSON.stringify(t.simulated?.approveAndExecute)}, but it simulates as ${JSON.stringify(exec)}: regenerate with migration.ts`)
        }
        if (t.simulated?.innerCallFromSafe?.ok !== true || t.simulated?.innerCallFromUnrelatedAddressRefusedNotOwner !== true) fail(`${t.file}: safe-tx-batch.json does not record the inner call succeeding from the Safe and refused from an unrelated address`)
        out.push({ file: t.file, nonce: file.nonce, safeTxHash: exec.safeTxHash, approveAndExecute: exec })
    }
    // every file was simulated at the nonce read once above: it must not have moved during the run
    const nonceAfter = Number(await must(SAFE, ABI.safe, 'nonce'))
    if (nonceAfter !== nonce) fail(`the Safe nonce moved from ${nonce} to ${nonceAfter} during this audit: re-run it`)
    okIfClean(() => `${listed.length} VinuSafe files (PILOT_INTENT=${intent}): exactly the set this state requires (${intent === 'stop' ? 'OFF for the selected pools on now' : 'derived from the live canary history, table, TieredDiscount #2 references and overrides'}), in nonce order from live nonce ${nonce}; each does what its name says for pools ${pools.map(p => p.slice(0, 8)).join(', ')}; functionName and inputInfo match the calldata; safeTxHash read from the Safe and recomputed off chain (EIP-712); signing path simulated from the owners (UI executor, GS025 without approvals), with the gas limit measured at the live nonce; unrelated address refused; OFM default ${ofmDefault === ADDR.noDiscount ? 'NoDiscount' : ofmDefault}; ${needTd2 ? `table ${liveTable ?? 'neither'} live` : 'TieredDiscount #2 not read (no file depends on it)'}${needTd2 ? `; token ${liveToken === ADDR.VINU ? 'VINU' : liveToken}${actions.some(writesInfo) ? ', table A before every updateInfo' : ''}${actions.some((a: any) => a?.kind === 'on') ? ', table B live for every ON' : ''}` : ''}; the Safe shown (threshold, owners, nonce), the command environment, ${intent === 'stop' ? '' : 'the canary, the evidence holder, '}each file's recorded signing path and gas, the recorded pilot state and every stateAfter match this run and live state${intent === 'stop' ? ` (foreign overrides: ${foreignLive.length ? foreignLive.join(', ') : 'none'})` : ''}${actions.some(setsB) ? '; nothing else routes through TieredDiscount #2' : ''}${intent === 'stop' ? '; OFF exactly for the selected pools on now' : ''}`)
    return { files: out, ignored: IGNORED_FILES, poolScanBlock }
}

/**
 * The anchors GitHub gives a Markdown text's headings: lower case, punctuation dropped, spaces as "-", repeats numbered.
 * When unsure it leaves an anchor out, so a link to it is refused. It reads only plain documents: no front matter, no line
 * that starts with HTML, and only closed fenced code blocks whose opening fence is not indented. Any other document gives no
 * anchors, and a heading with brackets, HTML, an entity, an :emoji:, _emphasis_, a backslash or `code with spaces` gives none.
 */
function headingAnchors(md: string) {
    const anchors = new Set<string>()
    if (/^---|[\uFEFF\u2028\u2029]/.test(md)) return anchors // front matter, or a character that moves the line starts
    const text = md.replace(/^((`|~)\2{2,})(?!\2|.*`).*\n(?:[^]*?\n)?? {0,3}\1\2*[ \t]*$/gm, '') // without its code blocks
    if (/^[ \t]*(?:```|~~~|<)/m.test(text)) return anchors // another code block or HTML: it may hide a heading
    for (const [, heading] of text.matchAll(/^#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/gm)) {
        if (/[<[\]]|&#?\w+;|:[\w+-]+:|(?<!\w)_|_(?!\w)/.test(heading)) continue
        if (!/^(?:[^`\\]|`[^\s`\\]+`)*$/.test(heading)) continue
        const base = heading.toLowerCase().replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\- ]/gu, '').replace(/ /g, '-')
        let anchor = base
        for (let i = 1; anchors.has(anchor); i++) anchor = `${base}-${i}`
        anchors.add(anchor)
    }
    return anchors
}

export function auditLinks() {
    const okIfClean = startPart()
    const links: any[] = []
    for (const f of MD_FILES) {
        fs.readFileSync(path.join(DOCS, f), 'utf8').split('\n').forEach((line, n) => {
            for (const m of line.matchAll(/\]\([ \t]*([^)\s]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\)/g)) {
                if (/^[a-z]+:/i.test(m[1])) { links.push({ ref: `${f}:${n + 1}`, target: m[1], kind: 'external' }); continue }
                const [, target, anchor] = m[1].match(/^([^#]*)#?(.*)$/)!
                const file = target.startsWith('/') ? path.join(DOCS, '../..', target) : path.join(DOCS, target || f) // "/" is the repo root, as on GitHub
                const exists = target === 'audit.json' || (fs.existsSync(file) && // audit.json is this run's output
                    (!anchor || !/\.md$/i.test(file) || headingAnchors(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).has(anchor)))
                if (!exists) fail(`${f}:${n + 1}: link ${m[1]} does not resolve${anchor ? ' (or its heading is not plain Markdown: see headingAnchors)' : ''}`)
                links.push({ ref: `${f}:${n + 1}`, target: m[1], exists })
            }
        })
    }
    okIfClean(() => `${links.length} Markdown links checked, none broken`)
    return links
}

async function main() {
    await assertChain()
    const block = await provider.getBlockNumber()
    const intent = JSON.parse(fs.readFileSync(path.join(DOCS, 'safe-tx-batch.json'), 'utf8')).state?.intent
    if (!PILOT_INTENTS.includes(intent)) throw new Error(`safe-tx-batch.json records PILOT_INTENT=${intent}: not one of ${PILOT_INTENTS.join(', ')}`)
    if (process.env.PILOT_INTENT && !PILOT_INTENTS.includes(process.env.PILOT_INTENT)) throw new Error(`PILOT_INTENT=${process.env.PILOT_INTENT}: not one of ${PILOT_INTENTS.join(', ')}`)
    // a stop batch reads no inventory: audit only its Safe files and the packet (see the header)
    const scoped = intent === 'stop'
    if (scoped) console.log('note PILOT_INTENT=stop: scoped audit (Safe files and PACKET.md); EOA steps, reference payloads, addresses and links are audited by the start/ownership packets')
    const eoaSteps = scoped ? null : await auditEoaSteps()
    const calldata = scoped ? null : await auditCalldata()
    const { addresses, shortened } = scoped ? { addresses: null, shortened: null } : await auditAddresses()
    const safeFiles = await auditSafeFiles(block)
    const links = scoped ? null : auditLinks()
    const packet = fs.readFileSync(path.join(DOCS, 'PACKET.md'), 'utf8').replace(/\r\n/g, '\n')
    // signers compare the VinuSafe UI against PACKET.md: it must be exactly what packet.ts renders from these files
    let rendered: string | null = null
    try { rendered = renderPacket() } catch (e: any) { fail(`packet.ts cannot render the packet from these files: ${e.message}`) }
    if (rendered !== null) {
        if (rendered === packet) ok('PACKET.md is exactly what packet.ts renders from the files audited here')
        else {
            const a = packet.split('\n'), b = rendered.split('\n')
            const i = a.findIndex((l, k) => l !== b[k])
            fail(`PACKET.md differs from what packet.ts renders from these files (first at line ${(i === -1 ? Math.min(a.length, b.length) : i) + 1}): run packet.ts`)
        }
    }
    const failedRows = packet.split('\n').map((l, i) => [l, i + 1] as [string, number]).filter(([l]) => l.includes('**FAILED**'))
    for (const [, n] of failedRows) fail(`PACKET.md:${n}: renders a **FAILED** result`)
    if (!failedRows.length) ok('PACKET.md renders no **FAILED** result')
    writeJson('docs/owner-actions/audit.json', { generatedBy: 'scripts/owner-actions/audit.ts', chainId: CHAIN_ID, block, targetSafe: SAFE, intent, scope: scoped ? 'stop: Safe files and PACKET.md' : 'full', failures, eoaSteps, calldata, safeFiles, addresses, shortened, links })
    console.log(failures ? `${failures} failure(s)` : 'all checks passed')
    process.exit(failures ? 1 : 0)
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1) })
