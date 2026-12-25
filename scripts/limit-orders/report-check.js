// Completeness and consistency checks for the three gas-report measurement files (docs/limit-orders/gas-report.md's
// evidence). The spec hooks run them before writing, write-report.js runs them before publishing, and
// gas-report-md.js runs them before rendering. So a failed, retried-away or --grep-filtered run can never drop a case
// (for example the lowest-spare payout) from the published figures, and the report can never state something its
// numbers contradict. The expected cases, with each fill's hop count and synthetic status, are in report-cases.json.
const fs = require('fs')
const path = require('path')

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'report-cases.json'), 'utf8'))

// Spec §5.9: the settlement keeps at least this much gas when a payout returns.
const MIN_SPARE = 10_000
// Spec §8.1: the keeper's gas limit is capped here.
const MAX_FILL_GAS = 1_000_000

const isInt = (v) => Number.isSafeInteger(v) && v >= 0
const isHash = (v) => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v)
const isWei = (v) => typeof v === 'string' && /^[0-9]+$/.test(v)

// §8.1 in integer arithmetic: L = min(ceil(1.25 est), MAX_FILL_GAS), charged = x + floor((L - x) / 10), and
// FILL_GAS = ceil(1.1 × max charged) rounded up to the next 1,000, which is ceil(11 × max / 10,000) × 1,000.
const keeperLimit = (est) => Math.min(Math.floor((5 * est + 3) / 4), MAX_FILL_GAS)
const chargedGas = (x, L) => x + Math.floor((L - x) / 10)
const fillGas = (maxCharged) => Math.floor((11 * maxCharged + 9_999) / 10_000) * 1_000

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

// gas-report-payout.json: { [case]: { gasLimit, settlementSpare } }, every spare at least MIN_SPARE.
function payoutProblems(payout) {
  if (!payout || typeof payout !== 'object' || Array.isArray(payout)) return ['payout: not an object of cases']
  const problems = caseProblems('payout', Object.keys(payout), CASES.payout)
  for (const [k, v] of Object.entries(payout)) {
    if (!v || !isInt(v.gasLimit) || !isInt(v.settlementSpare)) problems.push(`payout: case "${k}" lacks an integer gasLimit and settlementSpare`)
    else if (v.settlementSpare < MIN_SPARE) problems.push(`payout: case "${k}" keeps ${v.settlementSpare} gas, below the ${MIN_SPARE} that §5.9 requires`)
    else if (v.settlementSpare >= v.gasLimit) problems.push(`payout: case "${k}" keeps ${v.settlementSpare} gas of a ${v.gasLimit} limit`)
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
    if (rows.length) FILL_GAS[h] = fillGas(Math.max(...rows.map((r) => r.charged)))
    else problems.push(`gas fills: no real-token ${h}-hop fill below the cap, so FILL_GAS(${h}) is undefined`)
  }
  const slacks = baseline.map((r) => r.slack)
  if (!slacks.length) problems.push('gas fills: no real-token fill below the cap, so PAYOUT_SLACK is undefined')
  return {
    derived: { FILL_GAS, PAYOUT_SLACK: Math.min(...slacks), PAYOUT_SLACK_MAX: Math.max(...slacks) },
    problems,
  }
}

// gas-report.json: fills and others. Each fill matches its manifest entry (hops, synthetic), its numbers satisfy the
// §8.1 arithmetic, and x is the same mined at est and at L (the report says so, and PAYOUT_SLACK relies on it). A
// real-token row and every placement or cancel row names the upstream block it forked from (number, hash, and the
// router's VC balance there in wei, which the fork then sets to 0); a synthetic row has none. Rows that name the same
// upstream block must record the same hash and router balance for it.
function gasProblems(report) {
  if (!report || !Array.isArray(report.fills) || !Array.isArray(report.others)) return ['gas: fills and others must be arrays']
  const problems = [
    ...caseProblems('gas fills', report.fills.map((f) => f.name), CASES.fills.map((c) => c.name)),
    ...caseProblems('gas others', report.others.map((o) => o.name), CASES.others),
  ]
  const upstreamProblem = (kind, r, synthetic) => {
    if (synthetic) return r.upstream === null ? null : `${kind}: synthetic "${r.name}" must have no upstream block`
    if (!r.upstream || !isInt(r.upstream.number) || !isHash(r.upstream.hash)) return `${kind}: "${r.name}" lacks an upstream block number and hash`
    if (!isWei(r.upstream.routerVc)) return `${kind}: "${r.name}" lacks the router's VC balance at its upstream block`
    return null
  }
  for (const f of report.fills) {
    const ints = ['hops', 'est', 'L', 'x', 'charged', 'xAtEst'].filter((k) => !isInt(f[k]))
    for (const k of ints) problems.push(`gas fills: "${f.name}" lacks an integer ${k}`)
    const want = CASES.fills.find((c) => c.name === f.name)
    if (want) {
      if (f.hops !== want.hops) problems.push(`gas fills: "${f.name}" has ${f.hops} hops, the manifest says ${want.hops}`)
      if (f.synthetic !== want.synthetic) problems.push(`gas fills: "${f.name}" synthetic is ${f.synthetic}, the manifest says ${want.synthetic}`)
      const u = upstreamProblem('gas fills', f, want.synthetic)
      if (u) problems.push(u)
    }
    if (ints.length) continue
    // Physical bounds: the fill passed at est, so it executed at most est; a keeper never sends more than the cap.
    if (f.x < 1 || f.x > f.est) problems.push(`gas fills: "${f.name}" executed ${f.x} gas, outside 1..est (${f.est})`)
    if (f.est > MAX_FILL_GAS) problems.push(`gas fills: "${f.name}" est ${f.est} is above the ${MAX_FILL_GAS} cap, so no keeper limit passes`)
    if (f.L !== keeperLimit(f.est)) problems.push(`gas fills: "${f.name}" L ${f.L} is not min(ceil(1.25 × ${f.est}), ${MAX_FILL_GAS})`)
    if (f.capped !== (f.L === MAX_FILL_GAS)) problems.push(`gas fills: "${f.name}" capped flag does not match L`)
    if (f.charged !== chargedGas(f.x, f.L)) problems.push(`gas fills: "${f.name}" charged ${f.charged} is not x + floor((L − x) / 10)`)
    if (f.slack !== f.est - f.x) problems.push(`gas fills: "${f.name}" slack ${f.slack} is not est − x`)
    if (f.xAtEst !== f.x) problems.push(`gas fills: "${f.name}" executed ${f.xAtEst} gas at est but ${f.x} at L`)
  }
  for (const o of report.others) {
    for (const k of ['est', 'x']) if (!isInt(o[k])) problems.push(`gas others: "${o.name}" lacks an integer ${k}`)
    if (isInt(o.est) && isInt(o.x) && (o.x < 1 || o.x > o.est)) problems.push(`gas others: "${o.name}" executed ${o.x} gas, outside 1..est (${o.est})`)
    const u = upstreamProblem('gas others', o, false)
    if (u) problems.push(u)
  }
  const blocks = new Map()
  for (const r of [...report.fills, ...report.others]) {
    if (!r.upstream || !isInt(r.upstream.number) || !isHash(r.upstream.hash) || !isWei(r.upstream.routerVc)) continue // reported above
    const first = blocks.get(r.upstream.number)
    if (!first) blocks.set(r.upstream.number, r)
    else if (first.upstream.hash !== r.upstream.hash || first.upstream.routerVc !== r.upstream.routerVc)
      problems.push(`gas: "${first.name}" and "${r.name}" record upstream block ${r.upstream.number} with different hashes or router balances`)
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

// evm-parity.json: { block, hash, rows: [{ name, chain207, hardhatFork, diff }] }
function parityProblems(parity) {
  if (!parity || !isInt(parity.block) || !Array.isArray(parity.rows)) return ['parity: block and rows missing']
  const problems = caseProblems('parity', parity.rows.map((r) => r.name), CASES.parity)
  if (!isHash(parity.hash)) problems.push('parity: the block hash is missing')
  for (const r of parity.rows) {
    if (!isInt(r.chain207) || !isInt(r.hardhatFork)) problems.push(`parity: "${r.name}" lacks integer gas figures`)
    else if (r.diff !== r.hardhatFork - r.chain207) problems.push(`parity: "${r.name}" diff ${r.diff} is not hardhatFork − chain207`)
  }
  return problems
}

module.exports = { CASES, MIN_SPARE, caseProblems, chargedGas, deriveConstants, fillGas, gasProblems, keeperLimit, parityProblems, payoutProblems }
