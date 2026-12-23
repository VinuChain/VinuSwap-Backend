// Read-only audit of every payload and reference in docs/owner-actions.
//
//   npx ts-node --transpile-only scripts/owner-actions/audit.ts
//
// 1. Calldata: every `data` hex string in the owner-action JSON files is decoded
//    against the known ABIs, re-encoded (must be byte-identical), checked against
//    its VinuSafe `inputInfo`/`functionName` where present, and simulated with
//    eth_call:
//      - from the target contract's current owner() (the deployer EOA today);
//      - from the target Safe, with the Ownable owner slot (slot 0) overridden to
//        the Safe, for every action the Safe sends after the migration;
//      - for each transfer still pending: with the owner slot set to the Safe,
//        owner() reads the Safe, the Safe passes onlyOwner and the EOA is refused;
//      - from an unrelated address, which must revert with a contract revert (proves
//        the call is owner-gated; an RPC failure aborts the audit instead).
//    Each payload must also be the exact action the plan allows on that target:
//    transferOwnership(Safe) only on the inventory's contracts; setFeeManagerOverride
//    only on the OverridableFeeManager, for an approved pilot pool (ON needs liquidity);
//    updateInfo only on TieredDiscount #2, with exactly pinned table A or B.
// 2. Addresses: every full address in the Markdown docs is checksum-checked and
//    classified live (contract / EOA / unused); every shortened 0xabcd…1234 form
//    must match exactly one full address the docs name.
// 3. Links: every relative Markdown link must resolve to a file or directory.
//
// Writes docs/owner-actions/audit.json. Exit code 1 on any failure.
import { ethers } from 'ethers'
import * as fs from 'fs'
import * as path from 'path'
import { ABI, ADDR, assertChain, call, mapLimit, must, pad32, provider, simulate, writeJson } from './lib'
import { APPROVED_PILOT_POOLS, PILOT_DISCOUNT, whichTable, ZERO } from './pilot-constants'
import { MIGRATED, ROLE } from './plan-constants'
import { safeTxHash, safeTxHashLocal, simulateSafeExec, targetSafe } from './safe-constants'

const DOCS = path.join(__dirname, '../../docs/owner-actions')
const SAFE = targetSafe().address
const STRANGER = '0x000000000000000000000000000000000000dEaD'
const PAYLOAD_FILES = ['safe-tx-batch.json', 'discount-pilot.json', 'migration-inventory.json',
    ...fs.readdirSync(path.join(DOCS, 'vinusafe')).filter(f => f.endsWith('.json')).map(f => `vinusafe/${f}`)]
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
    if (!r.ok) return { ok: false, error: r.error }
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
        if (p.inputInfo) {
            if (p.functionName !== d.signature) fail(`${label}: functionName ${p.functionName} != decoded ${d.signature}`)
            d.args.forEach((arg, k) => {
                const ii = p.inputInfo![k]
                const v = ii && (ii.type.endsWith('[]') ? JSON.parse(ii.value) : ii.value)
                if (!ii || ii.type !== arg.type || JSON.stringify(norm(v)) !== JSON.stringify(arg.value)) fail(`${label}: inputInfo[${k}] does not match decoded ${arg.name}`)
            })
        }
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
        if (d.signature !== 'transferOwnership(address)') {
            if (!(await ownerReadsSafeWithOverride())) fail(`${label}: owner slot override did not take (owner() is ${owner})`)
            fromSafe = await sim(SAFE, p.to, p.data, SAFE)
            if (!fromSafe.ok) fail(`${label}: reverts from the Safe after migration: ${fromSafe.error}`)
            if (d.signature === 'setFeeManagerOverride(address,address)' && d.args[1].value !== ZERO && BigInt((await must(d.args[0].value, ABI.pool, 'liquidity')).toString()) === 0n) fail(`${label}: pilot ON for pool ${d.args[0].value}, which has no liquidity`)
        } else if (!inventoryOnly && owner === ADDR.deployer) {
            // Part 1 columns (b)-(d): after the transfer the Safe owns it, passes onlyOwner, and the EOA is refused
            afterTransfer = { ownerReadsSafe: await ownerReadsSafeWithOverride(), safePassesOnlyOwner: await sim(SAFE, p.to, p.data, SAFE), eoaRefused: await sim(ADDR.deployer, p.to, p.data, SAFE) }
            if (!afterTransfer.ownerReadsSafe || !afterTransfer.safePassesOnlyOwner.ok || afterTransfer.eoaRefused.ok) fail(`${label}: post-transfer simulations failed: ${JSON.stringify(afterTransfer)}`)
        }
        const fromStranger = await sim(STRANGER, p.to, p.data)
        if (fromStranger.ok) fail(`${label}: succeeds from an unrelated address, so it is not owner-gated`)
        const okAll = fromOwner.ok && (fromSafe === null || fromSafe.ok) && !fromStranger.ok && !why && d.canonical
        if (okAll) ok(`${d.signature} on ${p.to}${inventoryOnly ? ' (inventory only: another product, not in this packet)' : ''}: decodes, canonical, intent ok; owner ${owner === ADDR.deployer ? 'EOA' : owner} ok${fromSafe ? ', Safe ok' : ''}${afterTransfer ? ', after transfer: owner()=Safe, Safe passes, EOA refused' : ''}, stranger reverts (${p.sources.length} source${p.sources.length > 1 ? 's' : ''})`)
        out.push({ to: p.to, data: p.data, sources: p.sources, decoded: d, inventoryOnly, currentOwner: owner, simulations: { fromCurrentOwner: fromOwner, fromSafeAfterMigration: fromSafe, afterTransfer, fromUnrelatedAddress: fromStranger } })
    }
    return out
}

async function auditAddresses() {
    const full = new Map<string, Set<string>>() // lower → "file:line" refs
    const short: { text: string; ref: string }[] = []
    const known = new Set<string>()
    // Shortened forms may name an address or a 32-byte hash (init-code hashes in verification.md).
    for (const f of [...PAYLOAD_FILES, 'state-snapshot.json', 'verification/results.json']) for (const m of fs.readFileSync(path.join(DOCS, f), 'utf8').matchAll(/0x(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?![0-9a-fA-F])/g)) known.add(m[0].toLowerCase())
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

async function auditSafeFiles() {
    const batch = JSON.parse(fs.readFileSync(path.join(DOCS, 'safe-tx-batch.json'), 'utf8'))
    const files = fs.readdirSync(path.join(DOCS, 'vinusafe')).filter(f => f.endsWith('.json'))
    const nonce = Number(await must(SAFE, ABI.safe, 'nonce'))
    const out: any[] = []
    if (batch.targetSafe.address !== SAFE) fail(`safe-tx-batch.json targets ${batch.targetSafe.address}, not ${SAFE}`)
    if (files.length !== batch.safeTransactions.length) fail(`vinusafe/ has ${files.length} files, safe-tx-batch.json lists ${batch.safeTransactions.length}`)
    const nonces = [...new Set(batch.safeTransactions.map((t: any) => t.nonce))].sort((a: any, b: any) => a - b) as number[]
    if (nonces.some((n, i) => n !== nonce + i)) fail(`Safe file nonces ${nonces.join(',')} are not consecutive from the live Safe nonce ${nonce} (regenerate with migration.ts)`)
    for (const t of batch.safeTransactions) {
        const file = JSON.parse(fs.readFileSync(path.join(DOCS, t.file), 'utf8'))
        if (ethers.utils.keccak256(ethers.utils.toUtf8Bytes(JSON.stringify(file))) !== t.fileKeccak) fail(`${t.file} does not match its fileKeccak in safe-tx-batch.json`)
        if (file.to !== t.to || file.data !== t.data || file.functionName !== t.functionName) fail(`${t.file}: to/data/functionName differ from safe-tx-batch.json`)
        if (file.safeAddress !== SAFE || file.type !== 'contract' || file.version !== 1 || file.value !== '0' || file.nonce !== t.nonce) fail(`${t.file}: safeAddress/type/version/value/nonce not as expected`)
        const hash = await safeTxHash(SAFE, file.to, file.data, file.nonce)
        if (hash !== t.safeTxHash) fail(`${t.file}: safeTxHash ${t.safeTxHash} != live getTransactionHash ${hash}`)
        // independent corroboration: the EIP-712 SafeTx hash computed off chain
        if (safeTxHashLocal(SAFE, file.to, file.data, file.nonce).toLowerCase() !== hash.toLowerCase()) fail(`${t.file}: off-chain EIP-712 hash differs from the Safe's getTransactionHash`)
        // full signing path from the Safe's owners: approveHash, then execTransaction (target owner slot = Safe)
        const exec = await simulateSafeExec(targetSafe(), file.to, file.data, file.nonce, true)
        if (!exec.ok) fail(`${t.file}: approveHash + execTransaction simulation failed: ${JSON.stringify(exec)}`)
        out.push({ file: t.file, nonce: file.nonce, safeTxHash: hash, approveAndExecute: exec })
    }
    ok(`${files.length} VinuSafe files match safe-tx-batch.json; nonces ${nonces.join(',')} from live nonce ${nonce}; safeTxHash read from the Safe and recomputed off chain (EIP-712), and approveHash + execTransaction simulated from its owners for each`)
    return out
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
    const calldata = await auditCalldata()
    const { addresses, shortened } = await auditAddresses()
    const safeFiles = await auditSafeFiles()
    const links = auditLinks()
    writeJson('docs/owner-actions/audit.json', { generatedBy: 'scripts/owner-actions/audit.ts', chainId: 207, block, targetSafe: SAFE, failures, calldata, safeFiles, addresses, shortened, links })
    console.log(failures ? `${failures} failure(s)` : 'all checks passed')
    process.exit(failures ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
