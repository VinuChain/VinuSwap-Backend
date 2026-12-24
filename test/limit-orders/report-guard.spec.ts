// The gas report's evidence files are written and rendered only from complete, passing runs
// (scripts/limit-orders/report-check.js, shared/report-guard.ts, scripts/limit-orders/gas-report-md.js).
import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Mocha from 'mocha'
import { PassTracker, reportCheck, writeReport } from './shared/report-guard'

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
    expect(fills.fills.map((f: any) => f.name)).to.have.members(CASES.fills)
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
    expect(renderer.problems(noBlock, payout, parity)).to.deep.equal([`gas fills: "${forked.name}" has no upstream fork block`])
    const badHash = clone(fills)
    badHash.others[0].upstream = { number: 1, hash: '0x1234' }
    expect(renderer.problems(badHash, payout, parity)).to.deep.equal([`gas others: "${badHash.others[0].name}" lacks an upstream block number and hash`])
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
    Object.assign(h3, { L: 1_000_000, capped: true })
    const d = reportCheck.deriveConstants(capped.fills)
    expect(d.problems).to.deep.equal([
      `gas fills: real-token fill "${h3.name}" reached the capped limit, which §8.1 keeps out of FILL_GAS(3)`,
      'gas fills: no real-token 3-hop fill below the cap, so FILL_GAS(3) is undefined',
    ])
    expect(renderer.problems(capped, payout, parity)).to.include.members(d.problems)
    // A row that does not say whether its token is synthetic.
    const unflagged = clone(fills)
    delete unflagged.fills[0].synthetic
    expect(renderer.problems(unflagged, payout, parity)).to.include(`gas fills: "${unflagged.fills[0].name}" does not say whether its token is synthetic`)
    // Derived constants that no longer match the rows.
    const stale = clone(fills)
    stale.derived.FILL_GAS['2'] += 1000
    expect(renderer.problems(stale, payout, parity)).to.have.length(1)
    expect(renderer.problems(stale, payout, parity)[0]).to.match(/^gas derived: .* does not match the fill rows/)
  })

  it('refuses a parity file missing a row', () => {
    const [fills, payout, parity] = [read('gas-report.json'), read('gas-report-payout.json'), read('evm-parity.json')]
    const partial = clone(parity)
    const gone = partial.rows.pop().name
    expect(renderer.problems(fills, payout, partial)).to.deep.equal([`parity: missing case "${gone}"`])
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
