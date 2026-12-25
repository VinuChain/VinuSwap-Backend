// The gas report's evidence files are written and rendered only from complete, passing runs
// (scripts/limit-orders/report-check.js, shared/report-guard.ts, scripts/limit-orders/gas-report-md.js).
import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Mocha from 'mocha'
import { spawnSync } from 'child_process'
import { PassTracker, insideDir, reportCheck, writeReport } from './shared/report-guard'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const renderer: { problems(f: any, p: any, q: any): string[]; render(f: any, p: any, q: any): string } = require('../../scripts/limit-orders/gas-report-md')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const CASES = require('../../scripts/limit-orders/report-cases.json')

const DOCS = path.join(__dirname, '../../docs/limit-orders')
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(DOCS, f), 'utf8'))
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))

describe('Gas report evidence guard', () => {
  it('flags missing, duplicate and unexpected cases', () => {
    expect(reportCheck.caseProblems('k', ['a', 'b'], ['a', 'b'])).to.deep.equal([])
    expect(reportCheck.caseProblems('k', ['a', 'a', 'c'], ['a', 'b'])).to.deep.equal([
      'k: duplicate case "a"',
      'k: missing case "b"',
      'k: unexpected case "c"',
    ])
  })

  it('accepts the committed measurement files, which hold every listed case', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    expect(renderer.problems(fills, payout, parity)).to.deep.equal([])
    expect(Object.keys(payout)).to.have.members(CASES.payout)
    expect(fills.fills.map((f: any) => f.name)).to.have.members(CASES.fills.map((c: any) => c.name))
    expect(fills.others.map((o: any) => o.name)).to.have.members(CASES.others)
  })

  it('refuses a payout file without its lowest-spare case, so the published margin cannot grow', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const lowest = Object.entries(payout).sort((a: any, b: any) => a[1].settlementSpare - b[1].settlementSpare)[0][0]
    const partial = clone(payout)
    delete partial[lowest]
    expect(renderer.problems(fills, partial, parity)).to.deep.equal([`payout: missing case "${lowest}"`])
  })

  it('refuses a gas file with a dropped fill or a fork row without its upstream block', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const dropped = clone(fills)
    const gone = dropped.fills.splice(0, 1)[0].name
    expect(renderer.problems(dropped, payout, parity)).to.deep.equal([`gas fills: missing case "${gone}"`])
    const noBlock = clone(fills)
    const forked = noBlock.fills.find((f: any) => !f.capped)
    forked.upstream = null
    expect(renderer.problems(noBlock, payout, parity)).to.deep.equal([`gas fills: "${forked.name}" lacks an upstream block number and hash`])
    const badHash = clone(fills)
    badHash.others[0].upstream = { number: 1, hash: '0x1234' }
    expect(renderer.problems(badHash, payout, parity)).to.deep.equal([`gas others: "${badHash.others[0].name}" lacks an upstream block number and hash`])
    // Every fork-measured row records the router's VC at its block (set to 0 on the fork before measuring).
    const noVc = clone(fills)
    const withVc = noVc.fills.find((f: any) => f.upstream)
    delete withVc.upstream.routerVc
    expect(renderer.problems(noVc, payout, parity)).to.deep.equal([`gas fills: "${withVc.name}" lacks the router's VC balance at its upstream block`])
  })

  it('refuses two rows that record one upstream block with different hashes or router balances', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const rows = [...fills.fills, ...fills.others].filter((r: any) => r.upstream)
    const pair = rows.flatMap((a: any, i: number) => rows.slice(i + 1).filter((b: any) => b.upstream.number === a.upstream.number).map((b: any) => [a.name, b.name]))[0]
    expect(pair, 'the committed report has two rows on one upstream block').to.not.equal(undefined)
    for (const [field, value] of [['hash', '0x' + '00'.repeat(32)], ['routerVc', '1']]) {
      const bad = clone(fills)
      const second = [...bad.fills, ...bad.others].find((r: any) => r.name === pair[1])
      second.upstream[field] = value
      const want = `gas: "${pair[0]}" and "${pair[1]}" record upstream block ${second.upstream.number} with different hashes or router balances`
      expect(renderer.problems(bad, payout, parity), field).to.deep.equal([want])
    }
    // A malformed balance is reported once, for its own row: it is never compared with the block's other rows.
    for (const name of pair)
      for (const value of ['0x0', '']) {
        const bad = clone(fills)
        const row = [...bad.fills, ...bad.others].find((r: any) => r.name === name)
        row.upstream.routerVc = value
        const kind = bad.fills.includes(row) ? 'gas fills' : 'gas others'
        expect(renderer.problems(bad, payout, parity), `${name} "${value}"`).to.deep.equal([`${kind}: "${name}" lacks the router's VC balance at its upstream block`])
      }
  })

  it('derives FILL_GAS from real-token rows only and refuses a real-token fill at the cap, a missing hop class, a missing synthetic flag or stale constants', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const again = reportCheck.deriveConstants(fills.fills)
    expect(again.problems).to.deep.equal([])
    expect(again.derived).to.deep.equal(fills.derived)
    // The synthetic row is capped and far above every real-token row, and stays out of FILL_GAS(1).
    const synthetic = fills.fills.filter((f: any) => f.synthetic)
    expect(synthetic.map((f: any) => [f.capped, f.hops])).to.deep.equal([[true, 1]])
    // A real-token fill that reaches the cap stops the derivation instead of vanishing from the baseline.
    const capped = clone(fills)
    const h3 = capped.fills.find((f: any) => !f.synthetic && f.hops === 3)
    // An internally consistent capped row (est 850,000: 1.25 × est is past the cap), so only the cap rule objects.
    const est = 850_000
    const x = est - h3.slack
    Object.assign(h3, { est, L: reportCheck.keeperLimit(est), capped: true, x, xAtEst: x, charged: reportCheck.chargedGas(x, 1_000_000) })
    expect(h3.L).to.equal(1_000_000)
    const d = reportCheck.deriveConstants(capped.fills)
    expect(d.problems).to.deep.equal([
      `gas fills: real-token fill "${h3.name}" reached the capped limit, which §8.1 keeps out of FILL_GAS(3)`,
      'gas fills: no real-token 3-hop fill below the cap, so FILL_GAS(3) is undefined',
    ])
    expect(renderer.problems(capped, payout, parity)).to.include.members(d.problems)
    // A row that does not say whether its token is synthetic.
    const unflagged = clone(fills)
    delete unflagged.fills[0].synthetic
    expect(renderer.problems(unflagged, payout, parity)).to.include(`gas fills: "${unflagged.fills[0].name}" synthetic is undefined, the manifest says false`)
    // Derived constants that no longer match the rows.
    const stale = clone(fills)
    stale.derived.FILL_GAS['2'] += 1000
    expect(renderer.problems(stale, payout, parity)).to.have.length(1)
    expect(renderer.problems(stale, payout, parity)[0]).to.match(/^gas derived: .* does not match the fill rows/)
  })

  it('binds each fill to its manifest hop count and synthetic status, so a live row cannot drop out of FILL_GAS', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    for (const c of CASES.fills) expect(fills.fills.find((f: any) => f.name === c.name)).to.include({ hops: c.hops, synthetic: c.synthetic })
    // A live 1-hop row marked synthetic would leave FILL_GAS(1) to the other rows: refused.
    const relabelled = clone(fills)
    const live = relabelled.fills.find((f: any) => f.hops === 1 && !f.synthetic)
    live.synthetic = true
    expect(renderer.problems(relabelled, payout, parity)).to.include.members([
      `gas fills: "${live.name}" synthetic is true, the manifest says false`,
    ])
    // A row moved to another hop class.
    const moved = clone(fills)
    const h2 = moved.fills.find((f: any) => f.hops === 2)
    h2.hops = 1
    expect(renderer.problems(moved, payout, parity)).to.include(`gas fills: "${h2.name}" has 1 hops, the manifest says 2`)
    // The synthetic row must not claim an upstream block.
    const claimed = clone(fills)
    const syn = claimed.fills.find((f: any) => f.synthetic)
    syn.upstream = claimed.fills[0].upstream
    expect(renderer.problems(claimed, payout, parity)).to.deep.equal([`gas fills: synthetic "${syn.name}" must have no upstream block`])
  })

  it('refuses numbers that contradict the report: a spare below 10,000, x differing at est and L, and broken §8.1 arithmetic', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const low = clone(payout)
    const k = Object.keys(low)[0]
    low[k].settlementSpare = 9_999
    expect(renderer.problems(fills, low, parity)).to.deep.equal([`payout: case "${k}" keeps 9999 gas, below the 10000 that §5.9 requires`])
    const exact = clone(payout)
    exact[k].settlementSpare = 10_000
    expect(renderer.problems(fills, exact, parity), 'exactly 10,000 meets §5.9').to.deep.equal([])
    const whole = clone(payout)
    whole[k].settlementSpare = whole[k].gasLimit
    expect(renderer.problems(fills, whole, parity)).to.deep.equal([`payout: case "${k}" keeps ${whole[k].gasLimit} gas of a ${whole[k].gasLimit} limit`])
    // Physical bounds, on rows whose other identities still hold: x above est, est above the cap, an informational x above its est.
    const over = clone(fills)
    const f0 = over.fills[0]
    Object.assign(f0, { x: f0.est + 1, xAtEst: f0.est + 1, slack: -1, charged: reportCheck.chargedGas(f0.est + 1, f0.L) })
    expect(renderer.problems(over, payout, parity)).to.deep.equal([`gas fills: "${f0.name}" executed ${f0.est + 1} gas, outside 1..est (${f0.est})`])
    const huge = clone(fills)
    const f1 = huge.fills[1]
    Object.assign(f1, { est: 1_000_001, L: 1_000_000, capped: true, slack: 1_000_001 - f1.x, charged: reportCheck.chargedGas(f1.x, 1_000_000) })
    expect(renderer.problems(huge, payout, parity)).to.deep.equal([`gas fills: "${f1.name}" est 1000001 is above the 1000000 cap, so no keeper limit passes`])
    const other = clone(fills)
    other.others[0].x = other.others[0].est + 1
    expect(renderer.problems(other, payout, parity)).to.deep.equal([`gas others: "${other.others[0].name}" executed ${other.others[0].x} gas, outside 1..est (${other.others[0].est})`])
    const drift = clone(fills)
    drift.fills[0].xAtEst += 1
    expect(renderer.problems(drift, payout, parity)).to.deep.equal([`gas fills: "${drift.fills[0].name}" executed ${drift.fills[0].xAtEst} gas at est but ${drift.fills[0].x} at L`])
    const charged = clone(fills)
    charged.fills[1].charged += 1
    expect(renderer.problems(charged, payout, parity)[0]).to.equal(`gas fills: "${charged.fills[1].name}" charged ${charged.fills[1].charged} is not x + floor((L − x) / 10)`)
    const limit = clone(fills)
    limit.fills[2].L += 1
    expect(renderer.problems(limit, payout, parity)[0]).to.match(/ L \d+ is not min\(ceil\(1\.25 × \d+\), 1000000\)$/)
    const slack = clone(fills)
    slack.fills[3].slack -= 1
    expect(renderer.problems(slack, payout, parity)[0]).to.equal(`gas fills: "${slack.fills[3].name}" slack ${slack.fills[3].slack} is not est − x`)
  })

  it('computes FILL_GAS in integers: 1.1 × 350,000 lands exactly on 385,000, where floating point gave 386,000', () => {
    expect(Math.ceil((350_000 * 1.1) / 1000) * 1000, 'the old floating-point expression').to.equal(386_000)
    expect(reportCheck.fillGas(350_000)).to.equal(385_000)
    expect(reportCheck.fillGas(350_001)).to.equal(386_000)
    // The reviewers' vectors: floating point gave 430,000 and 441,000.
    expect(reportCheck.fillGas(390_000)).to.equal(429_000)
    expect(reportCheck.fillGas(400_000)).to.equal(440_000)
    expect(reportCheck.fillGas(267_615)).to.equal(295_000) // the committed FILL_GAS(1)
    expect(reportCheck.fillGas(374_640)).to.equal(413_000) // FILL_GAS(2)
    expect(reportCheck.fillGas(480_256)).to.equal(529_000) // FILL_GAS(3)
    expect(reportCheck.fillGas(487_136)).to.equal(536_000) // FILL_GAS(3) from an earlier run (live pool state moves; 1.1 is the headroom)
    expect(reportCheck.keeperLimit(5)).to.equal(7)
    expect(reportCheck.keeperLimit(800_001)).to.equal(1_000_000)
    expect(reportCheck.chargedGas(762_551, 1_000_000)).to.equal(786_295)
  })

  it('refuses a parity file without its block hash or with a wrong difference', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const noHash = clone(parity)
    delete noHash.hash
    expect(renderer.problems(fills, payout, noHash)).to.deep.equal(['parity: the block hash is missing'])
    const diff = clone(parity)
    diff.rows[0].diff = 1
    expect(renderer.problems(fills, payout, diff)).to.deep.equal([`parity: "${diff.rows[0].name}" diff 1 is not hardhatFork − chain207`])
  })

  it('refuses a parity file missing a row', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const partial = clone(parity)
    const gone = partial.rows.pop().name
    expect(renderer.problems(fills, payout, partial)).to.deep.equal([`parity: missing case "${gone}"`])
  })

  it('the spec\'s §8.1 constants and the figures it quotes (§3, §5.9, §8.1) match the committed gas and payout reports', () => {
    const fills = read('gas-report.json')
    const spec = fs.readFileSync(path.join(DOCS, 'limit-order-settlement.md'), 'utf8')
    const num = (x: number) => x.toLocaleString('en-US')
    // Each pattern must match exactly once, so rewording the spec cannot silently skip a check.
    const once = (re: RegExp, what: string): RegExpMatchArray => {
      const all = [...spec.matchAll(new RegExp(re.source, 'g'))]
      expect(all.length, `${what}: matches in the spec`).to.equal(1)
      return all[0]
    }
    const parse = (s: string) => Number(s.replace(/,/g, ''))
    const fg = once(/`FILL_GAS\(1\) = ([0-9,]+)`, `FILL_GAS\(2\) = ([0-9,]+)` and `FILL_GAS\(3\) = ([0-9,]+)`, measured by #27/, 'FILL_GAS')
    expect([1, 2, 3].map((h) => parse(fg[h])), 'FILL_GAS(1..3)').to.deep.equal([1, 2, 3].map((h) => fills.derived.FILL_GAS[String(h)]))
    expect(parse(once(/`PAYOUT_SLACK = ([0-9,]+)`, measured by #27/, 'PAYOUT_SLACK')[1])).to.equal(fills.derived.PAYOUT_SLACK)
    const slack = once(/`PAYOUT_SLACK` is the \*\*smallest\*\* `est − x`, ([0-9,]+) \(an EOA payee; a contract payee with a plain `receive\(\)` measured ([0-9,]+)\)/, 'slack range')
    expect([parse(slack[1]), parse(slack[2])]).to.deep.equal([fills.derived.PAYOUT_SLACK, fills.derived.PAYOUT_SLACK_MAX])
    const maxEst = Math.max(...fills.fills.filter((f: any) => !f.synthetic).map((f: any) => f.est))
    expect(parse(once(/the largest measured estimate is ([0-9,]+)\)/, 'largest estimate')[1])).to.equal(maxEst)
    // The UI fee rule's worked example: 2 × BASE_GAS(2) × 40.98 gwei, without and with the provisional BATCH_GAS.
    const ui = once(/At today's ([0-9.]+) gwei, with #27's measured `FILL_GAS\(2\) = ([0-9,]+)`, that is about ([0-9.]+) VC \(([0-9.]+) VC when `tokenIn` is WVC, with the provisional `BATCH_GAS`\)/, 'UI example')
    const batch = parse(once(/`BATCH_GAS = ([0-9,]+)` \(\*\*provisional\*\*/, 'BATCH_GAS')[1])
    const fill2 = fills.derived.FILL_GAS['2']
    expect(parse(ui[2]), 'UI example FILL_GAS(2)').to.equal(fill2)
    const vc = (gas: number) => ((2 * gas * Number(ui[1])) / 1e9).toFixed(3)
    expect([ui[3], ui[4]], `UI example at ${num(fill2)} and ${num(fill2 + batch)} gas`).to.deep.equal([vc(fill2), vc(fill2 + batch)])
    // §3 placement cost: the range of the placeOrder rows' executed gas, and that range in VC at the quoted gas price.
    const placed = fills.others.filter((o: any) => o.name.startsWith('placeOrder')).map((o: any) => o.x)
    expect(placed.length, 'placeOrder rows').to.be.gt(0)
    const pc = once(/Measured by #27 at ([0-9,]+) to ([0-9,]+) executed gas \(the first order on a fresh contract costs most\), about ([0-9.]+) to ([0-9.]+) VC at today's ([0-9.]+) gwei/, 'placement cost')
    expect([parse(pc[1]), parse(pc[2])], 'placement gas range').to.deep.equal([Math.min(...placed), Math.max(...placed)])
    const pvc = (gas: number) => ((gas * Number(pc[5])) / 1e9).toFixed(3)
    expect([pc[3], pc[4]], 'placement VC range').to.deep.equal([pvc(Math.min(...placed)), pvc(Math.max(...placed))])
    // The same VC range, quoted again in "Why C".
    const why = once(/Placement costs a measured ([0-9.]+) to ([0-9.]+) VC \(§3\)/, '"Why C" placement cost')
    expect([why[1], why[2]], '"Why C" placement VC range').to.deep.equal([pvc(Math.min(...placed)), pvc(Math.max(...placed))])
    // §5.9 reserve: the smallest spare over the payout report's cases, and the case the spec names for it.
    const payout = read('gas-report-payout.json')
    const [lowestCase, lowest] = Object.entries(payout).sort((x: any, y: any) => x[1].settlementSpare - y[1].settlementSpare)[0] as [string, any]
    const reserve = once(/every §11 payout case at its lowest passing gas leaves at least ([0-9,]+), the smallest being an ERC-20 cancel paying a gas-burning EIP-7702 delegated EOA/, '§5.9 smallest spare')
    expect(parse(reserve[1]), '§5.9 smallest spare').to.equal(lowest.settlementSpare)
    expect(lowestCase, 'the case §5.9 names').to.equal('cancel/ERC-20/7702-burner')
    // §8.1 claims the Hardhat fork's lowest passing limits equal chain 207's own: evm-parity.json must show that.
    once(/the lowest passing gas limit on the Hardhat fork matches chain 207's own node exactly \(\[`evm-parity\.json`\]\(evm-parity\.json\)\)/, 'exact EVM parity')
    const parity = read('evm-parity.json')
    expect(parity.rows.length, 'parity rows').to.be.gt(0)
    for (const r of parity.rows) expect([r.hardhatFork, r.diff], `parity "${r.name}"`).to.deep.equal([r.chain207, 0])
  })

  it('renders the committed report exactly as committed', () => {
    const md = renderer.render(read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json'))
    expect(md).to.equal(fs.readFileSync(path.join(DOCS, 'gas-report.md'), 'utf8').replace(/\r\n/g, '\n'))
  })

  it('counts a test as passed only when it passed, across nested suites', () => {
    const outer = new Mocha.Suite('outer')
    const inner = Mocha.Suite.create(outer, 'inner')
    const a = new Mocha.Test('a', () => undefined)
    const b = new Mocha.Test('b', () => undefined)
    const c = new Mocha.Test('c', () => undefined)
    outer.addTest(a)
    inner.addTest(b)
    inner.addTest(c) // never runs, as with --grep
    const tracker = new PassTracker()
    tracker.watch(outer)
    const hook = (outer as any)._afterEach[0]
    a.state = 'passed'
    hook.fn.call({ currentTest: a })
    b.state = 'failed'
    hook.fn.call({ currentTest: b })
    expect(tracker.notPassed()).to.deep.equal(['did not pass: outer inner b', 'did not pass: outer inner c'])
    b.state = 'passed' // a retry that passes
    hook.fn.call({ currentTest: b })
    expect(tracker.notPassed()).to.deep.equal(['did not pass: outer inner c'])
  })

  it('never writes a report under docs/ from a spec: only write-report.js publishes there', () => {
    const file = path.join(DOCS, 'gas-report-payout.json')
    const before = fs.readFileSync(file)
    expect(() => writeReport(file, {}, [])).to.throw('publish docs/ reports with node scripts/limit-orders/write-report.js')
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
    // Where the file system ignores case, another spelling of the same folder is refused too.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const docs = path.resolve(DOCS, '..')
      const shouted = path.join(path.dirname(docs), path.basename(docs).toUpperCase(), 'limit-orders', 'gas-report-payout.json')
      expect(() => writeReport(shouted, {}, [])).to.throw('publish docs/ reports with node scripts/limit-orders/write-report.js')
      expect(fs.readFileSync(file).equals(before)).to.equal(true)
    }
  })

  it('compares report paths case-folded on Windows and macOS, and exactly elsewhere', () => {
    const root = path.resolve('/repo/docs')
    const upper = path.resolve('/repo/DOCS/limit-orders/gas-report.json')
    expect(insideDir(root, upper, 'win32')).to.equal(true)
    expect(insideDir(root, upper, 'darwin')).to.equal(true)
    expect(insideDir(root, upper, 'linux')).to.equal(false)
    expect(insideDir(root, root, 'linux')).to.equal(true)
    expect(insideDir(root, path.resolve('/repo/docs/x.json'), 'linux')).to.equal(true)
    expect(insideDir(root, path.resolve('/repo/docs-other/x.json'), 'win32')).to.equal(false)
    expect(insideDir(root, path.resolve('/repo/x.json'), 'win32')).to.equal(false)
    const top = path.parse(root).root // C:\ or /, which already ends in a separator
    expect(insideDir(top, root, 'win32')).to.equal(true)
    expect(insideDir(top, root, 'linux')).to.equal(true)
  })

  it('write-report.js refuses a run that produces no report and leaves the committed file as it was', function () {
    this.timeout(300_000)
    const file = path.join(DOCS, 'gas-report-payout.json')
    const before = fs.readFileSync(file)
    // A --grep that matches no payout test: the suite and its report hook never run.
    const run = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/limit-orders/write-report.js'), 'payout', '--grep', 'no test has this title'], {
      encoding: 'utf8',
    })
    expect(run.status, run.stdout + run.stderr).to.equal(1)
    expect(run.stderr).to.include('docs/limit-orders/gas-report-payout.json not written: the run wrote no report')
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
  })

  it('write-report.js refuses --no-compile, so a published report never measures stale artifacts', () => {
    const file = path.join(DOCS, 'gas-report-payout.json')
    const before = fs.readFileSync(file)
    const run = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/limit-orders/write-report.js'), 'payout', '--no-compile'], { encoding: 'utf8' })
    expect(run.status, run.stdout + run.stderr).to.equal(2)
    expect(run.stderr).to.include('docs/limit-orders/gas-report-payout.json not written: --no-compile is refused')
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
  })

  it('the payout writer waits for both suites: every payout passing while the probe suite did not run leaves an existing file as it was', function () {
    this.timeout(600_000)
    const file = path.join(os.tmpdir(), `lo-payout-sentinel-${process.pid}.json`)
    const sentinel = '{"sentinel": true}\n'
    fs.writeFileSync(file, sentinel)
    try {
      // Every payout test matches "VC payouts"; the gas-search probe test does not, so it is left out of the run.
      const run = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/run_hardhat_with_ts_node_files.js'), 'test', '--no-compile', '--grep', 'VC payouts', 'test/limit-orders/payout.spec.ts'], {
        cwd: path.join(__dirname, '../..'),
        encoding: 'utf8',
        env: { ...process.env, LO_PAYOUT_REPORT: file },
      })
      const out = run.stdout + run.stderr
      expect(out, out).to.match(/\b19 passing/) // every payout test passed; only the writer refused
      expect(out, out).to.match(/\b1 failing/)
      expect(run.status, out).to.not.equal(0)
      expect(out).to.include('did not pass: Gas search probes (spec §8.1 measurements) counts only a revert or out-of-gas')
      expect(fs.readFileSync(file, 'utf8')).to.equal(sentinel)
    } finally {
      fs.unlinkSync(file)
    }
  })

  it('writes nothing when there is a problem, and the data when there is none', () => {
    const file = path.join(os.tmpdir(), `lo-report-guard-${process.pid}.json`)
    try {
      expect(() => writeReport(file, { a: 1 }, ['did not pass: x'])).to.throw(`${file} was not written:\n  - did not pass: x`)
      expect(fs.existsSync(file)).to.equal(false)
      writeReport(file, { a: 1 }, [])
      expect(fs.readFileSync(file, 'utf8')).to.equal('{\n  "a": 1\n}\n')
    } finally {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    }
  })
})
