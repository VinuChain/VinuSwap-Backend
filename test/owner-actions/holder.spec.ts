// Offline tests of the owner-actions evidence holder (BE#56): which VINU holder the packet's evidence and
// checks use, in synthetic chain states served by test/owner-actions/fake-chain.ts. No network. pickHolder and
// evidenceHolderRecord run in this process; check.ts, pilot.ts and packet.ts run unchanged from a copy under cache/
// with synthetic docs, so nothing in docs/owner-actions is read or written.
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { expect } from 'chai'
import { ethers } from 'ethers'
import { FakeChain, FakeState, install } from './fake-chain'

const REPO = path.resolve(__dirname, '..', '..')
const OA = path.join(REPO, 'scripts', 'owner-actions')
const lib = require('../../scripts/owner-actions/lib')
const { ADDR } = lib
// pilot-constants parses PILOT_POOLS when it loads: loaded in before(), once the environment is cleared
let FALLBACK_HOLDER: string, TIERS_A: any[], TIERS_B: any[], P1: string, P2: string, evidenceHolderRecord: (h: any, pin?: string) => any

const at = (n: number) => ethers.utils.getAddress('0x' + n.toString(16).padStart(40, '0'))
const vinu = (n: number) => ethers.utils.parseUnits(String(n), 18 + 9).toString() // n billion VINU
const LOW = at(0xa01) // 0.5 B: below table B's first tier (1 B)
const RICH = at(0xa02) // 20 B
const QUIET = at(0xa03) // 3 B, never traded: only in VINU's Transfer history (in its second 100k-block log chunk)
const BIG = at(0xa04) // never traded either
const CONTRACT = at(0xc01) // the largest balance, but a contract: never an evidence holder
const VIR = at(0xb01)
const TD1 = ADDR.tieredLegacy
const TD2 = ADDR.tieredUnreferenced
const ZERO = ethers.constants.AddressZero
const table = (t: { threshold: string; discountBps: number }[]) => ({ owner: ADDR.deployer, token: ADDR.VINU, thresholds: t.map(x => x.threshold), discounts: t.map(x => x.discountBps) })

/** The pilot on for both approved pools under table B (`opts` overrides any field); `balances` are the live VINU balances. */
function chain(balances: Record<string, string>, opts: Partial<FakeState> = {}): FakeState {
    return {
        block: 250_000,
        later: { block: 250_100, vinu: {} },
        addr: { VINU: ADDR.VINU, ofm: ADDR.ofm, noDiscount: ADDR.noDiscount, quoter: ADDR.quoter, controller: ADDR.controller, factory: ADDR.factory },
        code: Object.fromEntries([TD1, TD2, ADDR.ofm, ADDR.quoter, ADDR.VINU, P1, P2, CONTRACT].map((a, i) => [a, '0x60' + (i + 1).toString(16).padStart(2, '0')])),
        nonces: { [ADDR.factory]: 3 },
        vinu: balances,
        vinuSlot: 0,
        transfers: [[20, ethers.constants.AddressZero, CONTRACT], [30, CONTRACT, LOW], [40, CONTRACT, RICH], [150_000, CONTRACT, QUIET], [200_000, CONTRACT, BIG]].map(([block, from, to]) => ({ block: block as number, from: from as string, to: to as string })),
        tiered: { [TD1]: table(TIERS_A), [TD2]: table(TIERS_B) },
        ofm: { owner: ADDR.deployer, defaultFeeManager: ADDR.noDiscount, overrides: { [P1]: TD2, [P2]: TD2 } },
        controllerDefault: ADDR.ofm,
        pools: {
            [P1]: { token0: VIR, token1: ADDR.WVC, fee: 3000, liquidity: '1000000', feeManager: ADDR.ofm, createdBlock: 10 },
            [P2]: { token0: ADDR.VINU, token1: ADDR.WVC, fee: 10000, liquidity: '1000000', feeManager: ADDR.ofm, createdBlock: 11 },
        },
        decimals: { [VIR]: 18, [ADDR.WVC]: 18 },
        ...opts,
    }
}
/** Before the canary: TieredDiscount #2 still holds table A and no pool is on (pilot.ts must still pick for table B). */
const preCanary = () => ({ tiered: { [TD1]: table(TIERS_A), [TD2]: table(TIERS_A) }, ofm: { owner: ADDR.deployer, defaultFeeManager: ADDR.noDiscount, overrides: {} } })
const BALANCES = { [LOW]: vinu(0.5), [RICH]: vinu(20), [QUIET]: vinu(3), [CONTRACT]: vinu(900) }
// only QUIET, who never traded, reaches a tier
const ONLY_QUIET = { [LOW]: vinu(0.5), [RICH]: vinu(0.2), [QUIET]: vinu(3), [CONTRACT]: vinu(900) }
const NOBODY = { [LOW]: vinu(0.5), [RICH]: vinu(0.2), [QUIET]: vinu(0.1), [CONTRACT]: vinu(900) }

const HOLDER_ENV = ['PILOT_HOLDER', 'HOLDER', 'PILOT_POOLS', 'TARGET_SAFE', 'EXPECT_OWNERS', 'EXPECT_THRESHOLD', 'PILOT_EXPECT', 'PILOT_ROUTING_ONLY', 'PILOT_ACTIVATE', 'PILOT_INTENT', 'OA_FAKE_CHAIN']

/** check.ts showed the discount in each pool's section: the holder's TieredDiscount #2 fee below that pool's fee, and more out than the non-holder. */
function discountShown(out: string) {
    for (const [pool, fee] of [[P1, 3000], [P2, 10000]] as const) {
        const sections = out.split(/\n(?=pool 0x)/).filter(sec => sec.startsWith(`pool ${pool} fee ${fee} (expected ON)`))
        expect(sections.length, `${pool}\n${out}`).to.equal(1)
        const fees = [...sections[0].matchAll(/ok {3}TD2\.computeFee\((\d+)\) from holder \([^)]*\) = (\d+), expected (\d+)/g)]
        expect(fees.length, sections[0]).to.equal(1)
        expect(Number(fees[0][1]) === fee && Number(fees[0][2]) < fee && fees[0][2] === fees[0][3], fees[0][0]).to.equal(true)
        expect(sections[0].match(/ok {3}quoter 100 token1 -> token0: holder \d+ vs non-holder \d+ \(holder must get more\)/g)?.length, sections[0]).to.equal(1)
    }
}

describe('owner-actions evidence holder (offline, synthetic chain)', function () {
    this.timeout(180000)
    const saved: Record<string, string | undefined> = {}
    before(() => {
        HOLDER_ENV.forEach(k => { saved[k] = process.env[k]; delete process.env[k] })
        ;({ FALLBACK_HOLDER, TIERS_A, TIERS_B, APPROVED_PILOT_POOLS: [P1, P2] } = require('../../scripts/owner-actions/pilot-constants'))
        ;({ evidenceHolderRecord } = require('../../scripts/owner-actions/plan-constants'))
    })
    after(() => HOLDER_ENV.forEach(k => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }))

    describe('pickHolder', () => {
        let uninstall: () => void = () => {}
        let fake: FakeChain
        afterEach(() => { uninstall(); uninstall = () => {}; delete process.env.PILOT_HOLDER; delete process.env.HOLDER })
        /** A fresh pilot-constants (its Transfer-scan and balance-slot caches start empty) on a fresh fake chain. */
        const pick = (state: FakeState, traders: string[], tiers: any = TIERS_B, need = true) => {
            uninstall() // one fake at a time: the previous case's, if any, goes first
            fake = new FakeChain(state)
            uninstall = install(fake)
            for (const k of Object.keys(require.cache)) if (k.startsWith(OA)) delete require.cache[k]
            return require('../../scripts/owner-actions/pilot-constants').pickHolder(traders, tiers, need)
        }
        const scanned = () => fake.calls.some(c => c.method === 'eth_getLogs')

        it('takes the largest live balance among the survey traders, without the Transfer scan, when it qualifies', async () => {
            const h = await pick(chain(BALANCES), [LOW, RICH])
            expect([h.address, h.source, h.qualifies, h.funding]).to.deep.equal([RICH, 'trader', true, null])
            expect(scanned()).to.equal(false)
            // balances are read live: the trader that holds more now wins
            expect((await pick(chain({ ...BALANCES, [LOW]: vinu(30) }), [LOW, RICH])).address).to.equal(LOW)
        })
        it('finds a qualifying holder that never traded (the scan) when no trader qualifies or the sample is empty; contracts and 0x0 are never candidates', async () => {
            // the contract and 0x0 (burned VINU) hold the most, and are skipped
            for (const traders of [[LOW, RICH], []]) {
                const h = await pick(chain({ ...ONLY_QUIET, [ethers.constants.AddressZero]: vinu(5000) }), traders)
                expect([h.address, h.source, h.qualifies, h.vinu.toString()]).to.deep.equal([QUIET, 'scan', true, vinu(3)])
            }
        })
        it('falls back to the fork-funded holder, funded by state override, when no live address qualifies', async () => {
            const h = await pick(chain(NOBODY, { vinuSlot: 2 }), [LOW, RICH]) // the balances slot is probed, not assumed
            expect([h.address, h.source, h.qualifies, h.requested]).to.deep.equal([FALLBACK_HOLDER, 'fork-funded', true, undefined])
            expect(h.vinu.toString()).to.equal(TIERS_B[2].threshold)
            const funded = await fake.send('eth_call', [{ from: FALLBACK_HOLDER, to: ADDR.VINU, data: lib.ABI.erc20.encodeFunctionData('balanceOf', [FALLBACK_HOLDER]) }, 'latest', h.funding])
            expect(BigInt(funded).toString()).to.equal(TIERS_B[2].threshold)
        })
        it('keeps a qualifying PILOT_HOLDER as is', async () => {
            process.env.PILOT_HOLDER = QUIET
            const h = await pick(chain(BALANCES), [LOW, RICH])
            expect([h.address, h.source, h.qualifies, h.betterLive]).to.deep.equal([QUIET, 'PILOT_HOLDER', true, undefined])
        })
        it('a PILOT_HOLDER that reaches no tier names a live address that does: a trader without the scan, else the scan', async () => {
            process.env.PILOT_HOLDER = LOW
            const h = await pick(chain(BALANCES), [LOW, RICH])
            expect([h.address, h.source, h.qualifies, h.betterLive]).to.deep.equal([LOW, 'PILOT_HOLDER', false, RICH])
            expect(scanned()).to.equal(false)
            const s = await pick(chain(ONLY_QUIET), [LOW, RICH])
            expect([s.address, s.qualifies, s.betterLive]).to.deep.equal([LOW, false, QUIET])
        })
        it('a PILOT_HOLDER that reaches no tier, with no live address that does, gives the fork-funded fallback naming the pin', async () => {
            process.env.PILOT_HOLDER = LOW
            const h = await pick(chain(NOBODY), [LOW, RICH])
            expect([h.address, h.source, h.requested]).to.deep.equal([FALLBACK_HOLDER, 'fork-funded', LOW])
        })
        it('refuses a contract or the zero address as PILOT_HOLDER', async () => {
            for (const [pin, why] of [[CONTRACT, 'is a contract'], [ethers.constants.AddressZero, 'zero address']]) {
                process.env.PILOT_HOLDER = pin
                let err: any = null
                await pick(chain(BALANCES), [LOW]).catch((e: any) => (err = e))
                expect(err?.message).to.contain(why)
            }
        })
        it('needs no discount: the largest trader as is, or with no trader the fixed comparison address (no scan)', async () => {
            const t = await pick(chain(BALANCES), [LOW], TIERS_B, false)
            expect([t.address, t.source, t.qualifies]).to.deep.equal([LOW, 'trader', false])
            const f = await pick(chain(BALANCES), [], TIERS_B, false)
            expect([f.address, f.source]).to.deep.equal([FALLBACK_HOLDER, 'fixed'])
            expect(scanned()).to.equal(false)
        })
        it('PILOT_HOLDER decides alone once set, even empty; HOLDER counts only while it is unset', async () => {
            process.env.HOLDER = LOW
            expect((await pick(chain(BALANCES), [RICH])).betterLive).to.equal(RICH)
            process.env.PILOT_HOLDER = ''
            expect((await pick(chain(BALANCES), [RICH])).source).to.equal('trader')
        })
    })

    it('evidenceHolderRecord: the record migration.ts writes, with each requested rule and both refusals', () => {
        // requested as pilot.ts recorded it (a pin the fork-funded fallback replaced, or none)
        expect(evidenceHolderRecord({ address: FALLBACK_HOLDER, source: 'fork-funded', requested: LOW })).to.deep.equal({ address: FALLBACK_HOLDER, source: 'fork-funded', requested: LOW })
        expect(evidenceHolderRecord({ address: RICH, source: 'trader', requested: null })).to.deep.equal({ address: RICH, source: 'trader', requested: null })
        // no requested field: a PILOT_HOLDER source is its own pin, any other source has none
        expect(evidenceHolderRecord({ address: QUIET, source: 'PILOT_HOLDER' })).to.deep.equal({ address: QUIET, source: 'PILOT_HOLDER', requested: QUIET })
        expect(evidenceHolderRecord({ address: RICH, source: 'trader' })).to.deep.equal({ address: RICH, source: 'trader', requested: null })
        // this run's PILOT_HOLDER may be the recorded pin or the holder; anything else is refused
        expect(evidenceHolderRecord({ address: FALLBACK_HOLDER, source: 'fork-funded', requested: LOW }, LOW).address).to.equal(FALLBACK_HOLDER)
        expect(evidenceHolderRecord({ address: RICH, source: 'trader', requested: null }, RICH).address).to.equal(RICH)
        expect(() => evidenceHolderRecord({ address: RICH, source: 'trader', requested: null }, LOW)).to.throw(`PILOT_HOLDER is ${LOW}, but discount-pilot.json was generated for ${RICH} (no PILOT_HOLDER): re-run pilot.ts with the same PILOT_HOLDER`)
        expect(() => evidenceHolderRecord({ address: FALLBACK_HOLDER, source: 'fork-funded', requested: LOW }, RICH)).to.throw(`PILOT_HOLDER is ${RICH}, but discount-pilot.json was generated for ${FALLBACK_HOLDER} (PILOT_HOLDER ${LOW})`)
        for (const h of [undefined, { address: RICH }, { source: 'trader' }]) expect(() => evidenceHolderRecord(h)).to.throw('discount-pilot.json has no evidence holder: run pilot.ts first')
    })

    describe('scripts run against the synthetic chain', () => {
        let tmp: string
        const tmpOA = () => path.join(tmp, 'scripts', 'owner-actions')
        const tmpDocs = () => path.join(tmp, 'docs', 'owner-actions')
        // only the scripts are copied: every docs file the runs read is synthetic and written here
        before(() => {
            tmp = fs.mkdtempSync(path.join(REPO, 'cache', 'oa-holder-'))
            fs.cpSync(OA, tmpOA(), { recursive: true })
            fs.mkdirSync(tmpDocs(), { recursive: true })
        })
        after(() => fs.rmSync(tmp, { recursive: true, force: true }))

        /** Runs a script from the copy in a child process, with the fake chain preloaded and a survey of `traders`. */
        function run(script: string, args: string[], state: FakeState, traders: string[], env: Record<string, string> = {}) {
            const snapshot = {
                swapWindow: { days: 90, fromBlock: 1 },
                prices: { priceInVC: { [VIR]: 1, [ADDR.WVC]: 1 }, vcUsd: 1 },
                swapsByPoolOrigin: [],
                pools: { current: [P1, P2].map(p => ({ address: p, pair: 'X/WVC', decimals0: 18, decimals1: 18, feeProtocol: 0, ...state.pools[p] })), legacy: [] },
                feeManagers: { tieredDiscount: { legacy: { address: TD1 }, unreferenced: { address: TD2 } } },
                ownership: { ownershipEventsNamingDeployer: [{ contract: ADDR.factory, event: 'OwnerChanged', from: ethers.constants.AddressZero, block: 1 }] },
                origins: Object.fromEntries(traders.map(t => [t, { vinu: '0', codeSize: 0 }])),
            }
            fs.writeFileSync(path.join(tmpDocs(), 'state-snapshot.json'), JSON.stringify(snapshot))
            const stateFile = path.join(tmp, 'chain.json')
            fs.writeFileSync(stateFile, JSON.stringify(state))
            const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !HOLDER_ENV.includes(k)))
            const r = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-r', path.join(__dirname, 'fake-chain.ts'), path.join(tmpOA(), script), ...args],
                { cwd: REPO, encoding: 'utf8', env: { ...clean, ...env, OA_FAKE_CHAIN: stateFile } })
            const out = r.stdout + r.stderr
            return { code: r.status, out, fails: out.split('\n').filter(l => l.startsWith('FAIL')) }
        }
        const generated = () => JSON.parse(fs.readFileSync(path.join(tmpDocs(), 'discount-pilot.json'), 'utf8')).simulations
        const pilot = (state: FakeState, traders: string[], env: Record<string, string> = {}) => {
            fs.rmSync(path.join(tmpDocs(), 'discount-pilot.json'), { force: true })
            return run('pilot.ts', [], state, traders, env)
        }

        it('check.ts pilot on B passes with a qualifying trader as holder, and shows the discount', () => {
            const r = run('check.ts', ['pilot', 'on', 'B'], chain(BALANCES), [LOW, RICH])
            expect([r.code, r.fails], r.out).to.deep.equal([0, []])
            expect(r.out).to.contain(`holder ${RICH} (trader)`)
            discountShown(r.out)
        })
        it('check.ts fails when its PILOT_HOLDER reaches no tier while a live address does, and names that address', () => {
            const r = run('check.ts', ['pilot', 'on', 'B'], chain(BALANCES), [LOW, RICH], { PILOT_HOLDER: LOW })
            expect(r.code, r.out).to.equal(1)
            expect(r.fails, r.out).to.deep.equal([`FAIL holder ${LOW} reaches no tier under the table-B thresholds while the live address ${RICH} does: unset PILOT_HOLDER or set it to a qualifying address`])
        })
        it('check.ts demands the fork-funded fallback when no live address qualifies, pinned or not, and shows the funded discount', () => {
            for (const env of [{}, { PILOT_HOLDER: LOW }]) {
                const r = run('check.ts', ['pilot', 'on', 'B'], chain(NOBODY), [LOW, RICH], env)
                expect([r.code, r.fails], r.out).to.deep.equal([0, []])
                expect(r.out).to.contain('restart: the holder choice needs the full VINU Transfer scan')
                expect(r.out).to.contain(`holder ${FALLBACK_HOLDER} (fork-funded)`)
                expect(r.out).to.contain(`no live holder qualifies (${'PILOT_HOLDER' in env ? `PILOT_HOLDER ${LOW} reaches no tier and no live address does` : 'no live address reaches a tier'})`)
                discountShown(r.out)
            }
        })
        it('pilot.ts, before the canary (table A live), generates table-B evidence with the holder pickHolder finds, and migration.ts records it', () => {
            const cases: [string, FakeState, string[], string, string][] = [
                ['empty survey: the never-traded holder', chain(ONLY_QUIET, preCanary()), [], QUIET, 'scan'],
                // QUIET reaches a tier only from the block after the scan: the restarted run must read at its fresh pin
                ['no trader qualifies: the scan, then a fresh pin', chain({ ...ONLY_QUIET, [QUIET]: vinu(0.5) }, { ...preCanary(), later: { block: 250_100, vinu: { [QUIET]: vinu(3) } } }), [LOW, RICH], QUIET, 'scan'],
                ['a qualifying trader wins over a larger never-traded holder (no scan)', chain({ ...BALANCES, [BIG]: vinu(50) }, preCanary()), [LOW, RICH], RICH, 'trader'],
                ['nobody qualifies: the fork-funded fallback', chain(NOBODY, preCanary()), [LOW, RICH], FALLBACK_HOLDER, 'fork-funded'],
            ]
            for (const [name, state, traders, want, source] of cases) {
                const r = pilot(state, traders)
                expect(r.code, `${name}\n${r.out}`).to.equal(0)
                const sim = generated()
                expect([sim.holder.address, sim.holder.source, sim.holder.noLiveHolderQualifies], name).to.deep.equal([want, source, source === 'fork-funded'])
                expect(r.out.includes('restart:'), name).to.equal(source !== 'trader')
                expect(evidenceHolderRecord(sim.holder), name).to.deep.equal({ address: want, source, requested: null })
                // every quote is from that holder; the fallback's carry its funding, so the discount shows under table B and not with the pilot off
                expect(sim.quotes.map((q: any) => q.holder), name).to.deep.equal([want, want])
                for (const q of sim.quotes) {
                    expect(BigInt(q.scenarios.pilotOn_tiersB.holder.amountOut) > BigInt(q.scenarios.pilotOn_tiersB.nonHolder.amountOut), `${name} ${q.pool}`).to.equal(true)
                    expect(q.scenarios.baseline.holder.amountOut, `${name} ${q.pool}`).to.equal(q.scenarios.baseline.nonHolder.amountOut)
                }
            }
        })
        it('pilot.ts stops when its PILOT_HOLDER reaches no tier of table B while a never-traded live address does, and writes nothing', () => {
            const r = pilot(chain(ONLY_QUIET, preCanary()), [LOW, RICH], { PILOT_HOLDER: LOW })
            expect(r.code, r.out).to.equal(1)
            expect(r.out, r.out).to.contain(`PILOT_HOLDER ${LOW} (500000000.0 VINU) reaches no tier of table B, but the live address ${QUIET} does`)
            expect(fs.existsSync(path.join(tmpDocs(), 'discount-pilot.json'))).to.equal(false)
        })
        it('pilot.ts labels table A as the recorded baseline against each live table: byte-identical only where it is, and a restore after a table-B canary moves #2', () => {
            const approved = require('../../docs/owner-actions/discount-pilot.json').calldata.updateInfo
            const head = 'updateInfo(VINU, table A thresholds, same discounts): the recorded baseline table A; byte-identical to the table TieredDiscount #1 holds live; '
            const restoreMovesB = "not the table TieredDiscount #2 holds live (table B): restoring A changes #2's live table and returns it to the recorded baseline"
            const noOverride = { ofm: { owner: ADDR.deployer, defaultFeeManager: ADDR.noDiscount, overrides: {} } }
            // [state, the live table, the label's #2 half, the recommendation's start]
            const cases: [string, FakeState, string, string, string][] = [
                // before the canary, or after the table-A canary (a no-op): #2 still holds table A
                ['table A live on #2', chain(BALANCES, preCanary()), 'A', 'byte-identical to the table TieredDiscount #2 holds live, so restoring A on #2 changes nothing', 'Unreferenced in this report\'s scope'],
                ['after a table-B canary, no pool on', chain(BALANCES, noOverride), 'B', restoreMovesB, 'Unreferenced in this report\'s scope'],
                ['table B with both pilot pools on', chain(BALANCES), 'B', restoreMovesB, 'Referenced now by '],
            ]
            for (const [name, state, live, td2, why] of cases) {
                const r = pilot(state, [LOW, RICH])
                expect(r.code, `${name}\n${r.out}`).to.equal(0)
                const doc = JSON.parse(fs.readFileSync(path.join(tmpDocs(), 'discount-pilot.json'), 'utf8'))
                expect(doc.recommendation.tieredDiscount2TableNow, name).to.equal(live)
                expect(doc.calldata.updateInfo.A_restore.fn, name).to.equal(head + td2)
                expect(doc.recommendation.why.startsWith(why), `${name}: ${doc.recommendation.why}`).to.equal(true)
                if (why.startsWith('Referenced')) expect([P1, P2].every(p => doc.recommendation.why.includes(p)), doc.recommendation.why).to.equal(true)
                // only the label follows the state: both updateInfo calldatas are the approved ones
                expect([doc.calldata.updateInfo.A_restore.data, doc.calldata.updateInfo.B.data], name).to.deep.equal([approved.A_restore.data, approved.B.data])
            }
            // neither is a state to label: pilot.ts stops
            for (const [tiered, why] of [[{ [TD1]: table(TIERS_B), [TD2]: table(TIERS_A) }, 'TieredDiscount #1 no longer holds table A'], [{ [TD1]: table(TIERS_A), [TD2]: table(TIERS_A.slice(1)) }, 'TieredDiscount #2 holds neither table A nor B']] as const) {
                const r = pilot(chain(BALANCES, { ...preCanary(), tiered }), [LOW, RICH])
                expect([r.code, r.out.includes(why)], r.out).to.deep.equal([1, true])
            }
        })
        /** Runs a printed POSIX check.ts command (its inline variables and arguments) against `state`. */
        const runPrinted = (cmd: string, state: FakeState) => {
            const [vars, args] = cmd.split('npx ts-node --transpile-only scripts/owner-actions/check.ts ')
            const env = Object.fromEntries([...vars.matchAll(/(\w+)='([^']*)'/g)].map(m => [m[1], m[2]]))
            return { env, ...run('check.ts', args.trim().split(' '), state, [LOW, RICH], env) }
        }

        it('packet.ts pins the holder pilot.ts generated and migration.ts recorded, and the printed gate passes with it', () => {
            /** A minimal synthetic start batch (ownership done, canary done, table B, pilot on: the fake chain's state), as migration.ts writes it. */
            const render = (evidenceHolder: any, env: Record<string, string>) => {
                const batch = {
                    chainId: 207, generatedAtBlock: 250_000,
                    targetSafe: { address: ADDR.payee, threshold: 2, owners: [at(1), at(2), at(3)], nonceAtGeneration: 5 },
                    eoaTransactions: { steps: [{ step: 1, to: TD2, contract: 'TieredDiscount #2', data: '0xf2fde38b', pending: false, ownerAtGeneration: 'SAFE' }] },
                    safeTransactions: [],
                    state: { intent: 'start', env, ownership: { eoa: 0, safe: 1 }, canary: { done: true, table: 'B', nonce: 4 }, tieredDiscount2Table: 'B', pilotOn: { [P1]: true, [P2]: true }, evidenceHolder, warnings: [] },
                }
                fs.writeFileSync(path.join(tmpDocs(), 'safe-tx-batch.json'), JSON.stringify(batch))
                fs.writeFileSync(path.join(tmpDocs(), 'migration-inventory.json'), JSON.stringify({ inventory: [] }))
                for (const k of Object.keys(require.cache)) if (k.startsWith(tmpOA())) delete require.cache[k]
                const md: string = require(path.join(tmpOA(), 'packet.ts')).render()
                // the pilot check itself, out of each code block or span that prints one (a gate block chains several commands)
                return md.split('`').flatMap(span => span.split(/ && \\\n|\n/).filter(c => c.includes('owner-actions/check.ts pilot ')))
            }
            // [name, balances, PILOT_HOLDER at generation ('' = none), the pin every printed gate carries, the holder the gate uses]
            const rows: [string, Record<string, string>, string, string, string][] = [
                ['live holder found by the scan', ONLY_QUIET, '', QUIET, `${QUIET} (PILOT_HOLDER)`],
                ['fork-funded fallback', NOBODY, '', '', `${FALLBACK_HOLDER} (fork-funded)`],
                ['owner pin that qualifies', ONLY_QUIET, QUIET, QUIET, `${QUIET} (PILOT_HOLDER)`],
                ['owner pin, nobody qualifies', NOBODY, LOW, LOW, `${FALLBACK_HOLDER} (fork-funded)`],
            ]
            for (const [name, balances, genPin, printedPin, gateHolder] of rows) {
                const state = chain(balances)
                const p = pilot(state, [LOW, RICH], genPin ? { PILOT_HOLDER: genPin } : {})
                expect(p.code, `${name}\n${p.out}`).to.equal(0)
                // the record migration.ts writes from that file (runEnv records an owner pin as the batch's env)
                const record = evidenceHolderRecord(generated().holder, genPin || undefined)
                expect(record.requested, name).to.equal(genPin || null)
                const cmds = render(record, genPin ? { PILOT_HOLDER: genPin } : {})
                expect(cmds.length, name).to.equal(2) // the gate, in POSIX and PowerShell form
                for (const cmd of cmds) {
                    expect(cmd, `${name}: ${cmd}`).to.contain('check.ts pilot on B')
                    expect(cmd, `${name}: ${cmd}`).to.match(printedPin ? new RegExp(`PILOT_HOLDER='${printedPin}'`) : /PILOT_HOLDER='';? .*HOLDER='';? /)
                }
                // the printed gate itself, run against that chain, uses the same holder, passes and shows the discount
                const r = runPrinted(cmds.find(c => !c.includes('$env:'))!, state)
                expect(r.env.PILOT_HOLDER, `${name}\n${r.out}`).to.equal(printedPin)
                expect([r.code, r.fails], `${name}\n${r.out}`).to.deep.equal([0, []])
                expect(r.out, name).to.contain(`holder ${gateHolder}`)
                discountShown(r.out)
            }
        })
        describe('the checks each state\'s packet prints, and how they fare on matching and mismatched states (BE#78)', () => {
            const DOCS0 = path.join(REPO, 'docs', 'owner-actions')
            const BATCH0 = JSON.parse(fs.readFileSync(path.join(DOCS0, 'safe-tx-batch.json'), 'utf8')) // the approved batch
            const SAFE = BATCH0.targetSafe.address
            const N = BATCH0.targetSafe.nonceAtGeneration
            const name = (s: string) => s.split(P1).join('P1').split(P2).join('P2')
            type St = { done: number; table: 'A' | 'B'; canary?: 'A' | 'B'; on: [boolean, boolean] }
            /**
             * Writes the batch and vinusafe files migration.ts writes for a state, in its record format, and returns packet.ts's
             * render. Its planner, loaded from the copy, decides the files and the state after each. The chain-derived values
             * (safeTxHash, simulations, liquidity) are placeholders packet.ts only prints: the approved batch's first
             * simulation record for every file. The live rehearsal covers those.
             */
            async function packetFor(intent: 'start' | 'ownership' | 'stop', s: St, env: Record<string, string> = {}, recorded: Record<string, any> = {}) {
                for (const k of Object.keys(require.cache)) if (k.startsWith(tmpOA())) delete require.cache[k]
                HOLDER_ENV.forEach(k => delete process.env[k])
                Object.assign(process.env, { ...env, PILOT_INTENT: intent })
                const m = require(path.join(tmpOA(), 'migration.ts'))
                const pools: string[] = require(path.join(tmpOA(), 'pilot-constants.ts')).PILOT_POOLS // as migration.ts parsed it
                HOLDER_ENV.forEach(k => delete process.env[k])
                const onNow: Record<string, boolean> = Object.fromEntries(pools.map(p => [p, s.on[p === P1 ? 0 : 1]]))
                const canary = s.canary ? { done: true, table: s.canary, nonce: N - 1, txHash: '0x' + '11'.repeat(32), block: 1 } : { done: false }
                const r = intent === 'stop' ? m.planStopFiles(onNow, { nonce: N })
                    : await m.planStartFiles({ intent, safeLive: { nonce: N }, tableNow: s.table, overrideNow: Object.fromEntries(pools.map(p => [p, onNow[p] ? TD2 : ZERO])), canary, updates: s.canary ? [canary] : [], td2Refs: [] }, async () => ({ ok: true, liquidity: '1000000' }))
                fs.rmSync(path.join(tmpDocs(), 'vinusafe'), { recursive: true, force: true })
                fs.mkdirSync(path.join(tmpDocs(), 'vinusafe'))
                const safeTransactions = Object.entries(r.files).sort(([, a]: any, [, b]: any) => a.nonce - b.nonce).map(([k, f]: [string, any]) => {
                    fs.writeFileSync(path.join(tmpDocs(), 'vinusafe', `${k}.json`), JSON.stringify(f))
                    return { file: `vinusafe/${k}.json`, fileKeccak: ethers.utils.keccak256(ethers.utils.toUtf8Bytes(JSON.stringify(f))), nonce: f.nonce, safeTxHash: '0x' + '22'.repeat(32), to: f.to, functionName: f.functionName, data: f.data, stateAfter: r.stateAfter[k], simulated: BATCH0.safeTransactions[0].simulated }
                })
                const steps = BATCH0.eoaTransactions.steps.map((x: any, i: number) => ({ ...x, pending: i >= s.done, ownerAtGeneration: i >= s.done ? 'EOA' : 'SAFE' }))
                const overrides = Object.fromEntries(pools.map(p => [p, onNow[p] ? TD2 : ZERO]))
                const state = intent === 'stop'
                    ? { intent, env, pilotPools: pools, pilotPoolsIsSubset: !!env.PILOT_POOLS, ofmOwner: SAFE, ofmDefault: ADDR.noDiscount, overrides, foreignOverrides: [], pilotOn: onNow, warnings: [] }
                    : { intent, env, pilotPools: pools, pilotPoolsIsSubset: !!env.PILOT_POOLS, ownership: { eoa: steps.length - s.done, safe: s.done }, tieredDiscount2Table: s.table, tableUpdates: s.canary ? [canary] : [], canary, tieredDiscount2References: [], evidenceHolder: { address: RICH, source: 'trader', requested: null }, pilotOn: onNow, poolLiquidity: Object.fromEntries(pools.map(p => [p, '1000000'])), pilotPrerequisites: r.prerequisites ?? {}, warnings: [], ...recorded }
                fs.writeFileSync(path.join(tmpDocs(), 'safe-tx-batch.json'), JSON.stringify({ ...BATCH0, eoaTransactions: { ...BATCH0.eoaTransactions, steps }, safeTransactions, state }))
                fs.copyFileSync(path.join(DOCS0, 'migration-inventory.json'), path.join(tmpDocs(), 'migration-inventory.json'))
                return require(path.join(tmpOA(), 'packet.ts')).render() as string
            }
            /**
             * Every check.ts command a packet prints (POSIX form), by where it prints it: the gates, Part 1's step-2 line, each
             * file's before/after rows, the rest of Part 1, and anything before Part 1 (a stop's informational checks).
             */
            function checksOf(md: string) {
                const out: Record<string, string[]> = {}
                const add = (k: string, cmds: string[]) => { if (cmds.length) (out[k] ||= []).push(...cmds) }
                const posix = (text: string) => text.split('`').filter(c => c.includes('owner-actions/check.ts ') && !c.includes('$env:'))
                let fence = '', part = 'informational', file = ''
                for (const line of md.split('\n')) {
                    if (line.startsWith('```')) { fence = fence ? '' : line.slice(3); continue }
                    // the only bash block with check.ts commands is the gate block; PowerShell blocks repeat them
                    if (fence) { if (fence === 'bash') add('gates', line.split(' && \\').map(c => c.trim()).filter(c => c.includes('owner-actions/check.ts '))); continue }
                    if (line.startsWith('## Part 1')) part = 'part 1'
                    if (line.startsWith('## Part 2')) part = 'part 2'
                    if (line.startsWith('### `vinusafe/')) file = line.split('### `vinusafe/')[1].split('.json`')[0]
                    const row = line.match(/^\| Check (before|after) it executes \|/)
                    if (row) add(`${file} ${row[1]}`, posix(line))
                    else add(line.includes('Right after step 2') ? 'step 2' : part, posix(line))
                }
                return out
            }
            /** A check in short form: its arguments and the variables that decide what it requires (pools as P1/P2, holder pin as pin). */
            const brief = (cmd: string) => {
                const [vars, args] = cmd.split('npx ts-node --transpile-only scripts/owner-actions/check.ts ')
                const env = Object.fromEntries([...vars.matchAll(/(\w+)='([^']*)'/g)].map(m => [m[1], m[2]]))
                // every command names the target Safe and the pool scope; every pilot check every variable that decides it, even empty
                expect([env.TARGET_SAFE, 'PILOT_POOLS' in env], cmd).to.deep.equal([SAFE, true])
                if (args.startsWith('pilot ')) {
                    expect(['PILOT_HOLDER', 'PILOT_ROUTING_ONLY', 'PILOT_ACTIVATE'].filter(k => !(k in env)), cmd).to.deep.equal([])
                    if (env.PILOT_HOLDER === '') expect(env.HOLDER, cmd).to.equal('')
                }
                const tags = [['PILOT_ROUTING_ONLY', 'routing'], ['PILOT_POOLS', 'pools'], ['PILOT_EXPECT', 'expect'], ['PILOT_ACTIVATE', 'activate'], ['PILOT_TD2_UNREFERENCED', 'strict']]
                    .filter(([k]) => env[k]).map(([k, t]) => `${t}=${env[k]}`)
                if (env.PILOT_HOLDER) tags.push(env.PILOT_HOLDER === RICH ? 'pin' : `pin=${env.PILOT_HOLDER}`)
                return name([args.trim(), ...tags].join(' '))
            }
            const outline = (md: string) => Object.fromEntries(Object.entries(checksOf(md)).map(([k, v]) => [name(k), v.map(brief)]))
            const both = 'pools=P1,P2'
            /** A fork state: TieredDiscount #2's table, which pilot pools are on, the OFM owned by the Safe. */
            const fork = (t: 'A' | 'B', on: [boolean, boolean], opts: Partial<FakeState> = {}) => chain(BALANCES, {
                tiered: { [TD1]: table(TIERS_A), [TD2]: table(t === 'A' ? TIERS_A : TIERS_B) },
                ofm: { owner: SAFE, defaultFeeManager: ADDR.noDiscount, overrides: { ...(on[0] ? { [P1]: TD2 } : {}), ...(on[1] ? { [P2]: TD2 } : {}) } },
                ...opts,
            })
            /** The printed command passes on `match`, and fails on each mismatched state with a FAIL line naming what differs. */
            const holds = (label: string, cmd: string, match: FakeState, mismatched: [FakeState, RegExp][]) => {
                const ok = runPrinted(cmd, match)
                expect([ok.code, ok.fails], `${label} on its state\n${ok.out}`).to.deep.equal([0, []])
                for (const [st, why] of mismatched) {
                    const bad = runPrinted(cmd, st)
                    expect(bad.code, `${label} on a mismatched state\n${bad.out}`).to.equal(1)
                    expect(bad.fails.some(l => why.test(l)), `${label}: no FAIL matching ${why}\n${bad.fails.join('\n')}`).to.equal(true)
                }
            }
            const OVR = (p: string) => new RegExp(`^FAIL pool ${p} feeManagerOverride`)
            const TABLE = /^FAIL TieredDiscount #2 holds exactly table/

            it('the approved batch renders the committed PACKET.md byte for byte, and each state\'s packet prints only that state\'s checks', async () => {
                fs.copyFileSync(path.join(DOCS0, 'safe-tx-batch.json'), path.join(tmpDocs(), 'safe-tx-batch.json'))
                fs.copyFileSync(path.join(DOCS0, 'migration-inventory.json'), path.join(tmpDocs(), 'migration-inventory.json'))
                fs.rmSync(path.join(tmpDocs(), 'vinusafe'), { recursive: true, force: true })
                fs.cpSync(path.join(DOCS0, 'vinusafe'), path.join(tmpDocs(), 'vinusafe'), { recursive: true })
                for (const k of Object.keys(require.cache)) if (k.startsWith(tmpOA())) delete require.cache[k]
                expect(require(path.join(tmpOA(), 'packet.ts')).render()).to.equal(fs.readFileSync(path.join(DOCS0, 'PACKET.md'), 'utf8').replace(/\r\n/g, '\n')) // a Windows checkout may add CRs
                const F = (args: string, extra = '') => `pilot ${args} routing=no ${both}${extra && ' ' + extra} pin`
                const offA = F('off A'), offB = F('off B'), onB = F('on B')
                const mixedB = (a: string, b: string, act = '') => F('mixed B', `expect=P1:${a},P2:${b}${act && ' activate=' + act}`)
                const anyR = (args: string, extra = '') => `pilot ${args} any routing=yes ${both}${extra && ' ' + extra}`
                const F01 = '01-canary-td2-updateInfo-tiersB', F01ALT = '01alt-canary-td2-updateInfo-tiersA-noop', F01B = '01b-td2-updateInfo-tiersB'
                const on1 = `02-pilot-on-${tagOf(P1)}`, on2 = `03-pilot-on-${tagOf(P2)}`, off1 = `90-pilot-off-${tagOf(P1)}`, off2 = `91-pilot-off-${tagOf(P2)}`
                // [state, intent, the packet's checks by place], written by hand
                const rows: [string, 'start' | 'ownership' | 'stop', St, Record<string, string[]>, Record<string, string>?][] = [
                    ['before the migration (the approved state)', 'start', { done: 0, table: 'A', on: [false, false] }, {
                        gates: ['ownership pre', 'pools strict=yes', offA], 'step 2': ['pools strict=no', offB, offA], 'part 1': ['ownership progress', 'canary', 'ownership post'],
                        [`${F01} before`]: ['td2', 'pools strict=yes'], [`${F01} after`]: [offB], [`${F01ALT} before`]: ['td2'], [`${F01ALT} after`]: [offA],
                    }],
                    ['after step 1, the canary not yet executed', 'start', { done: 1, table: 'A', on: [false, false] }, {
                        gates: ['ownership progress', 'pools strict=yes', offA], 'step 2': ['pools strict=no', offB, offA], 'part 1': ['ownership progress', 'canary', 'ownership post'],
                        [`${F01} before`]: ['td2', 'pools strict=yes'], [`${F01} after`]: [offB], [`${F01ALT} before`]: ['td2'], [`${F01ALT} after`]: [offA],
                    }],
                    ['after step 1 and the table-B canary', 'start', { done: 1, table: 'B', canary: 'B', on: [false, false] }, {
                        gates: ['ownership progress', 'canary', 'pools strict=no', F('off B', 'activate=P1,P2')], 'step 2': ['pools strict=no', offB], 'part 1': ['ownership progress', 'canary', 'ownership post'],
                        [`${on1} before`]: [F('off B', 'activate=P1')], [`${on1} after`]: [mixedB('on', 'off')],
                        [`${on2} before`]: [mixedB('on', 'off', 'P2')], [`${on2} after`]: [onB],
                    }],
                    ['after step 1 and the table-A canary: 01b first', 'start', { done: 1, table: 'A', canary: 'A', on: [false, false] }, {
                        gates: ['ownership progress', 'canary', 'pools strict=yes', offA], 'step 2': ['pools strict=no', offA], 'part 1': ['ownership progress', 'canary', 'ownership post'],
                        [`${F01B} before`]: ['td2', 'pools strict=yes'], [`${F01B} after`]: [offB],
                    }],
                    ['mid-batch (after step 9), ownership', 'ownership', { done: 9, table: 'B', canary: 'B', on: [false, false] }, {
                        gates: ['ownership progress', 'canary', 'pools strict=no', `pilot off B routing=yes ${both}`], 'part 1': ['ownership progress', 'canary', 'ownership post'],
                    }],
                    ['migration complete, pilot ON', 'start', { done: 17, table: 'B', canary: 'B', on: [true, true] }, {
                        gates: ['ownership post', 'canary', 'pools strict=no', onB],
                    }],
                    ['half-way through activation, P2 first', 'start', { done: 17, table: 'B', canary: 'B', on: [false, true] }, {
                        gates: ['ownership post', 'canary', 'pools strict=no', mixedB('off', 'on', 'P1')],
                        [`${on1} before`]: [mixedB('off', 'on', 'P1')], [`${on1} after`]: [onB],
                    }],
                    ['activation with only P2 selected (PILOT_POOLS=P2)', 'start', { done: 17, table: 'B', canary: 'B', on: [false, false] }, {
                        gates: ['ownership post pools=P2', 'canary pools=P2', 'pools pools=P2 strict=no', 'pilot off B routing=no pools=P2 activate=P2 pin'],
                        [`02-pilot-on-${tagOf(P2)} before`]: ['pilot off B routing=no pools=P2 activate=P2 pin'], [`02-pilot-on-${tagOf(P2)} after`]: ['pilot on B routing=no pools=P2 pin'],
                    }, { PILOT_POOLS: P2 }],
                    ['stop with both pools on', 'stop', { done: 17, table: 'B', on: [true, true] }, {
                        gates: [anyR('on')], informational: ['ownership progress', 'pools strict=no'], [`${off1} after`]: [anyR('mixed', 'expect=P1:off,P2:on')], [`${off2} after`]: [anyR('off')],
                    }],
                    ['half-way through shutdown (P1 off): only the remaining OFF', 'stop', { done: 17, table: 'B', on: [false, true] }, {
                        gates: [anyR('mixed', 'expect=P1:off,P2:on')], informational: ['ownership progress', 'pools strict=no'], [`${off2} after`]: [anyR('off')],
                    }],
                    ['after shutdown: no OFF file, and the gate confirms both pools off', 'stop', { done: 17, table: 'B', on: [false, false] }, { gates: [anyR('off')], informational: ['ownership progress', 'pools strict=no'], }],
                ]
                for (const [label, intent, s, want, env] of rows) {
                    const got = outline(await packetFor(intent, s, env))
                    expect(got, label).to.deep.equal(want)
                }
            })

            const tagOf = (p: string) => p.slice(2, 8).toLowerCase()
            const flip = (on: [boolean, boolean], i: number): [boolean, boolean] => (i ? [on[0], !on[1]] : [!on[0], on[1]])
            /** The printed check passes on the state after its transaction, and fails when either pool it checks has the other override. */
            const pilotHolds = (label: string, cmd: string, t: 'A' | 'B', on: [boolean, boolean], opts: Partial<FakeState> = {}) =>
                holds(label, cmd, fork(t, on, opts), (cmd.includes(`PILOT_POOLS='${P2}' `) ? [1] : [0, 1]).map(i => [fork(t, flip(on, i), opts), OVR(i ? P2 : P1)] as [FakeState, RegExp]))

            it('pilot-check forms: the pre-canary, post-canary and post-manager-transfer checks pass on their states and fail on a mismatched one', async () => {
                const c = checksOf(await packetFor('start', { done: 0, table: 'A', on: [false, false] }))
                const pilotGate = c.gates.find(x => x.includes('check.ts pilot '))!
                const deployerOfm = { ofm: { owner: ADDR.deployer, defaultFeeManager: ADDR.noDiscount, overrides: {} } }
                // before the canary: table A, the deployer still owns the OFM; a table-B state fails it
                holds('pre-canary gate (pilot off A)', pilotGate, fork('A', [false, false], deployerOfm), [[fork('B', [false, false], deployerOfm), TABLE], [fork('A', [true, false], { ofm: { ...deployerOfm.ofm, overrides: { [P1]: TD2 } } }), OVR(P1)]])
                // after the canary: the check of whichever canary file executed
                holds('after 01 (pilot off B)', c['01-canary-td2-updateInfo-tiersB after'][0], fork('B', [false, false], deployerOfm), [[fork('A', [false, false], deployerOfm), TABLE]])
                holds('after 01alt (pilot off A)', c['01alt-canary-td2-updateInfo-tiersA-noop after'][0], fork('A', [false, false], deployerOfm), [[fork('B', [false, false], deployerOfm), TABLE]])
                // right after step 2 the Safe owns the OFM: the pilot check printed for the canary that executed (check.ts pools is
                // tested in-process in states.spec.ts: its nine-factory scan is not in the fake)
                const [pools, after01, after01alt] = c['step 2']
                expect(brief(pools)).to.equal('pools strict=no')
                pilotHolds('right after step 2, 01 executed', after01, 'B', [false, false])
                holds('right after step 2, 01alt executed', after01alt, fork('A', [false, false]), [[fork('B', [false, false]), TABLE]])
            })

            it('mixed-state pilot checks: activation and shutdown, either pool first, the check printed after each transaction passes on its state and fails when either override it checks differs', async () => {
                const B = { table: 'B' as const, canary: 'B' as const, done: 17 }
                const act = checksOf(await packetFor('start', { ...B, on: [false, false] }))
                const actP2 = checksOf(await packetFor('start', { ...B, on: [false, false] }, { PILOT_POOLS: P2 }))
                const actP2then = checksOf(await packetFor('start', { ...B, on: [false, true] }))
                const stop = checksOf(await packetFor('stop', { ...B, on: [true, true] }))
                const stopP2 = checksOf(await packetFor('stop', { ...B, on: [true, true] }, { PILOT_POOLS: P2 }))
                const stopP2then = checksOf(await packetFor('stop', { ...B, on: [true, false] }))
                // [case, the printed check, the pools on after its transaction]; a PILOT_POOLS=P2 packet checks P2 alone, and the
                // regeneration after it checks both
                const cases: [string, string, [boolean, boolean]][] = [
                    ['activation, P1 first: after 02 (P1 on)', act[`02-pilot-on-${tagOf(P1)} after`][0], [true, false]],
                    ['activation, P1 first: after 03 (P2 on)', act[`03-pilot-on-${tagOf(P2)} after`][0], [true, true]],
                    ['activation, P2 first: after 02 of the PILOT_POOLS=P2 packet (P2 on)', actP2[`02-pilot-on-${tagOf(P2)} after`][0], [false, true]],
                    ['activation, P2 first: the regenerated packet\'s gate', actP2then.gates.find(x => x.includes('check.ts pilot '))!, [false, true]],
                    ['shutdown, P1 first: after 90 (P1 off)', stop[`90-pilot-off-${tagOf(P1)} after`][0], [false, true]],
                    ['shutdown, P1 first: after 91 (P2 off)', stop[`91-pilot-off-${tagOf(P2)} after`][0], [false, false]],
                    ['shutdown, P2 first: after 90 of the PILOT_POOLS=P2 packet (P2 off)', stopP2[`90-pilot-off-${tagOf(P2)} after`][0], [true, false]],
                    ['shutdown, P2 first: the regenerated packet\'s gate', stopP2then.gates[0], [true, false]],
                ]
                expect(new Set(cases.map(([, cmd]) => cmd)).size).to.equal(cases.length)
                // the last transaction of each second-pool-first case prints the same check as the first-pool-first case's last
                expect(actP2then[`02-pilot-on-${tagOf(P1)} after`][0]).to.equal(act[`03-pilot-on-${tagOf(P2)} after`][0])
                expect(stopP2then[`90-pilot-off-${tagOf(P1)} after`][0]).to.equal(stop[`91-pilot-off-${tagOf(P2)} after`][0])
                for (const [label, cmd, on] of cases) pilotHolds(label, cmd, 'B', on)
            })

            it('no qualifying holder at activation: start still writes the ON files, migration.ts records the fork-funded fallback and the "no live holder qualifies" label, and the packet prints both', async () => {
                const p = pilot(chain(NOBODY), [LOW, RICH]) // discount-pilot.json with the fork-funded fallback
                expect(p.code, p.out).to.equal(0)
                for (const k of Object.keys(require.cache)) if (k.startsWith(tmpOA())) delete require.cache[k]
                const { evidenceHolderOf } = require(path.join(tmpOA(), 'migration.ts'))
                const warnings: string[] = []
                expect(evidenceHolderOf('ownership', warnings)).to.equal(null)
                expect(warnings).to.deep.equal([])
                const evidenceHolder = evidenceHolderOf('start', warnings)
                expect(evidenceHolder).to.deep.equal({ address: FALLBACK_HOLDER, source: 'fork-funded', requested: null })
                expect(warnings).to.deep.equal([`no live holder qualifies under table B: the pilot evidence uses the fork-funded fallback ${FALLBACK_HOLDER} (state-override funding, diagnostic only). The ON files are still generated; whether to activate is BE#19's decision`])
                const md = await packetFor('start', { done: 17, table: 'B', canary: 'B', on: [false, false] }, {}, { evidenceHolder, warnings })
                expect(md).to.contain(`> Warning at generation: ${warnings[0]}`)
                // both ON files, and gates that pin no holder (check.ts finds the fork-funded fallback itself)
                const got = outline(md)
                expect(got.gates).to.deep.equal(['ownership post', 'canary', 'pools strict=no', 'pilot off B routing=no pools=P1,P2 activate=P1,P2'])
                expect(got[`03-pilot-on-${tagOf(P2)} after`]).to.deep.equal(['pilot on B routing=no pools=P1,P2'])
            })

            it('stop path: the printed OFF check passes once the override reads 0x0 for a dry pool, a pool the Quoter cannot price and with no qualifying holder', async () => {
                const c = checksOf(await packetFor('stop', { done: 17, table: 'B', on: [true, true] }))
                const off = c[`91-pilot-off-${tagOf(P2)} after`][0]
                expect(brief(off)).to.equal('pilot off any routing=yes pools=P1,P2')
                const pools = chain(BALANCES).pools
                const states: [string, Partial<FakeState>, Record<string, string>][] = [
                    ['P1 with zero liquidity', { pools: { ...pools, [P1]: { ...pools[P1], liquidity: '0' } } }, BALANCES],
                    ['P1 the Quoter cannot price', { unquotable: [P1] }, BALANCES],
                    ['no live address qualifies', {}, NOBODY],
                ]
                for (const [label, opts, balances] of states) {
                    const st = (on: [boolean, boolean]) => ({ ...fork('B', on, opts), vinu: balances })
                    // OFF is judged from the override, the OFM default it falls back to (NoDiscount), and the fee that default charges:
                    // P2 holds VINU here, so TieredDiscount #2 as the default would discount it
                    const wrongDefault = { ...st([false, false]), vinu: { ...balances, [P2]: vinu(20) }, ofm: { owner: SAFE, defaultFeeManager: TD2, overrides: {} } }
                    holds(label, off, st([false, false]), [[st([true, false]), OVR(P1)], [wrongDefault, /^FAIL OFM\.defaultFeeManager/],
                        [wrongDefault, new RegExp(`^FAIL pool ${P2} \\(expected OFF\\): OFM\\.computeFee`)]])
                }
            })
        })
    })

    it('the RPC stays pinned: no environment variable moves it, the provider refuses writes before any request, and the fake refuses any other URL', async () => {
        const vars = ['VINUSWAP_RPC_URL', 'RPC_URL', 'ETH_RPC_URL']
        const prior = vars.map(v => process.env[v])
        vars.forEach(v => (process.env[v] = 'http://127.0.0.1:1'))
        const fake = new FakeChain(chain(BALANCES))
        const uninstall = install(fake) // a write that got past the provider would reach the fake, never the network
        try {
            for (const k of Object.keys(require.cache)) if (k.startsWith(OA)) delete require.cache[k]
            const fresh = require('../../scripts/owner-actions/lib')
            expect(fresh.RPC_URL).to.equal('https://rpc.vinuchain.org')
            expect(fresh.provider.connection.url).to.equal('https://rpc.vinuchain.org')
            let err: any = null
            await fresh.provider.send('eth_sendRawTransaction', ['0x']).catch((e: any) => (err = e))
            expect(err?.message).to.equal('read-only provider refuses eth_sendRawTransaction')
            expect(fake.calls).to.deep.equal([])
            err = null
            await new ethers.providers.StaticJsonRpcProvider('http://127.0.0.1:1', 207).send('eth_chainId', []).catch((e: any) => (err = e))
            expect(err?.message).to.contain('is not the pinned RPC')
        } finally {
            uninstall()
            vars.forEach((v, i) => (prior[i] === undefined ? delete process.env[v] : (process.env[v] = prior[i])))
        }
        // the child processes' fake reads only at an explicit block number; no fake reads at a tag it does not model
        const strict = new FakeChain(chain(BALANCES), true)
        const refused = async (f: FakeChain, tag: any) => { let e: any = null; await f.send('eth_getCode', [LOW, tag]).catch((x: any) => (e = x)); return e?.message ?? 'answered' }
        for (const tag of ['latest', undefined]) expect(await refused(strict, tag)).to.contain('not at the pinned block')
        for (const f of [strict, new FakeChain(chain(BALANCES))]) {
            expect(await refused(f, 'pending')).to.contain('block tag "pending" is not modelled')
            expect(await refused(f, [ethers.utils.hexValue(250_000)])).to.contain('block tag ["0x3d090"] is not modelled')
            let e: any = null
            await f.send('eth_getLogs', [{ address: ADDR.VINU, topics: [ethers.utils.id('Transfer(address,address,uint256)')], fromBlock: '0x1', toBlock: 'latest' }]).catch((x: any) => (e = x))
            expect(e?.message ?? 'answered').to.contain('toBlock "latest" is not modelled')
            e = null // a filter on an indexed argument (here: mints only) is refused, not answered with every Transfer
            await f.send('eth_getLogs', [{ address: ADDR.VINU, topics: [ethers.utils.id('Transfer(address,address,uint256)'), ethers.utils.hexZeroPad('0x00', 32)], fromBlock: '0x1', toBlock: '0x2' }]).catch((x: any) => (e = x))
            expect(e?.message ?? 'answered').to.contain('filtering on indexed topics')
        }
        expect(await strict.send('eth_getCode', [LOW, ethers.utils.hexValue(250_000)])).to.equal('0x')
        // a child stops before its script loads unless the script is in a cache/oa-holder-* copy of this repo (an
        // oa-holder-* folder elsewhere does not count) and OA_FAKE_CHAIN names a state file. None of these three scripts
        // exists, so a preload that let one through fails here without reaching any network.
        const copy = path.join(REPO, 'cache', 'oa-holder-none', 'scripts', 'owner-actions', 'check.ts')
        const outside = path.join(REPO, 'oa-holder-none', 'scripts', 'owner-actions', 'check.ts')
        for (const [script, file] of [[path.join(OA, 'no-such-script.ts'), path.join(REPO, 'package.json')], [copy, ''], [outside, path.join(REPO, 'package.json')]]) {
            const r = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-r', path.join(__dirname, 'fake-chain.ts'), script],
                { cwd: REPO, encoding: 'utf8', env: { ...process.env, OA_FAKE_CHAIN: file } })
            expect([r.status, r.stderr.includes('fake chain: preloaded for') && r.stderr.includes('refusing to start')], r.stdout + r.stderr).to.deep.equal([1, true])
        }
    })
})
