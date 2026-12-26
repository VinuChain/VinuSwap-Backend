// Offline per-state tests of the owner-actions packet (BE#78). For each chain state the owner can meet before a
// signing session they check four things: which Safe files a regeneration writes (the migration.ts planners), what
// audit.ts requires of them from its own derivation, what check.ts ownership and check.ts pools conclude, and what a
// start refuses. Every expectation is written by hand. Inputs are synthetic; where a decision reads the chain, the
// fake chain (fake-chain.ts) serves it. No network. The packet's printed gates are tested in holder.spec.ts.
// The audit.ts tests also check that a part of the audit prints its ok line only if nothing in it failed.
import fs from 'fs' // the default import is the real module, so a test can replace readFileSync
import * as path from 'path'
import { expect } from 'chai'
import { FakeChain, FakeState, install } from './fake-chain'
import { canaryRecord, clearEnv, forget, freshRequire, OA, OA_ENV, pilotChain, startInput } from './shared'

const { ADDR } = require('../../scripts/owner-actions/lib')
const APPROVED = require('../../docs/owner-actions/discount-pilot.json').calldata // the approved pilot calldata
const BATCH = require('../../docs/owner-actions/safe-tx-batch.json') // the approved batch: start, table A, canary not executed
const N = 22 // the Safe nonce in every state (the approved batch's)
const TD2 = ADDR.tieredUnreferenced
const ZERO = '0x0000000000000000000000000000000000000000'
const STRANGER = '0x000000000000000000000000000000000000bEEF'
let P1: string, P2: string

/** A fresh load of a script (PILOT_INTENT, PILOT_POOLS and the target Safe are read when the modules load). */
function load(script: string, env: Record<string, string> = {}) {
    OA_ENV.forEach(k => delete process.env[k])
    Object.assign(process.env, env)
    return freshRequire(script)
}
/** console.log while `fn` runs. */
async function printed(fn: () => Promise<unknown>) {
    const out: string[] = []
    const log = console.log
    console.log = (...a: any[]) => { out.push(a.join(' ')) }
    try { await fn() } finally { console.log = log }
    return out
}
const fails = (out: string[]) => out.filter(l => l.startsWith('FAIL'))

/** The fake chain these decisions read: the OFM (owner, default, overrides), the Controller default and the pilot pools. */
function chain(opts: Partial<FakeState> = {}): FakeState {
    const WVC = ADDR.WVC
    return {
        ...pilotChain(P1, P2, STRANGER),
        later: { block: 250_000, vinu: {} },
        code: {}, vinu: {}, transfers: [],
        tiered: { [TD2]: { owner: ADDR.payee, token: ADDR.VINU, thresholds: ['1000000000000000000000000000'], discounts: [5000] } },
        ofm: { owner: ADDR.payee, defaultFeeManager: ADDR.noDiscount, overrides: {} },
        erc20: { [STRANGER]: { [P1]: '1000000000000000000000' }, [WVC]: { [P1]: '1000000000000000000000', [P2]: '1000000000000000000000' } },
        ...opts,
    }
}

type State = { table: 'A' | 'B' | null; canary?: 'A' | 'B'; on?: [boolean, boolean]; refs?: string[] }
const canaryOf = (s: State) => canaryRecord(N, s.canary)
const onOf = (s: State) => ({ [P1]: !!s.on?.[0], [P2]: !!s.on?.[1] })
const OK = async () => ({ ok: true, liquidity: '1000000' })

/** What a start or ownership regeneration writes in `s` (planStartFiles, as main() calls it): file → nonce, and the planner's result. */
async function plan(intent: 'start' | 'ownership', s: State, env: Record<string, string> = {}, pre: (p: string) => Promise<any> = OK) {
    const m = load('migration.ts', env)
    const r = await m.planStartFiles(startInput(intent, N, s, onOf(s)), pre)
    return { ...r, nonces: Object.fromEntries(Object.entries(r.files).map(([k, f]: [string, any]) => [k, f.nonce])) }
}
/** What a stop regeneration writes (planStopFiles). */
function planStop(s: State, env: Record<string, string> = {}) {
    const m = load('migration.ts', env)
    const r = m.planStopFiles(onOf(s), { nonce: N })
    return { ...r, nonces: Object.fromEntries(Object.entries(r.files).map(([k, f]: [string, any]) => [k, f.nonce])) }
}
/**
 * audit.ts on the same state, from its own derivation: what it refuses of a batch of `files` (a start or ownership batch
 * against the files it requires, a stop against the OFF files the pools on now need), and the state after each file it expects.
 */
function audited(intent: 'start' | 'ownership' | 'stop', s: State, files: string[], pools = [P1, P2]) {
    const a = load('audit.ts')
    const { expectedSafeAction } = require(path.join(OA, 'plan-constants'))
    const onLive = Object.fromEntries(pools.map(p => [p, onOf(s)[p]]))
    const batch = { safeTransactions: files.map(k => ({ file: `vinusafe/${k}.json` })) }
    const actions = batch.safeTransactions.map(t => expectedSafeAction(t.file, pools))
    const after = a.expectedStateAfter({ intent, liveTable: intent === 'stop' ? null : s.table, onLive, batch, actions })
    const refused: string[] = []
    if (intent === 'stop') a.refuseWrongStop({ pools, liveOverride: Object.fromEntries(pools.map(p => [p, onLive[p] ? TD2 : ZERO])), actions }, (m: string) => refused.push(m))
    else {
        const required = a.requiredSafeFiles({ intent, liveTable: s.table, onLive, canaryLive: canaryOf(s), td2Refs: s.refs ?? [], pools }).map((f: string) => path.basename(f, '.json'))
        if (JSON.stringify(required) !== JSON.stringify([...files].sort())) refused.push(`requires ${required.join(', ') || 'no file'}`)
    }
    return { refused, after }
}
/** The planner's files equal audit's required set, and each file's recorded state equals audit's expectation. */
function agree(intent: 'start' | 'ownership' | 'stop', s: State, r: { files: Record<string, any>; stateAfter: Record<string, any> }, pools?: string[]) {
    const keys = Object.keys(r.files).sort((a, b) => r.files[a].nonce - r.files[b].nonce)
    const a = audited(intent, s, keys, pools)
    expect(a.refused, `${intent} ${JSON.stringify(s)}`).to.deep.equal([])
    for (const k of keys) expect(r.stateAfter[k], `${intent} ${k}`).to.deep.equal(a.after[`vinusafe/${k}.json`])
}

const F01 = '01-canary-td2-updateInfo-tiersB'
const F01ALT = '01alt-canary-td2-updateInfo-tiersA-noop'
const F01B = '01b-td2-updateInfo-tiersB'
const on = (i: number, p: string) => `0${2 + i}-pilot-on-${p.slice(2, 8).toLowerCase()}`
const off = (i: number, p: string) => `9${i}-pilot-off-${p.slice(2, 8).toLowerCase()}`

describe('owner-actions packet per chain state (offline)', function () {
    this.timeout(60000)
    let restoreEnv: () => void
    before(() => {
        restoreEnv = clearEnv()
        ;[P1, P2] = load('pilot-constants.ts').APPROVED_PILOT_POOLS
    })
    after(() => {
        forget()
        restoreEnv()
    })

    it('regenerates only what each state still needs, and audit.ts requires exactly those files with the same state after each', async () => {
        // [state, intent, the files it writes with their nonces], in the order the owner meets them
        const rows: [string, 'start' | 'ownership', State, Record<string, number>][] = [
            ['before the migration (the approved batch)', 'start', { table: 'A' }, { [F01]: N, [F01ALT]: N }],
            ['before the migration', 'ownership', { table: 'A' }, { [F01]: N, [F01ALT]: N }],
            ['after step 1 with the table-B canary (also after step 2, mid-batch, migration complete, restart after shutdown)', 'start', { table: 'B', canary: 'B' }, { [on(0, P1)]: N, [on(1, P2)]: N + 1 }],
            ['after step 1 with the table-B canary', 'ownership', { table: 'B', canary: 'B' }, {}],
            ['after the table-A canary: 01b (table B) before any ON file', 'start', { table: 'A', canary: 'A' }, { [F01B]: N }],
            ['after the table-A canary', 'ownership', { table: 'A', canary: 'A' }, {}],
            ['half-way through activation, either pool first', 'start', { table: 'B', canary: 'B', on: [true, false] }, { [on(1, P2)]: N }],
            ['half-way through activation, either pool first', 'start', { table: 'B', canary: 'B', on: [false, true] }, { [on(0, P1)]: N }],
            ['pilot ON', 'start', { table: 'B', canary: 'B', on: [true, true] }, {}],
            ['TieredDiscount #2 referenced before the canary: only the no-op', 'ownership', { table: 'A', refs: ['the OFM default'] }, { [F01ALT]: N }],
        ]
        for (const [name, intent, s, want] of rows) {
            const r = await plan(intent, s)
            expect(r.nonces, `${name} (${intent})`).to.deep.equal(want)
            agree(intent, s, r)
        }
        // the approved batch is what the planner writes for its state, file for file
        const approved = await plan('start', { table: 'A' })
        for (const t of BATCH.safeTransactions) expect(approved.files[path.basename(t.file, '.json')]).to.deep.equal(require(path.join(OA, '../../docs/owner-actions', t.file)))
        // stop: an OFF file for each pool still on, from the live nonce
        const stops: [string, State, Record<string, number>][] = [
            ['pilot ON', { table: 'B', on: [true, true] }, { [off(0, P1)]: N, [off(1, P2)]: N + 1 }],
            ['half-way through shutdown, either pool first', { table: 'B', on: [false, true] }, { [off(1, P2)]: N }],
            ['half-way through shutdown, either pool first', { table: 'B', on: [true, false] }, { [off(0, P1)]: N }],
            ['after shutdown (OFF again)', { table: 'B', on: [false, false] }, {}],
        ]
        for (const [name, s, want] of stops) {
            const r = planStop(s)
            expect(r.nonces, name).to.deep.equal(want)
            agree('stop', s, r)
        }
    })

    it('audit.ts refuses a stop batch that switches off the wrong pools, and records the state each canary file leaves', () => {
        // (a start or ownership batch other than the required set is refused by construction: the test above pins that set per state)
        const wrong: [string, State, string[]][] = [
            ['OFF for a pool already off', { table: 'B', on: [false, true] }, [off(0, P1), off(1, P2)]],
            ['no OFF for a pool still on', { table: 'B', on: [false, true] }, []],
        ]
        for (const [name, s, files] of wrong) expect(audited('stop', s, files).refused.length, name).to.equal(1)
        // and the state each file leaves: 01 leaves table B (a planner that recorded table A would disagree), 01alt table A
        const { after } = audited('start', { table: 'A' }, [F01, F01ALT])
        expect([after[`vinusafe/${F01}.json`], after[`vinusafe/${F01ALT}.json`]]).to.deep.equal([{ table: 'B', on: onOf({ table: 'A' }) }, { table: 'A', on: onOf({ table: 'A' }) }])
    })

    it('either pool first: the same approved calldata as the approved order, and only file names and nonces differ', async () => {
        // the approved order: both pools in one batch, P1 then P2
        const together = (await plan('start', { table: 'B', canary: 'B' })).files
        const down = planStop({ table: 'B', on: [true, true] }).files
        for (const [i, p] of [P1, P2].entries()) {
            expect(together[on(i, p)].data).to.equal(APPROVED.on[i].data)
            expect(down[off(i, p)].data).to.equal(APPROVED.off[i].data)
        }
        // each pool first, alone (PILOT_POOLS), then the other once the first is on (or off)
        for (const [first, second, firstOn] of [[P1, P2, [true, false]], [P2, P1, [false, true]]] as [string, string, [boolean, boolean]][]) {
            const s1 = await plan('start', { table: 'B', canary: 'B' }, { PILOT_POOLS: first })
            agree('start', { table: 'B', canary: 'B' }, s1, [first])
            const s2 = await plan('start', { table: 'B', canary: 'B', on: firstOn })
            const t1 = planStop({ table: 'B', on: [true, true] }, { PILOT_POOLS: first })
            const t2 = planStop({ table: 'B', on: [!firstOn[0], !firstOn[1]] })
            for (const [r, pool, nonce, approvedFile] of [
                [s1, first, N, together[on([P1, P2].indexOf(first), first)]], [s2, second, N, together[on([P1, P2].indexOf(second), second)]],
                [t1, first, N, down[off([P1, P2].indexOf(first), first)]], [t2, second, N, down[off([P1, P2].indexOf(second), second)]],
            ] as [any, string, number, any][]) {
                const [k, f] = Object.entries(r.files)[0] as [string, any]
                expect(Object.keys(r.files).length).to.equal(1)
                expect(k).to.contain(pool.slice(2, 8).toLowerCase())
                // the same transaction as in the approved order: only its file name (the index in the selection) and nonce may differ
                const strip = (x: any) => ({ ...x, name: undefined, nonce: undefined })
                expect(strip(f)).to.deep.equal(strip(approvedFile))
                expect(f.nonce).to.equal(nonce)
            }
        }
    })

    it('the start refusal ("neither"): no 01b or ON file when TieredDiscount #2 holds table A and is referenced, and audit.ts rejects such a batch on its own', async () => {
        const uninstall = install(new FakeChain(chain())) // the refusal reads the OFM owner for its guidance
        try {
            for (const s of [{ table: 'A', canary: 'A', refs: [`${STRANGER} (OFM override)`] }, { table: 'A', refs: ['the OFM default (every current-factory pool without an override)'] }] as State[]) {
                let err: any = null
                const r = await plan('start', s).catch(e => (err = e))
                const guidance = `Use PILOT_INTENT=ownership (the table-A no-op canary, routing-only gates); to switch that pool off, use PILOT_INTENT=stop once the Safe owns the OverridableFeeManager (EOA step 2), or before that the OFM's owner (${ADDR.payee}) sends setFeeManagerOverride(pool, ${ZERO}) itself`
                expect(r === err && err.message, JSON.stringify(s)).to.equal(`TieredDiscount #2 holds table A and is already referenced by ${s.refs![0]}: no start packet fits this state, because the approved pilot runs only under table B, and setting table B would change the fees of what already routes through TieredDiscount #2. ${guidance}: investigate before generating`)
                // audit.ts: the start refusal fails any start batch here, whatever files it holds (01alt alone matches the required set)
                const a = load('audit.ts')
                const failed: string[] = []
                a.refuseBlockedStart({ intent: 'start', liveTable: 'A', td2Refs: s.refs, ofmOwner: ADDR.payee }, (m: string) => failed.push(m))
                expect(failed).to.deep.equal([`a start batch while TieredDiscount #2 holds table A and is referenced by ${s.refs![0]}: the approved pilot runs only under table B, and setting table B would change the fees of what already routes through TieredDiscount #2. ${guidance}`])
                // and the files a start without the refusal would have written (01b after the canary, 01 before it) are not the required set
                expect(audited('start', s, [s.canary ? F01B : F01]).refused.length).to.equal(1)
                // an ownership batch fits this state: no refusal, and nothing beyond the no-op canary
                expect((await plan('ownership', s)).nonces).to.deep.equal(s.canary ? {} : { [F01ALT]: N })
                const none: string[] = []
                a.refuseBlockedStart({ intent: 'ownership', liveTable: 'A', td2Refs: s.refs, ofmOwner: ADDR.payee }, (m: string) => none.push(m))
                expect(none).to.deep.equal([])
            }
            // the table drift checks, also before any file
            for (const [s, why] of [
                [{ table: 'B' }, 'TieredDiscount #2 holds table B but the target Safe never executed a table update'],
                [{ table: 'A', canary: 'B' }, `the Safe's last table update (nonce ${N - 1}) set table B, but TieredDiscount #2 now holds table A`],
            ] as [State, string][]) {
                const err = await plan('start', s).catch(e => e)
                expect(err.message, why).to.equal(`${why}: investigate before generating`)
            }
        } finally { uninstall() }
    })

    it('start refuses a dry or unquotable pilot pool before its ON file', async () => {
        const { pilotPrerequisite } = load('pilot-constants.ts')
        for (const [name, opts, why] of [
            ['no liquidity', { pools: { ...chain().pools, [P2]: { ...chain().pools[P2], liquidity: '0' } } }, 'no liquidity'],
            ['the Quoter reverts', { unquotable: [P2] }, 'quote with the pilot on reverts'],
        ] as [string, Partial<FakeState>, string][]) {
            const uninstall = install(new FakeChain(chain(opts)))
            try {
                expect((await pilotPrerequisite(P1)).ok, name).to.equal(true)
                const pre = await pilotPrerequisite(P2)
                expect([pre.ok, pre.why.startsWith(why)], name).to.deep.equal([false, true])
                // the ON file for P1 comes first; P2's prerequisite stops the run before its file
                const err = await plan('start', { table: 'B', canary: 'B' }, {}, pilotPrerequisite).catch(e => e)
                expect(err.message, name).to.equal(`pilot pool ${P2}: ${pre.why}; the owner must pick another pool (APPROVED_PILOT_POOLS) before starting`)
            } finally { uninstall() }
        }
    })

    it('the full 17-step inventory survives every regeneration: start and ownership list every step, a stop carries them over', () => {
        const m = load('migration.ts')
        const { MIGRATION_ORDER, ROLE } = require(path.join(OA, 'plan-constants'))
        const xfer = BATCH.eoaTransactions.steps[0].data
        for (const done of [0, 1, 2, 9, 17]) {
            const inventory = MIGRATION_ORDER.map((a: string, i: number) => ({ address: a, ...ROLE[a], state: i < done ? 'SAFE' : 'EOA' })).reverse()
            const steps = m.eoaStepsOf(inventory, xfer)
            expect(steps.map((s: any) => s.to), `${done} done`).to.deep.equal(MIGRATION_ORDER)
            expect(steps.map((s: any) => s.pending), `${done} done`).to.deep.equal(MIGRATION_ORDER.map((_: string, i: number) => i >= done))
        }
        expect(() => m.eoaStepsOf(MIGRATION_ORDER.slice(1).map((a: string) => ({ address: a, ...ROLE[a], state: 'EOA' })), xfer)).to.throw('migrated inventory differs from MIGRATION_ORDER')
        // a stop reads no inventory: it carries the previous batch's 17 steps unchanged, or none for another Safe
        const carried = m.carriedSteps(BATCH)
        expect(carried.steps).to.deep.equal(BATCH.eoaTransactions.steps)
        expect(carried.steps.length).to.equal(17)
        expect(m.carriedSteps({ ...BATCH, targetSafe: { address: STRANGER } }).steps).to.deep.equal([])
    })

    describe('audit.ts', () => {
        it("prints a part's ok line only if nothing failed since the part started", async () => {
            const { fail, startPart } = load('audit.ts')
            const results: boolean[] = []
            const out = await printed(async () => {
                const first = startPart()
                results.push(first(() => 'first part'))
                const second = startPart()
                fail('a problem in the second part')
                results.push(second(() => 'second part'))
                const third = startPart() // an earlier part's failure does not count against it
                results.push(third(() => 'third part'), first(() => 'first part, asked again'))
            })
            expect(out).to.deep.equal(['ok   first part', 'FAIL a problem in the second part', 'ok   third part'])
            expect(results).to.deep.equal([true, false, true, false])
        })

        const docs = path.resolve(__dirname, '..', '..', 'docs', 'owner-actions')
        /** Runs `fn` while files read from docs/owner-actions go through `edit`. */
        async function withDocs<T>(edit: (file: string, text: string) => string, fn: () => Promise<T>) {
            const real = fs.readFileSync
            ;(fs as any).readFileSync = (p: any, ...a: [any]) => {
                const text = real(p, ...a)
                return typeof p === 'string' && p.startsWith(docs + path.sep) ? edit(path.relative(docs, p), String(text)) : text
            }
            try { return await fn() } finally { fs.readFileSync = real }
        }

        it('prints ok for a payload only if every check of that payload passed', async () => {
            const uninstall = install(new FakeChain(chain({ pools: { ...chain().pools, [P2]: { ...chain().pools[P2], liquidity: '0' } } })))
            try {
                const { auditCalldata } = load('audit.ts')
                const { ABI } = require(path.join(OA, 'lib'))
                const batch = { safeTransactions: [P1, P2].map(p => ({ to: ADDR.ofm, data: ABI.ofm.encodeFunctionData('setFeeManagerOverride', [p, TD2]) })) }
                const out = await printed(() => withDocs(f => (f === 'safe-tx-batch.json' ? JSON.stringify(batch) : '{}'), auditCalldata))
                expect(out.length).to.equal(2)
                expect(out[0]).to.match(/^ok   setFeeManagerOverride/) // the live pool
                expect(out[1]).to.match(new RegExp(`^FAIL .*pilot ON file for pool ${P2}: no liquidity`)) // the dry pool, and no ok after it
            } finally { uninstall() }
        })

        it('audits a .MD file like a .md one', async () => {
            const real = { readdirSync: fs.readdirSync, existsSync: fs.existsSync, readFileSync: fs.readFileSync }
            const upper = path.join(docs, 'UPPER.MD') // exists only here
            Object.assign(fs, {
                readdirSync: (p: any, ...a: [any]) => (p === docs ? [...real.readdirSync(p, ...a), 'UPPER.MD'] : real.readdirSync(p, ...a)),
                existsSync: (p: any) => p === upper || real.existsSync(p),
                readFileSync: (p: any, ...a: [any]) => (p === upper ? '## Gate\n\n[x](#gate)\n' : real.readFileSync(p, ...a)),
            })
            try {
                const { auditLinks } = load('audit.ts')
                let links: any
                await printed(async () => { links = auditLinks() })
                expect(links).to.deep.include({ ref: 'UPPER.MD:3', target: '#gate', exists: true })
            } finally { Object.assign(fs, real) }
        })

        it('prints ok for the links only if every link resolves', async () => {
            const { auditLinks } = load('audit.ts')
            const run = (added: string) => printed(() => withDocs((f, text) => (f === 'README.md' ? text + added : text), async () => auditLinks()))
            const clean = await run('')
            expect(clean.length).to.equal(1)
            expect(clean[0]).to.match(/^ok   \d+ Markdown links checked, none broken$/)
            const why = ' (or its heading is not plain Markdown: see headingAnchors)'
            for (const link of ['no-such-file.md', '#no-such-heading', 'PACKET.md#no-such-heading', 'PACKET.md##missing', 'README.md#final-phase-signing-runbook#missing',
                '/PACKET.md#owner-packet', '/README.md#final-phase-signing-runbook', 'PACKET.md#missing "Runbook"', '#missing ', 'README.MD#missing', '../owner-actions/#missing', 'PACKET.md#missing "a \\" b"',
                'audit.json#missing', ' PACKET.md#missing', 'PACKET.md#owner-packet\u00a0missing']) {
                const broken = await run(`\n[x](${link})\n`)
                expect(broken.length, link).to.equal(1)
                expect(broken[0]).to.match(/^FAIL README\.md:\d+: /)
                expect(broken[0].replace(/^FAIL README\.md:\d+: /, '')).to.equal(`link ${link.trim().split(' ')[0]} does not resolve${link.includes('#') ? why : ''}`)
            }
            const headings = '\n## A `new` heading, (twice)\n## A `new` heading, (twice)\n## Gate\n## Gate-1\n## Gate\n### Closed ###\n~~~~ a\n~~~\n~~~~~ \n## After a block\n'
            const links = ['a-new-heading-twice', 'a-new-heading-twice-1', 'gate', 'gate-1', 'gate-2', 'closed', 'after-a-block'].map(a => `[x](#${a})`).join(' ')
            for (const eol of ['\n', '\r\n', '\r']) {
                expect(await run(`${headings}${links}\n`.replace(/\n/g, eol)), JSON.stringify(eol)).to.have.lengthOf(1).and.to.match(/^ok /)
            }
            for (const unread of ['[Runbook](\n  PACKET.md#missing)', '[Runbook](\r  PACKET.md#missing)', '[Runbook][gate]\n\n[gate]: PACKET.md#missing', '[Runbook][the gate]\n\n[the\ngate]: PACKET.md#missing']) { // link forms the audit does not read
                const out = await run(`\n${unread}\n`)
                expect(out.map(l => l.replace(/:\d+:/, ':')), unread).to.deep.equal(['FAIL README.md: use a single-line inline link'])
            }
            for (const link of ['PACKET.md#owner-packet\u2028missing', 'PACKET.md#owner-packet\u2029missing']) { // these also make the README unreadable
                const out = await run(`\n[x](${link})\n`)
                expect(out.map(l => l.replace(/:\d+:/, ':')), JSON.stringify(link)).to.include(`FAIL README.md: link ${link} does not resolve${why}`)
            }
            // Not headings on GitHub, or not certain to be: each must refuse the link.
            const c = '# only a comment'
            const F = '```'
            const hidden = {
                'a code block': `${F}bash\n${c}\n${F}`,
                'one never closed': `${F}bash\n${c}`,
                'one with ~~~': `~~~\n${c}\n~~~`,
                'a longer ~~~ never closed': `~~~~\n~~~\n${c}`,
                'an indented ~~~': ` ~~~\n${c}\n ~~~`,
                'one holding a shorter fence': `${F}\`\n${F}\n${c}\n${F}\``,
                'one holding a fence with a language': `${F}\n${F}bash\n${c}\n${F}`,
                'one after an indented closing fence': `${F}\nx\n  ${F}\n${F}\n${c}\n${F}`,
                'one on a list line': `- ${F}bash\n  ${c}\n  ${F}`,
                'one after a list\'s': `1. ${F}bash\n   x\n   ${F}\n\n${F}\n${c}\n${F}`,
                'one after a list\'s that was never closed': `- a\n  ${F}\n  x\n${F}\n${c}\n${F}`,
                'an HTML comment': `<!--\n${c}\n-->`,
                'an HTML comment in a list': `- <!--\n${c}\n-->`,
                'an HTML comment in a quote': `> <!--\n${c}\n-->`,
                '<pre>': `<pre>\n${c}\n</pre>`,
                '<div>': `<div>\n${c}\n</div>`,
                'indented code': `    ${c}`,
                'seven #': `######${c}`,
            }
            for (const [what, block] of Object.entries(hidden)) {
                const out = await run(`\n[x](#only-a-comment)\n\n${block}\n`) // also the README's own heading links, where the block makes it unreadable
                expect(out.map(l => l.replace(/:\d+:/, ':')), what).to.include(`FAIL README.md: link #only-a-comment does not resolve${why}`)
            }
            // Headings GitHub gives another anchor than their source suggests.
            for (const [anchor, heading] of [['logopacketmd-title', '![logo](PACKET.md) Title'], ['see-the-packetpacketmd', 'See [the packet](PACKET.md)'], ['1-approved', ':+1: Approved'], ['tada-approved', ':tada: Approved'], ['a-amp-b', 'A &amp; B'], ['_note_', '_Note_'], ['a-br-b', 'A <br> B'], ['verify--tx--hash', 'Verify ` tx ` hash']]) {
                const out = await run(`\n[x](#${anchor})\n\n## ${heading}\n`)
                expect(out.map(l => l.replace(/:\d+:/, ':')), heading).to.deep.equal([`FAIL README.md: link #${anchor} does not resolve${why}`])
            }
            for (const start of ['\uFEFF', '---\nx: 1\n---\n', 'x\u2028', 'x\u2029']) {
                const out = await printed(() => withDocs((f, text) => (f === 'README.md' ? start + text : text), async () => auditLinks()))
                expect(out.map(l => l.replace(/:\d+:/, ':')), JSON.stringify(start)).to.include(`FAIL README.md: link #final-phase-signing-runbook does not resolve${why}`)
            }
        })
    })

    describe('check.ts', () => {
        let check: any
        before(() => (check = load('check.ts')))

        it('ownership pre, progress and post: each state against the 17 recorded steps, and the nine factory → Controller pairs', async () => {
            const { FACTORY_CONTROLLERS, MIGRATION_ORDER } = require(path.join(OA, 'plan-constants'))
            const SAFE = require(path.join(OA, 'safe-constants')).targetSafe().address
            const run = (expectMode: string, owners: string[], factoryOwner: (f: string) => string = f => FACTORY_CONTROLLERS.find(([x]: string[]) => x === f)[1]) =>
                printed(() => check.ownership(expectMode, {
                    verifySafe: async () => ({ live: { nonce: N }, problems: [] }),
                    owner: async (a: string) => owners[MIGRATION_ORDER.indexOf(a)],
                    factoryOwner: async (f: string) => factoryOwner(f),
                    unplanned: async () => [],
                }))
            const moved = (k: number) => MIGRATION_ORDER.map((_: string, i: number) => (i < k ? SAFE : ADDR.deployer))
            // [state, steps moved, FAIL lines for pre, progress, post]: a step that is not where the mode expects fails on its own line
            const rows: [string, number, number[]][] = [
                ['before the migration', 0, [0, 0, 17]],
                ['after step 1', 1, [1, 0, 16]],
                ['after step 2', 2, [2, 0, 15]],
                ['mid-batch', 9, [9, 0, 8]],
                ['migration complete', 17, [17, 0, 0]],
            ]
            for (const [name, k, want] of rows) {
                const got = []
                for (const mode of ['pre', 'progress', 'post']) {
                    const out = await run(mode, moved(k))
                    got.push(fails(out).length)
                    // all nine pairs are listed, each still owned by its Controller
                    expect(out.filter(l => /^ok {3}factory 0x[0-9a-fA-F]{40} still owned by its Controller/.test(l)).length, `${name} ${mode}`).to.equal(9)
                }
                expect(got, name).to.deep.equal(want)
            }
            // out of order (step 2 moved before step 1), and an owner that is neither: progress fails
            const skipped = moved(2); skipped[0] = ADDR.deployer
            expect(fails(await run('progress', skipped))).to.deep.equal(['FAIL steps ran in order: 1 done, then only EOA-owned steps remain'])
            const other = moved(0); other[4] = STRANGER
            for (const mode of ['pre', 'progress', 'post']) expect(fails(await run(mode, other)).some(l => l.startsWith('FAIL step  5 OTHER')), mode).to.equal(true)
            // one abandoned-generation factory no longer owned by its recorded Controller fails all three modes
            const [lostF, lostC] = FACTORY_CONTROLLERS[3]
            for (const [mode, k] of [['pre', 0], ['progress', 9], ['post', 17]] as [string, number][]) {
                const out = await run(mode, moved(k), f => (f === lostF ? STRANGER : FACTORY_CONTROLLERS.find(([x]: string[]) => x === f)[1]))
                expect(fails(out), mode).to.deep.equal([`FAIL factory ${lostF} still owned by its Controller ${lostC}`])
            }
        })

        it('pools: passes today and with either approved pool stopped; fails on any other override or TieredDiscount #2 reference', async () => {
            const { FACTORY_CONTROLLERS, KNOWN_POOLS } = require(path.join(OA, 'plan-constants'))
            const legacyF = FACTORY_CONTROLLERS[1][0]
            const all = Object.entries(KNOWN_POOLS.factories as Record<string, string[]>).flatMap(([factory, pools]) =>
                pools.map(pool => ({ factory, pool, feeManager: factory === ADDR.factory ? ADDR.ofm : ADDR.noDiscount })))
            const other = all.find(p => p.factory === ADDR.factory && ![P1, P2].includes(p.pool))!.pool
            const legacy = all.find(p => p.factory === legacyF)!.pool
            const run = async (overrides: Record<string, string>, opts: { list?: typeof all; ofmDefault?: string; strict?: boolean } = {}) => {
                const uninstall = install(new FakeChain(chain({ ofm: { owner: ADDR.payee, defaultFeeManager: opts.ofmDefault ?? ADDR.noDiscount, overrides } })))
                try {
                    if (opts.strict) process.env.PILOT_TD2_UNREFERENCED = 'yes'
                    return await printed(() => check.pools(async () => opts.list ?? all))
                } finally { uninstall(); delete process.env.PILOT_TD2_UNREFERENCED }
            }
            // passes: today (no override), both approved pools on, and either one stopped while the other stays on
            for (const ov of [{}, { [P1]: TD2, [P2]: TD2 }, { [P2]: TD2 }, { [P1]: TD2 }]) {
                const out = await run(ov)
                expect(fails(out), JSON.stringify(ov)).to.deep.equal([])
                expect(out.filter(l => l.startsWith('     pilot ON: ')).length).to.equal(Object.keys(ov).length)
            }
            // fails, one FAIL naming each problem
            const cases: [string, Record<string, string>, any, string[]][] = [
                ['strict: an approved pool on TieredDiscount #2 before a table change', { [P1]: TD2 }, { strict: true }, [`FAIL pool ${P1}: feeManager ${ADDR.ofm}, override ${TD2} (pilot pool)`]],
                ['an override on a pool outside APPROVED_PILOT_POOLS', { [other]: TD2 }, {}, [`FAIL pool ${other}: feeManager ${ADDR.ofm}, override ${TD2}`]],
                ['another manager on an approved pool', { [P2]: ADDR.noDiscount }, {}, [`FAIL pool ${P2}: feeManager ${ADDR.ofm}, override ${ADDR.noDiscount} (pilot pool)`]],
                ['an override on a legacy pool', { [legacy]: TD2 }, {}, [`FAIL legacy pool ${legacy} (factory ${legacyF}) has OFM override ${TD2} (its feeManager is not the OFM)`]],
                ['an override on a legacy pool whose feeManager is the OFM', { [legacy]: TD2 }, { list: all.map(p => (p.pool === legacy ? { ...p, feeManager: ADDR.ofm } : p)) }, [`FAIL legacy pool ${legacy} (factory ${legacyF}) has OFM override ${TD2} and routes through the OFM`]],
                ['a legacy pool with TieredDiscount #2 as its feeManager', {}, { list: all.map(p => (p.pool === legacy ? { ...p, feeManager: TD2 } : p)) }, [`FAIL legacy pool ${legacy} (factory ${legacyF}): feeManager is TieredDiscount #2`]],
                ['TieredDiscount #2 as the OFM default', {}, { ofmDefault: TD2 }, [`FAIL OFM.defaultFeeManager() is NoDiscount (live: ${TD2})`]],
            ]
            for (const [name, ov, opts, want] of cases) expect(fails(await run(ov, opts)), name).to.deep.equal(want)
            // the approved set, not the run's selection: with PILOT_POOLS=P1 (stopping P1 alone), P2 on TieredDiscount #2 passes
            check = load('check.ts', { PILOT_POOLS: P1 })
            try {
                const out = await run({ [P2]: TD2 })
                expect(fails(out)).to.deep.equal([])
                expect(out).to.include(`     pilot ON: ${P2} (approved, not in this PILOT_POOLS selection)`)
            } finally { delete process.env.PILOT_POOLS; check = load('check.ts') }
        })
    })
})
