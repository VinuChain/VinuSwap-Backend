// Renders docs/owner-actions/PACKET.md, the owner's packet (regenerated right before signing), from the
// files migration.ts wrote (safe-tx-batch.json, migration-inventory.json and
// vinusafe/*.json). Reads nothing from the chain itself; run audit.ts afterwards,
// which re-simulates every payload live and checks every address in this file.
// Every check it prints is the one for the state recorded at generation (ownership
// progress, canary, tier table, which pilot pools are on).
//
//   npx ts-node --transpile-only scripts/owner-actions/packet.ts
//
// render() is exported: audit.ts renders the packet in memory and requires PACKET.md to equal it.
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { ABI, ADDR } from './lib'

const DOCS = path.join(__dirname, '../../docs/owner-actions')
const batch = JSON.parse(fs.readFileSync(path.join(DOCS, 'safe-tx-batch.json'), 'utf8'))
// what the gate block's first command recomputes: a digest of the whole batch (normalized JSON, so line endings don't matter)
const BATCH_DIGEST = crypto.createHash('sha256').update(JSON.stringify(batch)).digest('hex')
// a stop reads no inventory: only start and ownership packets load it (render below)
const DECODERS = [ABI.ofm, ABI.tiered]
const RUN = 'npx ts-node --transpile-only scripts/owner-actions'
// The environment the packet was generated with (target Safe, pool subset, holder): every command
// the packet prints carries it, so following the packet in a fresh shell reproduces this selection.
const ENV: Record<string, string> = batch.state.env || {}
type Env = Record<string, string>
// Recorded values are normalized by migration.ts (checksummed, comma-separated, no spaces); quote
// them anyway, and refuse anything a single-quoted shell word could not carry.
const q = (v: string) => {
    if (/['\n\r]/.test(v)) throw new Error(`environment value ${JSON.stringify(v)} cannot be quoted safely`)
    return `'${v}'`
}
// Every check.ts command names its target Safe, so a TARGET_SAFE left in the shell from other work cannot
// redirect a gate (the approved Safe is otherwise implied by its absence), and its pool selection: a
// PILOT_POOLS left in the shell would otherwise be parsed (and could be refused) by gates that select no pool.
const GATE: Env = { ...(ENV.TARGET_SAFE ? {} : { TARGET_SAFE: batch.targetSafe.address }), ...(ENV.PILOT_POOLS ? {} : { PILOT_POOLS: '' }) }
const withGate = (cmd: string, extra: Env) => (cmd.startsWith('check.ts') ? { ...GATE, ...extra } : extra)
/** A command in Git Bash / POSIX form, with the recorded environment and `extra` as inline assignments. */
const sh = (cmd: string, extra: Env = {}) => [...Object.entries({ ...ENV, ...withGate(cmd, extra) }).map(([k, v]) => `${k}=${q(v)}`), `${RUN}/${cmd}`].join(' ')
/**
 * The same command for PowerShell. The recorded environment stays set for the session (it is the
 * packet's selection); per-command variables (`extra`, such as PILOT_INTENT or PILOT_ROUTING_ONLY) are
 * cleared in a `finally` (or set back to the recorded value), so they never leak into a later check, even
 * when the command cannot start. With `stop`, a failed command throws and ends the sequence.
 */
const pwsh = (cmd: string, extra0: Env = {}, stop = false) => {
    const extra = withGate(cmd, extra0)
    const parts = [...Object.entries({ ...ENV, ...extra }).map(([k, v]) => `$env:${k}=${q(v)};`), `${RUN}/${cmd}`]
    // per-command variables are cleared; one that narrows a recorded variable (a stop's PILOT_POOLS) gets the recorded value back
    const extras = Object.keys(extra).filter(k => !(k in ENV))
    const restored = Object.keys(extra).filter(k => k in ENV && extra[k] !== ENV[k])
    if (!extras.length && !restored.length && !stop) return parts.join(' ')
    // a command that cannot even start sets no exit code: reset it so the test sees $null (non-zero), never the previous 0
    const body = `$global:LASTEXITCODE=$null; ${parts.join(' ')}${stop ? `; if ($LASTEXITCODE -ne 0) { throw '${cmd.split(' ')[0]} failed: stop here' }` : ''}`
    const cleanup = [...extras.map(k => `$env:${k}=$null`), ...restored.map(k => `$env:${k}=${q(ENV[k])}`)]
    // the finally runs whether the command fails, throws or cannot start, so a per-command variable never stays set
    return cleanup.length ? `try { ${body} } finally { ${cleanup.join('; ')} }` : body
}

function decode(data: string) {
    for (const i of DECODERS) {
        try {
            const tx = i.parseTransaction({ data })
            const args = tx.functionFragment.inputs.map((p, k) => {
                const v = tx.args[k]
                const shown = Array.isArray(v) ? `[${v.map(x => x.toString()).join(', ')}]` : v.toString()
                return `${p.name} (${p.type}) = ${shown}`
            })
            return { signature: tx.signature, args }
        } catch { /* next */ }
    }
    throw new Error(`cannot decode ${data.slice(0, 10)}`)
}
// A recorded result must be a boolean: a missing or renamed field throws instead of rendering as a failure (or a pass).
const bool = (b: unknown): boolean => {
    if (typeof b !== 'boolean') throw new Error(`a recorded simulation result is ${JSON.stringify(b)}, not true/false: packet.ts and migration.ts disagree on a field name`)
    return b
}
const ok = (b: unknown) => (bool(b) ? 'ok' : '**FAILED**')
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`
const gas = (n: number) => n.toLocaleString('en-US')

/**
 * The exact pilot check for a state: uniform `pilot on|off <table>`, or `pilot mixed` with PILOT_EXPECT.
 * In a stop or ownership packet every pilot check carries PILOT_ROUTING_ONLY=yes: it requires the
 * overrides, the OFM default, the OFM fee of each pool expected off and the table (unless `any`),
 * and only reports TieredDiscount #2's fees, holders, liquidity and quotes, so nothing unrelated to
 * routing (a drained pool, a reverting quote) blocks a stop or an ownership step.
 * Returns [cmd, extraEnv].
 */
function pilotCheck(table: string, on: Record<string, boolean>): [string, Env] {
    // full mode (start) pins the evidence holder pilot.ts chose, so every check uses that one holder;
    // a fork-funded fallback is not pinned (check.ts finds that no live holder qualifies on its own).
    // Without a pin the holder variables are printed empty, so a PILOT_HOLDER or HOLDER left in the shell
    // cannot choose the holder (check.ts: a PILOT_HOLDER that is set, even to '', makes HOLDER ignored).
    const h = batch.state.evidenceHolder
    const pin: Env = ENV.PILOT_HOLDER ? {} : h && h.source !== 'fork-funded' && batch.state.intent === 'start' ? { PILOT_HOLDER: h.address } : { PILOT_HOLDER: '', HOLDER: '' }
    // the mode and the pool scope are always explicit, so a PILOT_ROUTING_ONLY or PILOT_POOLS left in the
    // shell cannot weaken a full-mode gate or narrow it (check.ts accepts only yes, no or unset)
    // PILOT_ACTIVATE is printed empty (withActivate sets it where a gate activates pools), so one left in the shell
    // cannot turn an ordinary check into an activation check
    let stopping: Env = { ...pin, PILOT_ROUTING_ONLY: batch.state.intent === 'start' ? 'no' : 'yes', PILOT_ACTIVATE: '' }
    // a stop gates only the pools it can switch: a pool with a foreign override (warned at generation)
    // gets no OFF file, and expecting 0x0 for it would block the other pool's OFF
    const foreign: string[] = batch.state.intent === 'stop' ? batch.state.foreignOverrides ?? [] : []
    if (foreign.length) {
        on = Object.fromEntries(Object.entries(on).filter(([p]) => !foreign.includes(p)))
        if (!Object.keys(on).length) throw new Error('pilotCheck: every selected pool has a foreign override; nothing to check')
    }
    const pools = Object.keys(on)
    stopping = { ...stopping, PILOT_POOLS: pools.join(',') }
    const vals = Object.values(on)
    if (vals.every(v => !v)) return [`check.ts pilot off ${table}`, stopping]
    if (vals.every(v => v)) return [`check.ts pilot on ${table}`, stopping]
    return [`check.ts pilot mixed ${table}`, { ...stopping, PILOT_EXPECT: pools.map(p => `${p}:${on[p] ? 'on' : 'off'}`).join(',') }]
}
const both = ([cmd, extra]: [string, Env]) => `\`${sh(cmd, extra)}\`<br>PowerShell: \`${pwsh(cmd, extra, true)}\``

/** The packet's Markdown for the files migration.ts wrote. Throws on anything it cannot render faithfully. */
export function render(): string {
    const safe = batch.targetSafe
    const st = batch.state
    const STOP = st.intent === 'stop'
    if (!['start', 'ownership', 'stop'].includes(st.intent)) throw new Error(`unknown PILOT_INTENT ${st.intent} in safe-tx-batch.json`)
    // a stop carries the steps over unread; tolerate a damaged carried record there (it is only reported)
    const steps: any[] = Array.isArray(batch.eoaTransactions?.steps) ? batch.eoaTransactions.steps.filter((s: any) => s && typeof s === 'object') : []
    if (!STOP && (!Array.isArray(batch.eoaTransactions?.steps) || steps.length !== batch.eoaTransactions.steps.length)) throw new Error('safe-tx-batch.json has a missing or malformed EOA step: regenerate with migration.ts')
    // a step is pending exactly when the EOA owned its contract at generation: a missing or contradicting flag would render a step as done.
    // A stop renders no steps (it only reports the carried count), so a damaged carried record never blocks it.
    const flagOk = (s: any) => Number.isInteger(s.step) && typeof s.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s.to) && typeof s.data === 'string' && typeof s.pending === 'boolean' && ['EOA', 'SAFE'].includes(s.ownerAtGeneration) && s.pending === (s.ownerAtGeneration === 'EOA')
    if (!STOP) for (const s of steps) if (!flagOk(s)) throw new Error(`EOA step ${JSON.stringify(s.step)}: malformed or contradicting record (step ${JSON.stringify(s.step)}, to ${JSON.stringify(s.to)}, data ${typeof s.data}, pending ${JSON.stringify(s.pending)}, ownerAtGeneration ${JSON.stringify(s.ownerAtGeneration)}): regenerate with migration.ts`)
    // complete only if every carried entry is a step object with a valid flag (a dropped entry makes the count unavailable)
    const rawSteps = batch.eoaTransactions?.steps
    const stepsComplete = Array.isArray(rawSteps) && steps.length === rawSteps.length && steps.every(flagOk)
    const pending = steps.filter((s: any) => s.pending)
    const inv = STOP ? null : JSON.parse(fs.readFileSync(path.join(DOCS, 'migration-inventory.json'), 'utf8'))
    const byAddr = inv ? Object.fromEntries(inv.inventory.map((e: any) => [e.address, e])) : {}
    const xfer = steps[0]?.data
    if (!STOP && !xfer) throw new Error('safe-tx-batch.json has no EOA steps: regenerate with migration.ts')
    // a stop run reads no inventory, so it records no ownership state
    const ownershipCheck = STOP ? 'progress' : st.ownership.eoa === steps.length ? 'pre' : st.ownership.safe === steps.length ? 'post' : 'progress'
    const threshold = safe.threshold
    const L: string[] = []
    L.push('# Owner packet')
    L.push('')
    L.push(`> **Sign only a packet regenerated right before signing.** Owner decision 2026-12-23: the ownership transfer and the pilot switch are signed at the final phase of the 100x transformation. This copy was generated at block ${batch.generatedAtBlock.toLocaleString('en-US')}, and its nonces, hashes and simulations go stale. Follow [README.md → Final-phase signing runbook](README.md#final-phase-signing-runbook).`)
    L.push('')
    L.push(`Generated by \`scripts/owner-actions/packet.ts\` from the files \`migration.ts\` wrote at block ${batch.generatedAtBlock.toLocaleString('en-US')} (chain ${batch.chainId}, \`PILOT_INTENT=${st.intent}\`). Nothing here has been signed or sent. Every simulation below is an \`eth_call\` against \`https://rpc.vinuchain.org\` from the address that will really send the transaction; ${STOP ? '`audit.ts` (scoped to a stop: the Safe files and this packet) re-runs every one of them live' : "`audit.ts` re-runs every one of them live (including Part 1's columns (b)–(d))"} and must pass before you sign (\`audit.json\`).`)
    L.push('')
    L.push(`**Target Safe: \`${safe.address}\`**, VinuSafe 1.4.1, ${threshold}-of-${safe.owners.length}, owners ${safe.owners.map((o: string) => `\`${o}\``).join(', ')}. Safe nonce at generation: ${safe.nonceAtGeneration}. Never use \`0x4bF24314202c196f663e39862455558909FCaC76\`: same owners, threshold 1.`)
    L.push('')
    if (safe.address !== '0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a') {
        L.push(`> **This packet targets \`${safe.address}\`, not the owner-approved VinuSafe \`0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a\`.** Sign it only if the owner approved this Safe.`)
        L.push('')
    }
    for (const w of st.warnings || []) { L.push(`> Warning at generation: ${w}`); L.push('') }
    // ON = TieredDiscount #2, OFF = 0x0 only. Only a stop records each override (and audit.ts checks it live), so only a
    // stop shows a foreign one as FOREIGN with its address; other batches fail the audit on a foreign override instead
    const pilotState = `pilot ${Object.entries(st.pilotOn).map(([p, v]) => { const ov = STOP ? st.overrides?.[p] : undefined; return `${short(p)} ${v ? 'ON' : ov && ov !== '0x0000000000000000000000000000000000000000' ? `FOREIGN (override \`${ov}\`)` : 'OFF'}` }).join(', ')}`
    if (STOP) L.push(`State at generation (a stop reads only the Safe, the OverridableFeeManager and the pilot overrides, never TieredDiscount #2): ${pilotState}; OverridableFeeManager owner \`${st.ofmOwner}\`, default \`${st.ofmDefault}\`.`)
    else L.push(`State at generation: ownership ${st.ownership.safe} of ${steps.length} moved to the Safe; canary ${st.canary.done ? `executed (table ${st.canary.table}, nonce ${st.canary.nonce})` : 'not yet executed'}; TieredDiscount #2 holds ${st.tieredDiscount2Table ? `table ${st.tieredDiscount2Table}` : 'neither pinned table'}; ${pilotState}.`)
    L.push('')
    // stop and ownership need no quote, liquidity or holder: pilot.ts is skipped; a stop also skips the survey
    const regen: [string, Env][] = [
        ...(STOP ? [] : [['survey.ts', {}] as [string, Env]]),
        ...(st.intent === 'start' ? [['pilot.ts', {}] as [string, Env]] : []),
        ['migration.ts', { PILOT_INTENT: st.intent }], ['packet.ts', {}], ['audit.ts', { PILOT_INTENT: st.intent }],
    ]
    // Files whose prerequisites can change between the audit and the execution get their own check before they
    // execute, and the gates carry the same requirement: a table-B updateInfo file (01, 01b) needs nothing routing
    // through TieredDiscount #2; an ON file needs its pool liquid, a qualifying holder and working pilot-on quotes.
    const isTableB = (t: any) => /\/(01-canary-|01b-)/.test(t.file)
    const genState = { table: st.tieredDiscount2Table ?? 'any', on: st.pilotOn }
    const beforeOf = (t: any): { table: string; on: Record<string, boolean> } => {
        const prev = batch.safeTransactions.filter((u: any) => u.nonce < t.nonce).sort((a: any, b: any) => b.nonce - a.nonce)[0]
        return prev ? prev.stateAfter : genState
    }
    const onPoolOf = (t: any) => {
        if (!/-pilot-on-/.test(t.file)) return null
        const before = beforeOf(t)
        const flipped = Object.keys(t.stateAfter.on).filter(p => t.stateAfter.on[p] && !before.on[p])
        if (flipped.length !== 1) throw new Error(`${t.file}: an ON file must switch exactly one pool on (stateAfter ${JSON.stringify(t.stateAfter)}, before ${JSON.stringify(before)})`)
        return flipped[0]
    }
    const withActivate = ([c, e]: [string, Env], pools: string[]): [string, Env] => (pools.length ? [c, { ...e, PILOT_ACTIVATE: pools.join(',') }] : [c, e])
    const strictPools: [string, Env] = ['check.ts pools', { PILOT_TD2_UNREFERENCED: 'yes' }]
    // the ordinary pools check prints the strict switch off, so one left in the shell cannot fail a running pilot pool
    const plainPools: [string, Env] = ['check.ts pools', { PILOT_TD2_UNREFERENCED: 'no' }]
    // every updateInfo file (01, 01alt, 01b) was built for table A with the VINU token, owned by the Safe
    const isUpdateInfo = (t: any) => /\/(01-canary-|01alt-canary-|01b-)/.test(t.file)
    const td2Check: [string, Env] = ['check.ts td2', {}]
    const activating = batch.safeTransactions.map(onPoolOf).filter((p: string | null): p is string => !!p)
    // a stop's only gate is routing: ownership, canary and pool-wide checks can fail for reasons OFF does not depend on
    const checks: [string, Env][] = STOP
        ? (Object.keys(st.pilotOn).some(p => !(st.foreignOverrides ?? []).includes(p)) ? [pilotCheck('any', st.pilotOn)] : [])
        : [[`check.ts ownership ${ownershipCheck}`, {}], ...(st.canary.done ? [['check.ts canary', {}] as [string, Env]] : []), batch.safeTransactions.some(isTableB) ? strictPools : plainPools, withActivate(pilotCheck(st.tieredDiscount2Table ?? 'any', st.pilotOn), activating)]
    L.push(`Before signing anything, regenerate and check (all read-only). ${Object.keys(ENV).length ? `The commands carry the environment this packet was generated with (${Object.keys(ENV).map(k => `\`${k}\``).join(', ')}); without it they would regenerate for a different Safe or pool selection, and \`migration.ts\` refuses that unless \`CONFIRM_SELECTION_CHANGE=yes\`.` : 'It was generated with no selection environment (the approved Safe and both pilot pools).'}`)
    L.push('')
    // The gates belong to the state this packet was generated from. Regenerating rewrites the batch, so the
    // gates come from the regenerated PACKET.md, in a second block whose first command confirms the batch on
    // disk is the one this packet was rendered from: gates copied from an older packet stop there.
    const guard = `node -e "process.exit(require('crypto').createHash('sha256').update(JSON.stringify(require('./docs/owner-actions/safe-tx-batch.json'))).digest('hex')==='${BATCH_DIGEST}'?0:1)"`
    L.push(`1. Regenerate and audit (one chain: a failure stops the rest). This rewrites \`PACKET.md\` for the current state.${checks.length ? '' : ' A stop with nothing to switch off has no gate: the regenerated packet says so.'}`)
    L.push('')
    L.push('Git Bash (or any POSIX shell):')
    L.push('')
    L.push('```bash')
    L.push(regen.map(([c, e]) => sh(c, e)).join(' && \\\n  '))
    L.push('```')
    L.push('')
    L.push('PowerShell (each line stops the sequence if its command fails; the `$env:` assignments stay set for the session, so open a new window before working on a different selection):')
    L.push('')
    // one script block: a throw ends the whole sequence (separate pasted statements would run on)
    L.push('```powershell')
    L.push('& {')
    L.push("  $ErrorActionPreference='Stop'")
    for (const [c, e] of regen) L.push(`  ${pwsh(c, e, true)}`)
    L.push('}')
    L.push('```')
    L.push('')
    if (checks.length) {
        L.push(`2. Open the regenerated \`PACKET.md\` and run its gates (this block, from the regenerated copy). The first command confirms \`safe-tx-batch.json\` is exactly the batch this packet was rendered from (SHA-256 of its JSON; generated at block ${Number(batch.generatedAtBlock).toLocaleString('en-US')}), so gates from any other packet stop at once. Every gate states every variable \`check.ts\` reads (target Safe, mode, pool scope, holder, activation, strict pools), so variables left in the shell cannot change what it checks.`)
        L.push('')
        L.push('```bash')
        L.push([guard, ...checks.map(([c, e]) => sh(c, e))].join(' && \\\n  '))
        L.push('```')
        L.push('')
        L.push('```powershell')
        L.push('& {')
        L.push("  $ErrorActionPreference='Stop'")
        L.push(`  $global:LASTEXITCODE=$null; ${guard}; if ($LASTEXITCODE -ne 0) { throw 'safe-tx-batch.json is not the batch this packet was rendered from: run the gates of the regenerated PACKET.md' }`)
        for (const [c, e] of checks) L.push(`  ${pwsh(c, e, true)}`)
        L.push('}')
        L.push('```')
        L.push('')
    }
    if (STOP) {
        L.push(`Informational only, not gates for a stop (they can fail for reasons OFF does not depend on): ${both(['check.ts ownership progress', {}])}, and ${both(plainPools)}.`)
        L.push('')
        const foreign: string[] = st.foreignOverrides ?? []
        if (foreign.length) {
            L.push(`The pilot checks in this packet leave out ${foreign.map(p => `\`${p}\` (override \`${st.overrides[p]}\`)`).join(', ')}: a foreign override, not the pilot's, so this stop does not switch it and does not expect 0x0 for it (see the warning above). Their \`PILOT_POOLS\` names only the pools this stop switches off.`)
            L.push('')
        }
    }
    L.push('If any value below changes after regenerating (nonce, hash, owner, pool), sign the regenerated packet, not this one.')
    L.push('')
    if (st.intent !== 'stop') {
        const stop: [string, Env][] = [['migration.ts', { PILOT_INTENT: 'stop' }], ['packet.ts', {}], ['audit.ts', { PILOT_INTENT: 'stop' }]]
        L.push('To stop the pilot, regenerate in stop mode: this packet carries no OFF file. A stop emits only the OFF transactions for the pools that are on, from the live nonce, and needs no liquidity, quote or holder (`survey.ts` and `pilot.ts` are skipped). The regenerated packet then prints its own checks.')
        L.push('')
        L.push(`- Git Bash: \`${stop.map(([c, e]) => sh(c, e)).join(' && ')}\``)
        L.push(`- PowerShell: \`${stop.map(([c, e]) => pwsh(c, e, true)).join('; ')}\``)
        L.push('')
    }
    L.push('## Part 1: ownership, sent by the deployer EOA')
    L.push('')
    if (st.intent === 'stop') {
        // a stop reads only what OFF needs; its inventory checks are warnings, so it carries no ownership steps
        L.push(`Not part of a stop packet (a stop reads no inventory; ${steps.length || (Array.isArray(rawSteps) && rawSteps.length) ? `the last ownership-reading run, at block ${(batch.eoaTransactions.carriedFromBlock ?? batch.generatedAtBlock).toLocaleString('en-US')}, ${stepsComplete ? `had ${pending.length} of ${steps.length} steps pending` : `recorded ${Array.isArray(rawSteps) ? rawSteps.length : 0} steps, some malformed or without a valid pending flag (the count is unavailable)`}` : 'no earlier batch recorded the steps'}). For the ownership steps, regenerate with \`PILOT_INTENT=ownership\` (${both(['migration.ts', { PILOT_INTENT: 'ownership' }])}, then \`packet.ts\` and ${both(['audit.ts', { PILOT_INTENT: 'ownership' }])}).`)
    } else if (!pending.length) {
        L.push(`Complete: all ${steps.length} contracts are owned by the Safe.`)
    } else {
        L.push(`From \`${ADDR.deployer}\` (the current owner of every pending contract below), value 0, one transaction per contract, in this order. Every step uses the same calldata:`)
        L.push('')
        L.push('```')
        L.push(xfer)
        L.push('```')
        L.push('')
        const d = decode(xfer)
        L.push(`Decoded: \`${d.signature}\` with ${d.args.map(a => `\`${a}\``).join(', ')}.`)
        L.push('')
        L.push('Simulations recorded per step in `migration-inventory.json` → `inventory[].transferOwnership`, and re-run by `audit.ts`: (a) `eth_call` from the EOA succeeds, with `eth_estimateGas`; (b) with the owner slot set to the Safe, `owner()` reads the Safe; (c) the Safe then passes `onlyOwner`; (d) the EOA is then refused.')
        L.push('')
        L.push('| Step | To | Contract | Gas | (a) from EOA | (b) owner() = Safe | (c) Safe passes | (d) EOA refused |')
        L.push('|---|---|---|---|---|---|---|---|')
        for (const s of steps) {
            const t = byAddr[s.to]?.transferOwnership
            if (!s.pending) {
                L.push(`| ${s.step} | \`${s.to}\` | ${s.contract} | done | already owned by the Safe | | | |`)
                continue
            }
            // a pending step must carry its simulations: rendering it as done would hide a step
            if (!t) throw new Error(`step ${s.step} (${s.to}) is pending but migration-inventory.json has no transferOwnership simulations for it: regenerate`)
            L.push(`| ${s.step} | \`${s.to}\` | ${s.contract} | ${gas(t.gasEstimate)} | ${ok(t.simulateFromEoa.ok)} | ${ok(t.ownerReadsSafeAfter)} | ${ok(t.simulateSafePassesOnlyOwnerAfter.ok)} | ${ok(!bool(t.simulateEoaRejectedAfter.ok))} |`)
        }
        L.push('')
        L.push(`Total for the pending steps: ${gas(inv.costs.pendingEoaGas)} gas, about ${inv.costs.pendingEoaCostVC} VC at ${(Number(inv.gasPriceWei) / 1e9).toFixed(2)} gwei (EOA balance ${inv.costs.deployerBalanceVC.toFixed(1)} VC).`)
        L.push('')
        L.push('How, for each step:')
        L.push('')
        L.push('1. Send the transaction from the EOA with your usual tool: `to` from the table, `data` above, value 0.')
        L.push(`2. Confirm \`owner()\` on that contract returns the Safe, then run ${both(['check.ts ownership progress', {}])}.`)
        const canaryFiles = batch.safeTransactions.filter((t: any) => /\/01(alt)?-canary-/.test(t.file)).map((t: any) => `\`${t.file.split('/')[1].split('-')[0]}\``)
        const canaryHow = canaryFiles.length ? `Part 2 file ${canaryFiles.join(' (or ')}${canaryFiles.length > 1 ? ')' : ''}` : `the canary file, which this \`PILOT_INTENT=${st.intent}\` packet does not contain: first regenerate with \`PILOT_INTENT=ownership\` (${both(['migration.ts', { PILOT_INTENT: 'ownership' }])}, then \`packet.ts\` and ${both(['audit.ts', { PILOT_INTENT: 'ownership' }])}) and sign that packet's canary`
        if (pending[0].step === 1 && !st.canary.done) L.push(`3. After step 1 only, run ${canaryHow}. Before step 2, ${both(['check.ts canary', {}])} must pass: it finds the Safe's \`ExecutionSuccess\` for the canary's hash. Stop if it fails.`)
        else if (!st.canary.done) L.push(`3. The canary has not been executed yet: run ${canaryHow}, and ${both(['check.ts canary', {}])} must pass before the next step.`)
        else L.push(`3. The canary is done (${both(['check.ts canary', {}])} passes).`)
        // step 2 moves the OFM (the pilot toggles' contract): check the routing right after it, with the canary's table
        if (pending.some((x: any) => x.step === 2)) {
            const canaryTxs = batch.safeTransactions.filter((t: any) => /\/01(alt)?-canary-/.test(t.file))
            const after = st.canary.done
                ? both(pilotCheck(st.tieredDiscount2Table ?? 'any', st.pilotOn))
                : canaryTxs.length ? canaryTxs.map((t: any) => `${both(pilotCheck(t.stateAfter.table, t.stateAfter.on))} (if \`${t.file.split('/')[1].split('-')[0]}\` was executed)`).join(', or ') : `the "Check after it executes" command of the canary file that was executed`
            L.push(`4. Right after step 2 (it moves the OverridableFeeManager to the Safe), also run ${both(plainPools)} and the pilot check ${after}.`)
        }
        L.push(`${pending.some((x: any) => x.step === 2) ? 5 : 4}. After step ${steps.length}, run ${both(['check.ts ownership post', {}])}.`)
    }
    L.push('')
    L.push('Never send `renounceOwnership()`, `Controller.transferFactoryOwnership(...)` or `factory.setOwner(...)`.')
    L.push('')
    L.push('## Part 2: Safe transactions (VinuSafe UI)')
    L.push('')
    if (!batch.safeTransactions.length) L.push(`No Safe transaction is pending for \`PILOT_INTENT=${st.intent}\`.`)
    else {
        L.push('Each file in `vinusafe/` is one Safe transaction in the format the VinuSafe UI (`MULTISIG-P`) loads. Safe Transaction Builder can\'t be used: the canonical Safe contracts and Safe{Wallet} don\'t exist on chain 207.')
        L.push('')
        L.push(`Simulations recorded per file in \`safe-tx-batch.json\` → \`safeTransactions[].simulated\`: the inner call from the Safe (target owner slot set to the Safe) succeeds and is refused from an unrelated address; and the full signing path from the Safe's own owners succeeds, starting from the approvals already on chain: \`approveHash(safeTxHash)\` until ${threshold - 1} approval${threshold > 2 ? 's' : ''} exist, then \`execTransaction\` from an owner who has not approved, with on-chain approvals, returning \`true\`, and reverting with every approval slot zeroed. Gas: "measured minimum" is the smallest outer gas limit, to the gas, at which \`execTransaction\` succeeds in simulation at the Safe's live nonce (so the nonce write is priced as in the real transaction); "gas limit to use" is that minimum plus 20%, rounded up. Set at least that limit if your wallet asks. With \`safeTxGas\` 0, a limit below the measured minimum fails: depending on where the gas runs out, the inner call fails and the Safe reverts with \`GS013\`, \`execTransaction\` reverts another way, or the transaction runs out of gas. The 20% margin above the minimum covers state that changes between generation and execution.`)
        L.push('')
        for (const t of batch.safeTransactions) {
            const file = JSON.parse(fs.readFileSync(path.join(DOCS, t.file), 'utf8'))
            const dd = decode(file.data)
            const ex = t.simulated.approveAndExecute
            L.push(`### \`${t.file}\``)
            L.push('')
            L.push('| Field | Value |')
            L.push('|---|---|')
            L.push(`| Action | ${file.name} |`)
            L.push(`| To | \`${file.to}\` |`)
            L.push(`| Function | \`${dd.signature}\` |`)
            L.push(`| Arguments | ${dd.args.map(a => `\`${a}\``).join('<br>')} |`)
            L.push(`| Value | 0 |`)
            L.push(`| Nonce | **${t.nonce}** |`)
            L.push(`| safeTxHash (the UI's "Hash") | \`${t.safeTxHash}\` |`)
            L.push(`| Inner call from the Safe | ${ok(t.simulated.innerCallFromSafe.ok)}; unrelated address refused by \`onlyOwner\`: ${ok(t.simulated.innerCallFromUnrelatedAddressRefusedNotOwner)} |`)
            L.push(`| Approvals at generation | ${ex.existingApprovals.length ? ex.existingApprovals.map((a: string) => `\`${short(a)}\``).join(', ') : 'none'}; "Sign On-Chain" still needed from ${ex.approvalsStillNeeded} owner${ex.approvalsStillNeeded === 1 ? '' : 's'}${ex.approvalsStillNeeded ? ` (simulated: ${ex.approvers.map((a: string) => `\`${short(a)}\``).join(', ')}, ${ok(ex.approveHash.every((a: any) => a.ok))})` : ''} |`)
            L.push(`| execTransaction | from an owner who has not approved (simulated: \`${short(ex.executor)}\`; executable from the VinuSafe UI: ${ok(ex.uiExecutable)}): ${ok(ex.execTransaction.ok)}; with no approvals it reverts with \`GS025\`: ${ok(ex.withoutApprovalRevertsGS025)} |`)
            L.push(`| Gas | measured minimum ${gas(ex.execTransaction.minGasLimit)} (at nonce ${ex.execTransaction.measuredAtNonce}); **gas limit to use: ${gas(ex.execTransaction.gasLimitToUse)}** |`)
            if (isUpdateInfo(t)) L.push(`| Check before it executes | ${both(td2Check)}${isTableB(t) ? `<br>then ${both(strictPools)}` : ''} (TieredDiscount #2 is owned by the Safe and still holds table A with the VINU token, the state this file was built from${isTableB(t) ? '; nothing may route through it when its table changes' : ''}) |`)
            const onPool = onPoolOf(t)
            if (onPool) L.push(`| Check before it executes | ${both(withActivate(pilotCheck(beforeOf(t).table, beforeOf(t).on), [onPool]))} (the pool still has liquidity, the holder qualifies, and the quotes with the pilot switched on show the discount) |`)
            L.push(`| Check after it executes | ${both(pilotCheck(t.stateAfter.table, t.stateAfter.on))} |`)
            L.push('')
            L.push(`Data: \`${file.data}\``)
            L.push('')
        }
        L.push('### Steps in the VinuSafe UI, for each file')
        L.push('')
        L.push('1. Open the VinuSafe UI on chain 207 and connect to the Safe. Check that the address it shows is exactly the target Safe above. The UI loads a file into whichever Safe is connected; it does not check the file\'s `safeAddress`.')
        L.push('2. "Load a transaction file" → pick the file. Check that "Nonce" and "Hash" equal the values in the file\'s table above, and that "Arguments" match. If they differ, stop and regenerate.')
        L.push(`3. Owners who have not approved yet, one after another, until ${threshold - 1} approval${threshold > 2 ? 's' : ''} exist (the file's "Approvals at generation" row says how many are still needed; the UI shows "Sign On-Chain" only while fewer exist): "Sign On-Chain" (sends \`approveHash\`), then "Export Transaction" and pass the file on.`)
        L.push(`4. Then an owner who has not approved (the ${threshold}${threshold === 2 ? 'nd' : threshold === 3 ? 'rd' : 'th'} signature): load it, check nonce and hash again, run the file's "Check before it executes" command if its table has one (stop if it fails), then "Execute" with at least the file's gas limit to use. An owner who already approved can't execute from the UI: it shows them "You have already signed this transaction" and no Execute button. So never let every owner approve; the last one executes instead.`)
        L.push('5. Check the receipt has `ExecutionSuccess` with that hash, the Safe nonce went up by one, and the file\'s "Check after it executes" command passes.')
        L.push('')
        const has = (re: RegExp) => batch.safeTransactions.some((t: any) => re.test(t.file))
        const has01 = has(/\/01-canary-/)
        const has01alt = has(/\/01alt-canary-/)
        const order: string[] = []
        // Part 1 steps still pending (beyond the canary's place after step 1), start/ownership only: a stop
        // carries the steps unread, and its OFF files never wait for them. The reasons name only the
        // prerequisites still pending: step 1 moves TieredDiscount #2 (every table file), step 2 the OFM (every ON file).
        const pendingAfterCanary = pending.filter((s: any) => s.step > 1)
        const why = [pending.some((s: any) => s.step === 1) ? 'step 1 moves TieredDiscount #2, which every table file needs' : '', pending.some((s: any) => s.step === 2) ? 'step 2 moves the OverridableFeeManager, which every ON file needs' : ''].filter(Boolean)
        if (!STOP && !has01 && !has01alt && pendingAfterCanary.length) order.push(`the remaining Part 1 steps (${pendingAfterCanary.map((s: any) => s.step).join(', ')}${why.length ? `; ${why.join(', and ')}` : ''})`)
        if (has01 && has01alt) order.push('`01` (canary, right after Part 1 step 1; or `01alt` to keep tier table A, same nonce, never both), then Part 1 steps 2–17')
        else if (has01alt) order.push('`01alt` (the table-A no-op canary, right after Part 1 step 1: it is the only canary here, because table B would change the fees of what already routes through TieredDiscount #2; see the warning above), then Part 1 steps 2–17')
        if (has(/\/01b-/)) order.push('`01b` (sets tier table B on TieredDiscount #2: the ON files need it, because the approved pilot runs under table B)')
        if (has(/pilot-on/)) order.push('the pilot ON files when the owner starts the pilot')
        if (has(/pilot-off/)) order.push('the OFF files, in nonce order') // only a stop packet has them
        if (st.intent === 'start' && !has(/pilot-on/) && !has(/pilot-off/)) {
            L.push('This packet has no ON file: ON files are generated only while table B is live, because a file at a fixed nonce runs after whatever takes the earlier nonces (an ON queued behind `01` or `01b` would run under table A if `01alt` or any other transaction took that nonce). After the canary (and after `01b`), regenerate: with table B live, `PILOT_INTENT=start` emits the ON files.')
            L.push('')
        }
        L.push(`Order: ${order.join(', then ')}. Every file's nonce is fixed, so they execute only in nonce order; regenerate right before each signing session so every nonce is current.`)
        L.push('')
    }
    return L.join('\n')
}
if (require.main === module) {
    fs.writeFileSync(path.join(DOCS, 'PACKET.md'), render())
    console.log('wrote docs/owner-actions/PACKET.md')
}
