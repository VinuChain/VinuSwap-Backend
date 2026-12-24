// Completeness checks for the three gas-report measurement files (docs/limit-orders/gas-report.md's evidence).
// The spec hooks that write gas-report.json and gas-report-payout.json run them before writing, and
// gas-report-md.js runs them before rendering, so a failed, retried-away or --grep-filtered run can never drop a case
// (for example the lowest-spare payout) from the published figures. The expected cases are in report-cases.json.
const fs = require('fs')
const path = require('path')

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'report-cases.json'), 'utf8'))

const isInt = (v) => Number.isSafeInteger(v) && v >= 0
const isHash = (v) => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v)

// Every expected case exactly once, and nothing else.
function caseProblems(kind, actual, expected) {
  const problems = []
  const seen = new Set()
  for (const a of actual) {
    if (seen.has(a)) problems.push(`${kind}: duplicate case "${a}"`)
    seen.add(a)
  }
  for (const e of expected) if (!seen.has(e)) problems.push(`${kind}: missing case "${e}"`)
  for (const a of seen) if (!expected.includes(a)) problems.push(`${kind}: unexpected case "${a}"`)
  return problems
}

// gas-report-payout.json: { [case]: { gasLimit, settlementSpare } }
function payoutProblems(payout) {
  if (!payout || typeof payout !== 'object' || Array.isArray(payout)) return ['payout: not an object of cases']
  const problems = caseProblems('payout', Object.keys(payout), CASES.payout)
  for (const [k, v] of Object.entries(payout)) {
    if (!v || !isInt(v.gasLimit) || !isInt(v.settlementSpare)) problems.push(`payout: case "${k}" lacks an integer gasLimit and settlementSpare`)
  }
  return problems
}

// The §8.1 constants from the fill rows. FILL_GAS(h) and the PAYOUT_SLACK range come from the real-token fills only
// (synthetic: false); a synthetic row (the gas-burning test token) only checks the formula at the cap. §8.1 keeps
// capped fills out of the baseline, so a real-token fill at the cap would leave its baseline understated: it is a
// problem, not something to drop silently. So is a hop count with no real-token fill.
function deriveConstants(fills) {
  const problems = []
  const real = fills.filter((f) => f.synthetic === false)
  for (const f of real) if (f.capped) problems.push(`gas fills: real-token fill "${f.name}" reached the capped limit, which §8.1 keeps out of FILL_GAS(${f.hops})`)
  const baseline = real.filter((f) => !f.capped)
  const FILL_GAS = {}
  for (const h of [1, 2, 3]) {
    const rows = baseline.filter((f) => f.hops === h)
    if (rows.length) FILL_GAS[h] = Math.ceil((Math.max(...rows.map((r) => r.charged)) * 1.1) / 1000) * 1000
    else problems.push(`gas fills: no real-token ${h}-hop fill below the cap, so FILL_GAS(${h}) is undefined`)
  }
  const slacks = baseline.map((r) => r.slack)
  if (!slacks.length) problems.push('gas fills: no real-token fill below the cap, so PAYOUT_SLACK is undefined')
  return {
    derived: { FILL_GAS, PAYOUT_SLACK: Math.min(...slacks), PAYOUT_SLACK_MAX: Math.max(...slacks) },
    problems,
  }
}

// gas-report.json: fills and others, each fork-measured row with the upstream block it forked from.
function gasProblems(report) {
  if (!report || !Array.isArray(report.fills) || !Array.isArray(report.others)) return ['gas: fills and others must be arrays']
  const problems = [
    ...caseProblems('gas fills', report.fills.map((f) => f.name), CASES.fills),
    ...caseProblems('gas others', report.others.map((o) => o.name), CASES.others),
  ]
  const upstreamProblem = (kind, r) => {
    if (r.upstream === null) return r.synthetic === true ? null : `${kind}: "${r.name}" has no upstream fork block`
    if (!r.upstream || !isInt(r.upstream.number) || !isHash(r.upstream.hash)) return `${kind}: "${r.name}" lacks an upstream block number and hash`
    return null
  }
  for (const f of report.fills) {
    for (const k of ['hops', 'est', 'L', 'x', 'charged', 'xAtEst']) if (!isInt(f[k])) problems.push(`gas fills: "${f.name}" lacks an integer ${k}`)
    if (!Number.isSafeInteger(f.slack)) problems.push(`gas fills: "${f.name}" lacks an integer slack`)
    if (typeof f.synthetic !== 'boolean') problems.push(`gas fills: "${f.name}" does not say whether its token is synthetic`)
    if (typeof f.capped !== 'boolean' || f.capped !== (f.L === 1_000_000)) problems.push(`gas fills: "${f.name}" capped flag does not match L`)
    const u = upstreamProblem('gas fills', f)
    if (u) problems.push(u)
  }
  for (const o of report.others) {
    for (const k of ['est', 'x']) if (!isInt(o[k])) problems.push(`gas others: "${o.name}" lacks an integer ${k}`)
    const u = upstreamProblem('gas others', o)
    if (u) problems.push(u)
  }
  const d = report.derived || {}
  for (const h of ['1', '2', '3']) if (!d.FILL_GAS || !isInt(d.FILL_GAS[h])) problems.push(`gas derived: FILL_GAS(${h}) missing`)
  if (!isInt(d.PAYOUT_SLACK) || !isInt(d.PAYOUT_SLACK_MAX)) problems.push('gas derived: PAYOUT_SLACK range missing')
  if (!problems.length) {
    const again = deriveConstants(report.fills)
    problems.push(...again.problems)
    if (JSON.stringify(again.derived) !== JSON.stringify({ FILL_GAS: d.FILL_GAS, PAYOUT_SLACK: d.PAYOUT_SLACK, PAYOUT_SLACK_MAX: d.PAYOUT_SLACK_MAX }))
      problems.push(`gas derived: ${JSON.stringify(d)} does not match the fill rows (${JSON.stringify(again.derived)})`)
  }
  return problems
}

// evm-parity.json: { block, rows: [{ name, chain207, hardhatFork }] }
function parityProblems(parity) {
  if (!parity || !isInt(parity.block) || !Array.isArray(parity.rows)) return ['parity: block and rows missing']
  const problems = caseProblems('parity', parity.rows.map((r) => r.name), CASES.parity)
  for (const r of parity.rows) if (!isInt(r.chain207) || !isInt(r.hardhatFork)) problems.push(`parity: "${r.name}" lacks integer gas figures`)
  return problems
}

module.exports = { CASES, caseProblems, deriveConstants, payoutProblems, gasProblems, parityProblems }
