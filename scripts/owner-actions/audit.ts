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
//    deployer, value 0.
// 1b. VinuSafe files: exactly the generated set listed in safe-tx-batch.json, in nonce
//    order from the live Safe nonce (only the 01/01alt canary pair shares a nonce); each
//    file does exactly what its name says (plan-constants expectedSafeAction: target,
//    calldata, UI name, the table or pool state it leaves), for the batch's pool selection,
//    which must be this run's, and only actions its PILOT_INTENT allows (stop: OFF for a pool
//    that is on; ownership: the canary); each file's functionName and inputInfo (count,
//    names, types, values) match its calldata; safeTxHash read from the Safe and recomputed
//    off chain; the signing path simulated, including a VinuSafe UI executor.
// 2. Addresses: every full address in the Markdown docs is checksum-checked and
//    classified live (contract / EOA / unused); every shortened 0xabcd…1234 form
//    must match exactly one full address from a pinned source (the docs, the
//    generated packet files, the snapshot without its rolling 90-day trader sample),
//    so a later survey can never make an old reference unresolvable.
// 3. Links: every relative Markdown link must resolve to a file or directory.
// 4. PACKET.md: renders no **FAILED** result.
//
// Writes docs/owner-actions/audit.json. Exit code 1 on any failure.
import { ethers } from 'ethers'
import * as fs from 'fs'
import * as path from 'path'
import { ABI, ADDR, assertChain, call, mapLimit, must, NOT_OWNER, pad32, provider, refusedNotOwner, simulate, writeJson } from './lib'
import { APPROVED_PILOT_POOLS, pilotPrerequisite, PILOT_DISCOUNT, PILOT_POOLS, whichTable, ZERO } from './pilot-constants'
import { expectedSafeAction, gasAllowance, isGeneratedSafeFile, MIGRATED, MIGRATION_ORDER, ROLE } from './plan-constants'
import { simulateSafeExec, targetSafe } from './safe-constants'

const DOCS = path.join(__dirname, '../../docs/owner-actions')
const SAFE = targetSafe().address
const STRANGER = '0x000000000000000000000000000000000000dEaD'
const VINUSAFE_JSON = fs.readdirSync(path.join(DOCS, 'vinusafe')).filter(f => f.endsWith('.json'))
const SAFE_FILES = VINUSAFE_JSON.filter(isGeneratedSafeFile).map(f => `vinusafe/${f}`)
const IGNORED_FILES = VINUSAFE_JSON.filter(f => !isGeneratedSafeFile(f)).map(f => `vinusafe/${f}`) // not generated, not part of the packet
const PAYLOAD_FILES = ['safe-tx-batch.json', 'discount-pilot.json', 'migration-inventory.json', ...SAFE_FILES]
const MD_FILES = fs.readdirSync(DOCS).filter(f => f.endsWith('.md'))
// Addresses the docs name precisely because they are empty on chain 207 (canonical Safe deployments).
const EXPECTED_EMPTY = new Set(Object.values(JSON.parse(fs.readFileSync(path.join(DOCS, 'state-snapshot.json'), 'utf8')).safeInfrastructure.canonicalAddressesCodeSize).map((c: any) => c.address.toLowerCase()))

let failures = 0
const fail = (msg: string) => { failures++; console.log(`FAIL ${msg}`) }
const ok = (msg: string) => console.log(`ok   ${msg}`)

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

type Payload = { to: string; data: string; sources: string[]; inputInfo?: any[]; functionName?: string }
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
            if (node.inputInfo) { p.inputInfo = node.inputInfo; p.functionName = node.functionName }
            byKey.set(key, p)
        }
        for (const [k, v] of Object.entries(node)) walk(v, `${where}.${k}`, t, file)
    }
    for (const f of PAYLOAD_FILES) walk(JSON.parse(fs.readFileSync(path.join(DOCS, f), 'utf8')), '', undefined, f)
    return [...byKey.values()]
}

const ownerSlot = (to: string, who: string) => ({ [to]: { stateDiff: { [pad32('0x0')]: pad32(who) } } })
async function sim(from: string, to: string, data: string, override?: string) {
    const r = await simulate(from, to, data, override ? ownerSlot(to, override) : {}) // transport failures throw
    if (!r.ok) return { ok: false, error: r.error, reason: r.reason }
    const gas = override ? null : parseInt(await provider.send('eth_estimateGas', [{ from, to, data }]), 16)
    return { ok: true, gas }
}


async function auditCalldata() {
    const payloads = collect()
    const out: any[] = []
    for (const p of payloads) {
        const label = `${p.sources[0]} → ${p.to}`
        const d = decode(p.data)
        if (!d) { fail(`${label}: calldata does not decode against any known ABI`); out.push({ ...p, decoded: null }); continue }
        if (!d.canonical) fail(`${label}: calldata is not the canonical ABI encoding of ${d.signature}`)
        const why = intent(p.to, d.signature, d.args)
        if (why) fail(`${label}: ${why}`)
        const owner: string | null = await call(p.to, ABI.ownable, 'owner')
        if (!owner) { fail(`${label}: target has no owner()`); continue }
        const fromOwner = await sim(owner, p.to, p.data)
        if (!fromOwner.ok) fail(`${label}: reverts from current owner ${owner}: ${fromOwner.error}`)
        let fromSafe: any = null
        let afterTransfer: any = null
        const ownerReadsSafeWithOverride = async () => {
            const r = await simulate(STRANGER, p.to, ABI.ownable.encodeFunctionData('owner'), ownerSlot(p.to, SAFE))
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
        const okAll = fromOwner.ok && (fromSafe === null || fromSafe.ok) && refusedNotOwner(fromStranger, STRANGER) && !why && d.canonical
        if (okAll) ok(`${d.signature} on ${p.to}${inventoryOnly ? ' (inventory only: another product, not in this packet)' : ''}: decodes, canonical, intent ok; owner ${owner === ADDR.deployer ? 'EOA' : owner} ok${fromSafe ? ', Safe ok' : ''}${afterTransfer ? ', after transfer: owner()=Safe, Safe passes, EOA refused' : ''}, stranger refused by onlyOwner (${p.sources.length} source${p.sources.length > 1 ? 's' : ''})`)
        out.push({ to: p.to, data: p.data, sources: p.sources, decoded: d, inventoryOnly, currentOwner: owner, simulations: { fromCurrentOwner: fromOwner, fromSafeAfterMigration: fromSafe, afterTransfer, fromUnrelatedAddress: fromStranger } })
    }
    return out
}

async function auditAddresses() {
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
        const kind = code !== '0x' ? 'contract' : parseInt(nonce, 16) > 0 || BigInt(bal) > 0n ? 'eoa' : 'unused'
        return { address: ethers.utils.getAddress(a), kind, codeBytes: (code.length - 2) / 2, nonce: parseInt(nonce, 16), refs: [...full.get(a)!] }
    })
    for (const a of addresses) {
        const empty = EXPECTED_EMPTY.has(a.address.toLowerCase())
        if (a.kind === 'unused' && !empty) fail(`${a.refs[0]}: ${a.address} has no code, nonce or balance on chain 207`)
        if (empty && a.kind === 'contract') fail(`${a.refs[0]}: ${a.address} is documented as empty but has code`)
    }
    const shortened = short.map(s => {
        const [, pre, suf] = s.text.match(/0x([0-9a-fA-F]+)…([0-9a-fA-F]+)/)!
        const matches = [...known].filter(k => k.slice(2).startsWith(pre.toLowerCase()) && k.endsWith(suf.toLowerCase()))
        if (matches.length !== 1) fail(`${s.ref}: ${s.text} matches ${matches.length} known full addresses or hashes`)
        return { ...s, resolves: matches.map(m => (m.length === 42 ? ethers.utils.getAddress(m) : m)) }
    })
    const shortBad = shortened.filter(s => s.resolves.length !== 1).length
    ok(`${addresses.length} full addresses checked (${addresses.filter(a => a.kind === 'contract').length} contracts, ${addresses.filter(a => a.kind === 'eoa').length} EOAs, ${addresses.filter(a => a.kind === 'unused').length} unused); ${shortened.length - shortBad}/${shortened.length} shortened forms resolve uniquely`)
    return { addresses, shortened }
}

/** The executable EOA steps: exactly MIGRATION_ORDER, in order, each transferOwnership(Safe) from the deployer, value 0. */
function auditEoaSteps() {
    const steps = JSON.parse(fs.readFileSync(path.join(DOCS, 'safe-tx-batch.json'), 'utf8')).eoaTransactions.steps
    const want = ABI.ofm.encodeFunctionData('transferOwnership', [SAFE]).toLowerCase()
    let bad = 0
    if (JSON.stringify(steps.map((x: any) => x.to)) !== JSON.stringify(MIGRATION_ORDER)) { bad++; fail(`safe-tx-batch.json EOA steps are not exactly MIGRATION_ORDER (${steps.length} steps vs ${MIGRATION_ORDER.length})`) }
    steps.forEach((x: any, i: number) => {
        if (x.step !== i + 1 || x.from !== ADDR.deployer || x.value !== '0' || String(x.data).toLowerCase() !== want) { bad++; fail(`EOA step ${i + 1} (${x.to}): step/from/value/data not step ${i + 1}, ${ADDR.deployer}, 0, transferOwnership(${SAFE})`) }
    })
    if (!bad) ok(`${steps.length} EOA steps are MIGRATION_ORDER in order, each transferOwnership(${SAFE}) from the deployer with value 0`)
    return { steps: steps.length, ok: !bad }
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
        if (!ii) return
        if (ii.name !== inp.name) out.push(`inputInfo[${k}].name ${ii.name} != ${inp.name}`)
        if (ii.type !== inp.type) out.push(`inputInfo[${k}].type ${ii.type} != ${inp.type}`)
        let v: any
        try { v = ii.type.endsWith('[]') ? JSON.parse(ii.value) : ii.value } catch { out.push(`inputInfo[${k}].value is not JSON`); return }
        if (JSON.stringify(norm(v)) !== JSON.stringify(d.args[k].value)) out.push(`inputInfo[${k}].value differs from the calldata`)
    })
    return out
}

async function auditSafeFiles() {
    const batch = JSON.parse(fs.readFileSync(path.join(DOCS, 'safe-tx-batch.json'), 'utf8'))
    const nonce = Number(await must(SAFE, ABI.safe, 'nonce'))
    const out: any[] = []
    if (batch.targetSafe.address !== SAFE) fail(`safe-tx-batch.json targets ${batch.targetSafe.address}, not ${SAFE}`)
    // the batch must be the one this run's selection and intent would generate (a failed regeneration leaves the old batch behind)
    const intent = batch.state.intent
    if (process.env.PILOT_INTENT && process.env.PILOT_INTENT !== intent) fail(`safe-tx-batch.json was generated with PILOT_INTENT=${intent}, this run expects ${process.env.PILOT_INTENT}: regenerate with migration.ts`)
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
    const liveOverride: Record<string, string> = {}
    for (const p of APPROVED_PILOT_POOLS) liveOverride[p] = await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [p])
    const ofmOwner = await must(ADDR.ofm, ABI.ofm, 'owner')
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
            const allowed = intent === 'stop' ? ['off'] : intent === 'ownership' ? ['canary'] : ['canary', 'table', 'on', 'off']
            if (!allowed.includes(want.kind)) fail(`${t.file}: a ${want.kind} file in a PILOT_INTENT=${intent} batch`)
            if (want.table && t.stateAfter?.table !== want.table) fail(`${t.file}: leaves table ${want.table}, but the batch records ${t.stateAfter?.table}`)
            if (want.pool && t.stateAfter?.on?.[want.pool] !== (want.kind === 'on')) fail(`${t.file}: switches ${want.pool} ${want.kind.toUpperCase()}, but the batch records it ${t.stateAfter?.on?.[want.pool] ? 'on' : 'off'} afterwards`)
            if (want.kind === 'on' && liveOverride[want.pool!] !== ZERO) fail(`${t.file}: ON for ${want.pool}, which is not off now (override ${liveOverride[want.pool!]})`)
            if (want.kind === 'off' && intent === 'stop' && liveOverride[want.pool!] !== PILOT_DISCOUNT) fail(`${t.file}: stop OFF for ${want.pool}, which is not on now (override ${liveOverride[want.pool!]})`)
            if (want.kind === 'off' && intent === 'stop' && ofmOwner !== SAFE) fail(`${t.file}: the OverridableFeeManager is owned by ${ofmOwner}, not the Safe, so the Safe cannot execute this OFF; ${ofmOwner} must send setFeeManagerOverride(${want.pool}, 0x0)`)
        }
        // one simulation: it reads safeTxHash from the Safe, recomputes it off chain (EIP-712), and runs the signing path
        const allowance = gasAllowance(file.to, file.data, p => liveOverride[p] ?? ZERO)
        const exec = await simulateSafeExec(targetSafe(), file.to, file.data, file.nonce, true, allowance.gas)
        if (exec.safeTxHash !== t.safeTxHash) fail(`${t.file}: safeTxHash ${t.safeTxHash} != live getTransactionHash ${exec.safeTxHash}`)
        if (!exec.safeTxHashMatchesLocalEip712) fail(`${t.file}: off-chain EIP-712 hash differs from the Safe's getTransactionHash`)
        if (!exec.uiExecutable) fail(`${t.file}: ${exec.uiProblem}`)
        if (!exec.withoutApprovalRevertsGS025) fail(`${t.file}: with no approvals execTransaction must revert with GS025, got ${exec.withoutApprovalReason}`)
        if (!exec.ok) fail(`${t.file}: approveHash + execTransaction simulation failed: ${JSON.stringify(exec)}`)
        out.push({ file: t.file, nonce: file.nonce, safeTxHash: exec.safeTxHash, gasAllowance: allowance, approveAndExecute: exec })
    }
    ok(`${listed.length} VinuSafe files (PILOT_INTENT=${intent}): exactly the generated set, in nonce order from live nonce ${nonce}; each does what its name says for pools ${pools.map(p => p.slice(0, 8)).join(', ')}; functionName and inputInfo match the calldata; safeTxHash read from the Safe and recomputed off chain (EIP-712); signing path simulated from the owners (UI executor, GS025 without approvals), with the gas limit measured at the live nonce`)
    return { files: out, ignored: IGNORED_FILES }
}

function auditLinks() {
    const links: any[] = []
    for (const f of MD_FILES) {
        fs.readFileSync(path.join(DOCS, f), 'utf8').split('\n').forEach((line, n) => {
            for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) {
                const target = m[1].split('#')[0]
                if (/^[a-z]+:/i.test(target) || !target) { links.push({ ref: `${f}:${n + 1}`, target: m[1], kind: 'external' }); continue }
                const exists = target === 'audit.json' || fs.existsSync(path.join(DOCS, target)) // audit.json is this run's output
                if (!exists) fail(`${f}:${n + 1}: link ${m[1]} does not resolve`)
                links.push({ ref: `${f}:${n + 1}`, target: m[1], exists })
            }
        })
    }
    ok(`${links.length} Markdown links checked, ${links.filter(l => l.exists === false).length} broken`)
    return links
}

async function main() {
    await assertChain()
    const block = await provider.getBlockNumber()
    const eoaSteps = auditEoaSteps()
    const calldata = await auditCalldata()
    const { addresses, shortened } = await auditAddresses()
    const safeFiles = await auditSafeFiles()
    const links = auditLinks()
    const packet = fs.readFileSync(path.join(DOCS, 'PACKET.md'), 'utf8')
    const failedRows = packet.split('\n').map((l, i) => [l, i + 1] as [string, number]).filter(([l]) => l.includes('**FAILED**'))
    for (const [, n] of failedRows) fail(`PACKET.md:${n}: renders a **FAILED** result`)
    if (!failedRows.length) ok('PACKET.md renders no **FAILED** result')
    writeJson('docs/owner-actions/audit.json', { generatedBy: 'scripts/owner-actions/audit.ts', chainId: 207, block, targetSafe: SAFE, failures, eoaSteps, calldata, safeFiles, addresses, shortened, links })
    console.log(failures ? `${failures} failure(s)` : 'all checks passed')
    process.exit(failures ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
