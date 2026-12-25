#!/usr/bin/env node
// Splits the Hardhat test suite across the CI shards of .github/workflows/test.yml, and checks afterwards that the
// shards together ran every test file exactly once.
//
//   node .github/scripts/test-shards.js run <shard> <total> <report.json>
//     Asks Hardhat for the files `npm test` would run (its own test-file discovery, so a new test file is picked up
//     with no change here), assigns them to <total> shards, runs this shard's files with `npm test -- <files>` (the
//     unsharded command, which runs without hardhat-tracer; see testScriptProblem) and writes <report.json>. Mocha runs
//     with .github/scripts/shard-reporter.js (same output as the spec reporter), so the report also lists the files
//     Mocha actually loaded and each file's time. Exits with the test run's exit code, or 1 if the run exited 0 without
//     printing Mocha's summary or without writing the reporter's file.
//
//   node .github/scripts/test-shards.js verify <reports-dir>
//     Reads every shard's report and fails unless each shard 1..total reported, all saw the same file list, every
//     file was assigned to exactly one shard, no shard failed, and every shard given spec files ran (passed or
//     marked pending) at least one test. Each shard's Mocha must have loaded exactly its assigned spec files (and no
//     file it wasn't assigned), with a time for each. Prints the per-shard counts and times, and every file's time.
//
//   node .github/scripts/test-shards.js plan <total>
//     Prints the split into <total> shards with estimated runtimes, without running anything (for tuning WEIGHTS).
//
// For spec files, `verify` checks what Mocha loaded and ran, from the reporter's file. For the other files a shard is
// assigned (helpers such as test/shared/utilities.ts, which hold no tests), "assigned" stands in for "ran" because
// `run` refuses to start unless package.json's test script is the single Hardhat test command (see
// testScriptProblem): then the files appended to `npm test --` are exactly the files Mocha loads. Unit tests:
// .github/scripts/test-shards.test.js (run in shard 1's static checks).
//
// The split is longest-file-first onto the least-loaded shard, using the runtimes below (seconds, measured from CI
// logs). They only balance the shards: a file missing from the table gets a default weight and still runs, so a
// stale table costs time, never coverage. Update it when a file's runtime changes a lot.
'use strict'

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const os = require('os')

const WEIGHTS = {
  // Median seconds per file over three single-job runs of the whole suite without hardhat-tracer (#121): jobs
  // 160169108211, 160169108544 and 160169108572 of run 51808912471, timed by the shard reporter (#122). Files under
  // 1 s get 0.5. The same file varies by about half between runners (holder: 61-93 s).
  'test/owner-actions/holder.spec.ts': 66,
  'test/limit-orders/LimitOrderSettlement.fuzz.spec.ts': 29.5,
  'test/core/UniswapV3Pool.spec.ts': 16,
  'test/limit-orders/report-guard.spec.ts': 13,
  // Re-measured after #96 rewrote it: median of jobs in run 51820585805 (12.0, 11.1, 10.0 s).
  'test/pool.spec.ts': 11,
  'test/owner-actions/states.spec.ts': 10.5,
  'test/periphery/NonfungiblePositionManager.spec.ts': 9,
  'test/limit-orders/payout.spec.ts': 8.5,
  'test/core/UniswapV3Pool.swaps.spec.ts': 7.5,
  'test/limit-orders/fee-floor.spec.ts': 7.5,
  'test/limit-orders/handover.spec.ts': 6.5,
  'test/periphery/SwapRouter.spec.ts': 5.5,
  'test/limit-orders/LimitOrderSettlement.spec.ts': 4,
  'test/vinuswap-deltas.spec.ts': 3.5,
  'test/limit-orders/LimitOrderSettlement.threats.spec.ts': 3,
  'test/sdk.spec.ts': 3,
  'test/limit-orders/verify-input.spec.ts': 2,
  'test/core/UniswapV3Factory.spec.ts': 1.5,
  'test/scripts.spec.ts': 1.5,
  'test/limit-orders/rpc-proxy.spec.ts': 1,
  'test/periphery/NonfungibleTokenPositionDescriptor.spec.ts': 1,
  'test/core/UniswapV3Router.spec.ts': 0.5,
  'test/deployment-records.spec.ts': 0.5,
  'test/limit-orders/LimitOrderSettlement.abi.spec.ts': 0.5,
  'test/limit-orders/LimitOrderSettlement.fork.spec.ts': 0.5,
  'test/limit-orders/fork-helpers.spec.ts': 0.5,
  'test/limit-orders/gas-report.fork.spec.ts': 0.5,
  'test/limit-orders/handover.fork.spec.ts': 0.5,
  'test/limit-orders/strict-rpc.spec.ts': 0.5,
  // #93 deletes this spec. Kept until then: only files that exist are looked up, so the entry is harmless after it,
  // and without it the 0 s file would get the 15 s default.
  'test/periphery/shared/formatSqrtRatioX96.spec.ts': 0.5,
}
const DEFAULT_SPEC_WEIGHT = 15 // an unknown file that looks like a test file
const DEFAULT_OTHER_WEIGHT = 0.1 // helpers under test/ that Hardhat also loads (shared/, fixtures)
// Shard 1 also runs the static checks (typecheck, contract sizes, audit guard, purity check, this script's unit tests;
// see test.yml), about 7 s on CI, so the split starts it with that load.
const SHARD1_EXTRA = 7

const ROOT = path.resolve(__dirname, '..', '..')
const SPEC_RE = /\.(spec|test)\.[cm]?[jt]s$/
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/')

function weightOf(file) {
  if (Object.prototype.hasOwnProperty.call(WEIGHTS, file)) return WEIGHTS[file]
  return SPEC_RE.test(file) ? DEFAULT_SPEC_WEIGHT : DEFAULT_OTHER_WEIGHT
}

// Deterministic: the same file list always gives the same split, so every shard computes it independently.
function assign(files, total) {
  const shards = Array.from({ length: total }, (_, i) => ({ load: i === 0 ? SHARD1_EXTRA : 0, files: [] }))
  const order = [...files].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : a > b ? 1 : 0))
  for (const file of order) {
    let best = shards[0]
    for (const s of shards) if (s.load < best.load) best = s
    best.files.push(file)
    best.load += weightOf(file)
  }
  // Keep Hardhat's own file order inside each shard.
  return shards.map((s) => ({ load: s.load, files: files.filter((f) => s.files.includes(f)) }))
}

async function discover() {
  process.chdir(ROOT)
  const fromRoot = (m) => require(require.resolve(m, { paths: [ROOT] }))
  // Load the TypeScript config the way Hardhat's CLI does (internal/cli/cli.js) before creating the runtime.
  const ts = fromRoot('hardhat/internal/core/typescript-support')
  if (ts.willRunWithTypescript(undefined)) ts.loadTsNode(undefined, false)
  const hre = fromRoot('hardhat')
  const files = (await hre.run('test:get-test-files', { testFiles: [] })).map(rel)
  if (files.length === 0) throw new Error('Hardhat found no test files')
  return files
}

function counts(output) {
  // eslint-disable-next-line no-control-regex
  const text = output.replace(/\x1b\[[0-9;]*m/g, '')
  const last = (word) => {
    const all = [...text.matchAll(new RegExp(`^\\s*(\\d+) ${word}\\b`, 'gm'))]
    return all.length ? Number(all[all.length - 1][1]) : null
  }
  return { passing: last('passing'), pending: last('pending') ?? 0, failing: last('failing') ?? 0 }
}

// `run` appends this shard's files to `npm test --`. That only runs exactly those files if the test script is one
// Hardhat test invocation with flags only: no second command (`&& node x` would receive the files instead), no file
// arguments of its own and no shell operators.
const TEST_SCRIPT_RE = /^node scripts\/run_hardhat_with_ts_node_files\.js test(?:\s+--?[A-Za-z][\w-]*)*$/

// It must also pass no flag that loads hardhat-tracer (scripts/tracer-request.js): hardhat.config.ts loads the plugin
// only for those, and loaded, even switched off with --disabletracer, its hooks make the full suite take 2.6-2.9x as
// long (#121). A shard that traced every transaction ran several times slower still, and its runner died while tracing
// (shard 1 of run 51741546105, while sharding: #88 and #90). The shard reporter also checks, inside the test process,
// that the plugin wasn't loaded, so verify catches it however it got loaded.
function testScriptProblem(script) {
  if (typeof script === 'string' && TEST_SCRIPT_RE.test(script.trim())) {
    // Required here, not at the top: the "Compile & test" job checks out only .github/scripts to run verify.
    const { TRACER_FLAGS } = require('../../scripts/tracer-request')
    const flags = script.trim().split(/\s+/).filter((a) => TRACER_FLAGS.includes(a))
    if (flags.length === 0) return null
    return `package.json "test" is ${JSON.stringify(script)}; ${flags.join(' ')} would load hardhat-tracer, and the ` +
      'test shards must run without it (see the note above testScriptProblem).'
  }
  return `package.json "test" is ${JSON.stringify(script)}; the test shards need it to be the single Hardhat command ` +
    `(node scripts/run_hardhat_with_ts_node_files.js test [--flags]). Update TEST_SCRIPT_RE in ${rel(__filename)} ` +
    'if the new command still runs exactly the files appended to it.'
}

function parseShardCount(arg) {
  const n = Number(arg)
  if (!Number.isInteger(n) || n < 1) throw new Error(`bad shard count ${arg}`)
  return n
}

function runFiles(files, timesFile) {
  return new Promise((resolve) => {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const child = spawn(npm, ['test', '--', ...files], {
      cwd: ROOT,
      // hardhat.config.ts selects .github/scripts/shard-reporter.js when this is set.
      env: { ...process.env, TEST_SHARD_TIMES: timesFile },
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    })
    let out = ''
    child.stdout.on('data', (d) => {
      process.stdout.write(d)
      out += d
    })
    child.stderr.on('data', (d) => process.stderr.write(d))
    child.on('error', (e) => {
      console.error(e)
      resolve({ exitCode: 1, out })
    })
    child.on('close', (code, signal) => resolve({ exitCode: code ?? (signal ? 1 : 0), out }))
  })
}

async function run(shardArg, totalArg, reportFile) {
  const total = parseShardCount(totalArg)
  const shard = Number(shardArg)
  if (!Number.isInteger(shard) || shard < 1 || shard > total) throw new Error(`bad shard ${shardArg}/${totalArg}`)
  const problem = testScriptProblem(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts?.test)
  if (problem) throw new Error(problem)
  const allFiles = await discover()
  const plan = assign(allFiles, total)
  const mine = plan[shard - 1]
  console.log(`Shard ${shard}/${total}: ${mine.files.length} of ${allFiles.length} files (estimated ${Math.round(mine.load)} s)`)
  plan.forEach((s, i) => console.log(`  shard ${i + 1}: ~${Math.round(s.load)} s, ${s.files.length} files`))
  for (const f of mine.files) console.log(`  - ${f}`)

  const report = {
    shard, total, allFiles, files: mine.files, estimate: mine.load,
    passing: 0, pending: 0, failing: 0, exitCode: 0, loaded: [], seconds: {},
  }
  // `npm test --` with no files would run the whole suite, so an empty shard runs nothing.
  if (mine.files.length > 0) {
    const timesFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'test-shard-')), 'times.json')
    const { exitCode, out } = await runFiles(mine.files, timesFile)
    const c = counts(out)
    Object.assign(report, c, { exitCode })
    if (exitCode === 0 && c.passing === null) {
      console.error('The test run exited 0 but printed no "N passing" summary')
      report.exitCode = 1
    }
    const times = readTimes(timesFile)
    if (times) Object.assign(report, times)
    else {
      // Without the list of loaded files, verify can't tell which files ran: never report success.
      console.error(`The test run wrote no per-file times to ${timesFile} (was the shard reporter replaced?)`)
      report.loaded = null
      if (report.exitCode === 0) report.exitCode = 1
    }
    fs.rmSync(path.dirname(timesFile), { recursive: true, force: true })
  }
  fs.writeFileSync(path.resolve(reportFile), JSON.stringify(report, null, 2) + '\n')
  return report.exitCode
}

function readTimes(file) {
  try {
    const t = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(t.loaded) || !t.seconds || typeof t.seconds !== 'object') return null
    return { loaded: t.loaded, seconds: t.seconds, tracerLoaded: t.tracerLoaded }
  } catch {
    return null
  }
}

// Checks one shard's record of what Mocha actually ran against what it was assigned.
function loadedProblems(r) {
  if (!Array.isArray(r.loaded)) return [`shard ${r.shard} did not report which files Mocha loaded`]
  const problems = []
  for (const f of r.loaded) if (!r.files.includes(f)) problems.push(`shard ${r.shard} loaded ${f}, which it was not assigned`)
  for (const f of r.files) {
    if (SPEC_RE.test(f) && !r.loaded.includes(f)) {
      problems.push(`shard ${r.shard} was assigned ${f}, but Mocha loaded no tests from it (no top-level describe or it)`)
    }
  }
  // #121: hardhat-tracer must not be loaded in a shard's test process (see scripts/tracer-request.js).
  if (r.loaded.length > 0 && r.tracerLoaded !== false) {
    problems.push(r.tracerLoaded
      ? `shard ${r.shard} ran with hardhat-tracer loaded; the test shards must run without it (scripts/tracer-request.js)`
      : `shard ${r.shard} did not report whether hardhat-tracer was loaded`)
  }
  for (const f of r.loaded) {
    if (typeof r.seconds?.[f] !== 'number') problems.push(`shard ${r.shard} reported no time for ${f} (none of its tests started)`)
  }
  return problems
}

const shardSeconds = (r) => Object.values(r.seconds ?? {}).reduce((n, s) => n + s, 0)

function verify(dir) {
  const reports = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
  const problems = []
  if (reports.length === 0) problems.push(`no shard reports in ${dir}`)
  const total = reports[0]?.total
  const ref = JSON.stringify(reports[0]?.allFiles)
  const seen = new Map()
  for (const r of reports) {
    if (r.total !== total) problems.push(`shard ${r.shard} reports ${r.total} shards, shard ${reports[0].shard} reports ${total}`)
    if (JSON.stringify(r.allFiles) !== ref) problems.push(`shard ${r.shard} discovered a different test file list`)
    if (seen.has(r.shard)) problems.push(`shard ${r.shard} reported twice`)
    seen.set(r.shard, r)
    if (r.exitCode !== 0) problems.push(`shard ${r.shard} exited ${r.exitCode}`)
    if (r.failing !== 0) problems.push(`shard ${r.shard} has ${r.failing} failing`)
    // A shard given spec files must have run tests from them (fork-only specs count as pending, so pending is allowed).
    if (r.files.some((f) => SPEC_RE.test(f)) && (r.passing ?? 0) + (r.pending ?? 0) === 0) {
      problems.push(`shard ${r.shard} was given spec files but ran no tests`)
    }
    problems.push(...loadedProblems(r))
  }
  for (let i = 1; i <= (total ?? 0); i++) if (!seen.has(i)) problems.push(`shard ${i} did not report`)
  const ran = new Map()
  for (const r of reports) for (const f of r.files) ran.set(f, [...(ran.get(f) ?? []), r.shard])
  const all = reports[0]?.allFiles ?? []
  const specCount = all.filter((f) => SPEC_RE.test(f)).length
  for (const f of all) {
    const where = ran.get(f) ?? []
    if (where.length !== 1) problems.push(`${f} ran in ${where.length} shards (${where.join(', ') || 'none'})`)
  }
  for (const f of ran.keys()) if (!all.includes(f)) problems.push(`${f} ran but is not in Hardhat's test file list`)

  const rows = [...seen.values()].sort((a, b) => a.shard - b.shard)
  const sum = (k) => rows.reduce((n, r) => n + (r[k] ?? 0), 0)
  if (sum('passing') === 0) problems.push('no test passed')
  const secs = rows.map(shardSeconds)
  const est = rows.map((r) => r.estimate ?? 0)
  const spread = (xs) => (xs.length ? Math.max(...xs) - Math.min(...xs) : 0)
  const lines = [
    '| Shard | Files | Planned s | Measured s | Passing | Pending | Failing |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r, i) => `| ${r.shard}/${r.total} | ${r.files.length} | ${Math.round(est[i])} | ${Math.round(secs[i])} | ${r.passing} | ${r.pending} | ${r.failing} |`),
    `| **All** | **${ran.size} of ${all.length} (${specCount} spec files)** | **${Math.round(est.reduce((a, b) => a + b, 0))}** | **${Math.round(secs.reduce((a, b) => a + b, 0))}** | **${sum('passing')}** | **${sum('pending')}** | **${sum('failing')}** |`,
    '',
    `Spread between shards: ${Math.round(spread(secs))} s measured, ${Math.round(spread(est))} s planned. ` +
      '(Measured: time Mocha spent in each shard\'s files. Planned: WEIGHTS, plus SHARD1_EXTRA in shard 1 for its static checks.)',
  ]
  const perFile = rows
    .flatMap((r) => Object.entries(r.seconds ?? {}).map(([f, s]) => ({ f, s, w: weightOf(f) })))
    .sort((a, b) => b.s - a.s || (a.f < b.f ? -1 : 1))
  const fileTable = [
    '<details><summary>Per-file times (seconds; compare with WEIGHTS when retuning)</summary>',
    '',
    '| File | Measured | Weight |',
    '| --- | --- | --- |',
    ...perFile.map(({ f, s, w }) => `| ${f} | ${s} | ${w} |`),
    '',
    '</details>',
  ]
  const summary =
    lines.join('\n') + '\n\n' + fileTable.join('\n') + '\n' +
    (problems.length ? '\nProblems:\n' + problems.map((p) => `- ${p}`).join('\n') + '\n' : '')
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Test shards\n\n' + summary)
  return problems.length ? 1 : 0
}

async function main() {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'run' && args.length === 3) return run(...args)
  if (mode === 'verify' && args.length === 1) return verify(args[0])
  if (mode === 'plan' && args.length === 1) {
    const total = parseShardCount(args[0])
    assign(await discover(), total).forEach((s, i) => console.log(`shard ${i + 1}: ~${Math.round(s.load)} s\n  ${s.files.join('\n  ')}`))
    return 0
  }
  console.error('usage: test-shards.js run <shard> <total> <report.json> | verify <reports-dir> | plan <total>')
  return 2
}

module.exports = { WEIGHTS, SHARD1_EXTRA, assign, weightOf, counts, verify, loadedProblems, readTimes, testScriptProblem, parseShardCount }

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e)
      process.exit(1)
    }
  )
}
