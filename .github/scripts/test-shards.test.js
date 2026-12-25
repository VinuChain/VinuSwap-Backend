// Unit tests for test-shards.js: the split (`assign`) and the coverage check the "Compile & test" job relies on
// (`verify`). Run with `node --test .github/scripts/test-shards.test.js`; shard 1's static checks run them on every PR.
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

delete process.env.GITHUB_STEP_SUMMARY // keep verify's table out of the CI job summary
const { WEIGHTS, SHARD1_EXTRA, assign, weightOf, counts, verify, loadedProblems, readTimes, testScriptProblem, parseShardCount } = require('./test-shards.js')

const FILES = [
  'test/a.spec.ts',
  'test/b.spec.ts',
  'test/c.spec.ts',
  'test/core/UniswapV3Pool.swaps.spec.ts',
  'test/shared/utilities.ts',
]

// Writes one JSON report per entry into a fresh directory, runs verify on it (silenced) and returns its exit code
// and printed output.
function verifyReports(reports) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-shards-'))
  try {
    reports.forEach((r, i) => fs.writeFileSync(path.join(dir, `r${i}.json`), JSON.stringify(r)))
    const log = console.log
    let out = ''
    console.log = (s) => (out += s + '\n')
    try {
      return { code: verify(dir), out }
    } finally {
      console.log = log
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// A correct set of reports for FILES split over 3 shards.
function goodReports() {
  const all = FILES
  const base = { total: 3, allFiles: all, pending: 0, failing: 0, exitCode: 0, tracerLoaded: false }
  // `loaded` lists the files Mocha loaded suites from: a helper with no describe isn't there.
  return [
    { ...base, shard: 1, files: ['test/core/UniswapV3Pool.swaps.spec.ts'], passing: 240, estimate: 74,
      loaded: ['test/core/UniswapV3Pool.swaps.spec.ts'], seconds: { 'test/core/UniswapV3Pool.swaps.spec.ts': 70.2 } },
    { ...base, shard: 2, files: ['test/a.spec.ts', 'test/shared/utilities.ts'], passing: 10, estimate: 15.5,
      loaded: ['test/a.spec.ts'], seconds: { 'test/a.spec.ts': 12 } },
    { ...base, shard: 3, files: ['test/b.spec.ts', 'test/c.spec.ts'], passing: 5, estimate: 30,
      loaded: ['test/b.spec.ts', 'test/c.spec.ts'], seconds: { 'test/b.spec.ts': 20.4, 'test/c.spec.ts': 9.6 } },
  ]
}

test('assign puts every file in exactly one shard, deterministically', () => {
  for (const total of [1, 2, 3, 5, 8]) {
    const plan = assign(FILES, total)
    assert.equal(plan.length, total)
    assert.deepEqual(plan.flatMap((s) => s.files).sort(), [...FILES].sort())
    assert.deepEqual(assign([...FILES].reverse(), total).map((s) => s.files.sort()), plan.map((s) => [...s.files].sort()))
  }
})

test('assign keeps Hardhat order inside a shard and balances by weight', () => {
  const plan = assign(FILES, 2)
  for (const s of plan) assert.deepEqual(s.files, FILES.filter((f) => s.files.includes(f)))
  // Heaviest first onto the lighter shard: the three 15 s default specs go to shard 2, shard 1 (which starts at
  // SHARD1_EXTRA = 7), shard 2; then the 7.5 s swaps file and the near-zero helper join the lighter shard 1.
  assert.deepEqual(plan.map((s) => s.files), [
    ['test/b.spec.ts', 'test/core/UniswapV3Pool.swaps.spec.ts', 'test/shared/utilities.ts'],
    ['test/a.spec.ts', 'test/c.spec.ts'],
  ])
  assert.deepEqual(plan.map((s) => s.load), [SHARD1_EXTRA + 15 + weightOf('test/core/UniswapV3Pool.swaps.spec.ts') + weightOf('test/shared/utilities.ts'), 30])
})

test('shard 1 starts with the static checks it also runs', () => {
  assert.ok(SHARD1_EXTRA > 0)
  const plan = assign(['test/x.spec.ts', 'test/y.spec.ts'], 2)
  // Two equal files: the first goes to the empty shard 2, the second to shard 1 (load SHARD1_EXTRA < 15).
  assert.equal(plan[0].load, SHARD1_EXTRA + 15)
  assert.equal(plan[1].load, 15)
  assert.equal(assign([], 3)[0].load, SHARD1_EXTRA)
})

test('weightOf gives unknown spec files a default weight and helpers a tiny one', () => {
  assert.equal(weightOf('test/core/UniswapV3Pool.swaps.spec.ts'), WEIGHTS['test/core/UniswapV3Pool.swaps.spec.ts'])
  assert.equal(typeof WEIGHTS['test/core/UniswapV3Pool.swaps.spec.ts'], 'number')
  assert.equal(weightOf('test/new-thing.spec.ts'), 15)
  assert.equal(weightOf('test/new-thing.test.js'), 15)
  assert.ok(weightOf('test/shared/fixtures.ts') < 1)
})

test('counts reads the last mocha summary, ignoring colour codes', () => {
  assert.deepEqual(counts('  \x1b[32m 12 passing\x1b[0m (3s)\n  2 pending\n  1 failing\n'), { passing: 12, pending: 2, failing: 1 })
  assert.deepEqual(counts('no summary here'), { passing: null, pending: 0, failing: 0 })
})

test('verify accepts a complete, passing set of reports', () => {
  const { code, out } = verifyReports(goodReports())
  assert.equal(code, 0, out)
  assert.match(out, /\*\*5 of 5 \(4 spec files\)\*\* \| \*\*120\*\* \| \*\*112\*\* \| \*\*255\*\*/)
  assert.match(out, /Spread between shards: 58 s measured, 59 s planned/)
  // every loaded file's time, longest first, next to its weight
  // (the weight column comes from WEIGHTS, so build it with weightOf rather than hard-coding a value that retuning moves)
  const swapsWeight = weightOf('test/core/UniswapV3Pool.swaps.spec.ts')
  assert.ok(
    out.includes(`| test/core/UniswapV3Pool.swaps.spec.ts | 70.2 | ${swapsWeight} |\n| test/b.spec.ts | 20.4 | ${weightOf('test/b.spec.ts')} |`),
    out
  )
})

test('loadedProblems accepts an empty shard and a helper that defines no suite', () => {
  assert.deepEqual(loadedProblems({ shard: 4, files: [], loaded: [], seconds: {} }), [])
  assert.deepEqual(loadedProblems(goodReports()[1]), [])
})

test('readTimes returns null for a missing or malformed times file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-shards-'))
  try {
    const f = path.join(dir, 'times.json')
    assert.equal(readTimes(f), null)
    fs.writeFileSync(f, '{"loaded": "x"}')
    assert.equal(readTimes(f), null)
    fs.writeFileSync(f, '{"loaded": ["test/a.spec.ts"], "seconds": {"test/a.spec.ts": 1.5}}')
    assert.deepEqual(readTimes(f), { loaded: ['test/a.spec.ts'], seconds: { 'test/a.spec.ts': 1.5 }, tracerLoaded: undefined })
    fs.writeFileSync(f, '{"loaded": [], "seconds": {}, "tracerLoaded": false}')
    assert.deepEqual(readTimes(f), { loaded: [], seconds: {}, tracerLoaded: false })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('verify accepts a shard whose only tests are pending (fork-only specs)', () => {
  const r = goodReports()
  Object.assign(r[2], { passing: 0, pending: 3 })
  assert.equal(verifyReports(r).code, 0)
})

// Each case must fail with its own problem line, so a test cannot pass on another check's failure.
const failures = {
  'no reports at all': [() => [], /no shard reports/],
  'a missing shard': [(r) => r.slice(0, 2), /shard 3 did not report/],
  'a missing shard that had no files': [
    (r) => r.map((x) => ({ ...x, total: 4 })), // shard 4 of 4 (empty) never reported
    /shard 4 did not report/,
  ],
  'a shard reported twice': [(r) => [...r, r[0]], /shard 1 reported twice/],
  'a file run in two shards': [(r) => (r[2].files.push('test/a.spec.ts'), r), /test\/a\.spec\.ts ran in 2 shards/],
  'a file run in no shard': [(r) => ((r[2].files = ['test/b.spec.ts']), r), /test\/c\.spec\.ts ran in 0 shards/],
  'a file outside the discovered list': [(r) => (r[2].files.push('test/other.spec.ts'), r), /other\.spec\.ts ran but is not/],
  'a failing test': [(r) => ((r[1].failing = 1), r), /shard 2 has 1 failing/],
  'a non-zero exit with no failing count': [(r) => ((r[1].exitCode = 1), r), /shard 2 exited 1/],
  'shards that discovered different files': [(r) => ((r[1].allFiles = FILES.slice(1)), r), /shard 2 discovered a different/],
  'shards that disagree on the shard count': [(r) => ((r[1].total = 4), r), /shard 2 reports 4 shards/],
  'a shard given spec files that ran no tests': [(r) => ((r[2].passing = 0), r), /shard 3 was given spec files but ran no tests/],
  'no test passing anywhere': [(r) => (r.forEach((x) => ((x.passing = 0), (x.pending = 1))), r), /no test passed/],
  'a shard that reported no loaded files': [(r) => ((r[2].loaded = null), r), /shard 3 did not report which files Mocha loaded/],
  'a shard whose Mocha loaded a file it was not assigned': [
    (r) => (r[2].loaded.push('test/a.spec.ts'), (r[2].seconds['test/a.spec.ts'] = 1), r),
    /shard 3 loaded test\/a\.spec\.ts, which it was not assigned/,
  ],
  'an assigned spec file Mocha loaded nothing from': [
    (r) => ((r[2].loaded = ['test/b.spec.ts']), r),
    /shard 3 was assigned test\/c\.spec\.ts, but Mocha loaded no tests from it/,
  ],
  'a shard that ran with hardhat-tracer loaded': [(r) => ((r[1].tracerLoaded = true), r), /shard 2 ran with hardhat-tracer loaded/],
  'a shard that did not say whether hardhat-tracer was loaded': [
    (r) => (delete r[1].tracerLoaded, r),
    /shard 2 did not report whether hardhat-tracer was loaded/,
  ],
  'a loaded file with no time': [(r) => (delete r[2].seconds['test/c.spec.ts'], r), /shard 3 reported no time for test\/c\.spec\.ts/],
}
for (const [name, [mutate, problem]] of Object.entries(failures)) {
  test(`verify fails on ${name}`, () => {
    const { code, out } = verifyReports(mutate(goodReports()))
    assert.equal(code, 1, out)
    assert.match(out, problem)
  })
}

test('testScriptProblem accepts only the single Hardhat test command, with no flag that loads hardhat-tracer', () => {
  const cmd = 'node scripts/run_hardhat_with_ts_node_files.js test'
  assert.equal(testScriptProblem(cmd), null)
  assert.equal(testScriptProblem(`${cmd} --bail`), null)
  for (const bad of [`${cmd} && node other.js`, `${cmd} test/a.spec.ts`, `${cmd}; true`, `${cmd} | tee log`, 'hardhat test', undefined]) {
    assert.notEqual(testScriptProblem(bad), null, String(bad))
  }
  // every tracer flag, --disabletracer included, loads the plugin (#121)
  for (const flag of ['--trace', '--trace-error', '--fulltrace', '--vvvv', '--disabletracer', '--gascost']) {
    assert.match(testScriptProblem(`${cmd} --bail ${flag}`), /would load hardhat-tracer/, flag)
  }
})

test('tracerRequested loads hardhat-tracer only for its flags and tasks, never for a near miss', () => {
  const { TRACER_FLAGS, TRACER_TASKS, tracerRequested } = require('../../scripts/tracer-request')
  for (const flag of TRACER_FLAGS) assert.equal(tracerRequested(['test', 'test/a.spec.ts', flag]), true, flag)
  assert.equal(tracerRequested(['test', '--opcodes', 'SSTORE']), true)
  // global options before the task: their values are skipped, so the task is still found
  assert.equal(tracerRequested(['--network', 'vinu', 'trace', '--hash', '0x01']), true)
  assert.equal(tracerRequested(['--config', 'hardhat.config.ts', '--verbose', 'decode', '--data', '0x01']), true)
  for (const task of TRACER_TASKS) assert.equal(tracerRequested([task, '--hash', '0x01']), true, task)
  for (const argv of [
    [],
    ['test'],
    ['test', '--no-compile', '--bail', 'test/trace.spec.ts'],
    ['test', '--grep', 'VC payouts'],
    // a task's name as a value, not in the task position (test titles contain both words)
    ['test', '--grep', 'trace'],
    ['test', '--grep', 'decode'],
    ['--network', 'trace', 'test'],
    ['run', 'scripts/decode', '--network', 'vinu'],
    // Hardhat has no --flag=value form and rejects this; it loads nothing
    ['test', '--print=json'],
    ['compile'],
    ['run', 'scripts/limit-orders/deploy.ts', '--network', 'vinu'],
    ['verify', '--network', 'vinu', '0x01'],
    ['node'],
    // misspellings and lookalikes load nothing (Hardhat then rejects the unknown flag)
    ['test', '--traces'],
    ['test', '--tracer'],
    ['test', '-trace'],
    ['test', '--traceError'],
    ['test', '--TRACE'],
    ['test', '--disable-tracer'],
    ['test', '--vvvvv'],
    ['test', 'trace.spec.ts'],
  ]) {
    assert.equal(tracerRequested(argv), false, argv.join(' '))
  }
})

// The "Compile & test" job checks out only .github/scripts (sparse checkout) and runs verify there.
test('verify runs from a checkout of .github/scripts alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-shards-sparse-'))
  try {
    fs.cpSync(__dirname, path.join(dir, '.github', 'scripts'), { recursive: true })
    const reports = path.join(dir, 'reports')
    fs.mkdirSync(reports)
    goodReports().forEach((r, i) => fs.writeFileSync(path.join(reports, `r${i}.json`), JSON.stringify(r)))
    const env = { ...process.env }
    delete env.GITHUB_STEP_SUMMARY
    const r = require('child_process').spawnSync(process.execPath, [path.join(dir, '.github', 'scripts', 'test-shards.js'), 'verify', reports], { encoding: 'utf8', env })
    assert.equal(r.status, 0, r.stderr + r.stdout)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('parseShardCount rejects anything but a positive integer', () => {
  assert.equal(parseShardCount('5'), 5)
  for (const bad of ['0', '-1', '2.5', 'abc', '']) assert.throws(() => parseShardCount(bad), /bad shard count/)
})

// The real reporter, run under Hardhat's Mocha in a fresh node process (the reporter reads TEST_SHARD_TIMES once, when
// it is loaded). Needs node_modules (CI's shard 1 has it). Returns Mocha's failure count and the times file, if any.
// The child fakes the clock: Date.now() (which only the reporter calls; Mocha uses new Date()) advances only when a
// fixture calls tick(ms), so the times are exact and no pause on a slow runner can change them.
const { spawnSync } = require('child_process')
const ROOT = path.resolve(__dirname, '..', '..')
const RUN_MOCHA = `
  const path = require('path')
  const [root, reporter, ...files] = process.argv.slice(1)
  const hardhatDir = path.dirname(require.resolve('hardhat/package.json', { paths: [root] }))
  const Mocha = require(require.resolve('mocha', { paths: [hardhatDir] }))
  const mocha = new Mocha({ reporter })
  if (reporter !== 'spec' && 'TEST_SHARD_TIMES' in process.env) throw new Error('TEST_SHARD_TIMES left in the environment')
  for (const f of files) mocha.addFile(f)
  let now = 0
  Date.now = () => now
  globalThis.tick = (ms) => { now += ms }
  Mocha.reporters.Base.consoleLog = () => {} // the spec reporter's output
  mocha.run((failures) => process.stdout.write(JSON.stringify({ failures })))
`
function runReporter(dir, files, reporter = require.resolve('./shard-reporter.js')) {
  const times = path.join(dir, 'times.json')
  fs.rmSync(times, { force: true })
  const env = { ...process.env }
  delete env.TEST_SHARD_TIMES
  if (reporter !== 'spec') env.TEST_SHARD_TIMES = times
  const r = spawnSync(process.execPath, ['-e', RUN_MOCHA, ROOT, reporter, ...files.map((f) => path.join(dir, f))], {
    env,
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  const { failures } = JSON.parse(r.stdout)
  return { failures, times: fs.existsSync(times) ? JSON.parse(fs.readFileSync(times, 'utf8')) : null }
}
const SPECS = {
  // Two top-level suites, one nested suite and a slow before hook: 0.6 + 0.2 + 0.5 + 0.3 = 1.6 s. Leaving the hook
  // out gives 1.0, counting the nested suite twice 2.1, keeping only the last suite 0.3, milliseconds 1600.
  'timed.spec.js': `
    describe('first', () => {
      before(() => tick(600))
      it('a', () => tick(200))
      describe('nested', () => { it('b', () => tick(500)) })
    })
    describe('second', () => { it('c', () => tick(300)) })`,
  'bare.spec.js': "it('bare', () => tick(300))",
  'bare-skipped.spec.js': "it.skip('bare and skipped', () => {})",
  'skipped.spec.js': "describe.skip('skipped', () => { it('never runs', () => {}) })",
  'empty.spec.js': "describe('empty', () => {})",
  // Specs that start a child Hardhat run pass process.env on (report-guard.spec.ts): the variable must be gone.
  'env.spec.js': `
    const seen = process.env.TEST_SHARD_TIMES
    describe('env', () => { it('has no TEST_SHARD_TIMES', () => { if (seen !== undefined) throw new Error(seen) }) })`,
  'failing.spec.js': `
    describe('failing test', () => { it('throws', () => { throw new Error('boom') }) })
    describe('failing hook', () => { before(() => { throw new Error('hook boom') }); it('never runs', () => {}) })`,
  'helper.js': 'module.exports = 1',
  // #121: the shards must run without hardhat-tracer; the reporter reports it if the plugin's module was loaded or
  // hre.tracer is set. (The real plugin can't load outside Hardhat, so these stand in for it.)
  'tracer-hre.spec.js': "global.hre = { tracer: {} }; it('sets hre.tracer', () => {})",
  'tracer-module.spec.js': `
    const path = require('path')
    require.cache[path.join(process.cwd(), 'node_modules', 'hardhat-tracer', 'dist', 'src', 'index.js')] = {}
    it('puts hardhat-tracer in require.cache', () => {})`,
}

test('shard-reporter lists the files Mocha loaded and times each one that started', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-reporter-'))
  try {
    for (const [f, src] of Object.entries(SPECS)) fs.writeFileSync(path.join(dir, f), src + '\n')
    const relDir = path.relative(ROOT, dir).split(path.sep).join('/')
    const at = (f) => `${relDir}/${f}`

    const passing = ['timed.spec.js', 'bare.spec.js', 'bare-skipped.spec.js', 'skipped.spec.js', 'empty.spec.js', 'env.spec.js', 'helper.js']
    const { failures, times } = runReporter(dir, passing)
    assert.equal(failures, 0)
    assert.ok(times, 'the reporter wrote no file')
    const { loaded, seconds } = times
    assert.equal(times.tracerLoaded, false)
    // helper.js defines no tests, so it is not loaded; empty.spec.js is loaded but none of its tests started.
    const specs = ['timed.spec.js', 'bare.spec.js', 'bare-skipped.spec.js', 'skipped.spec.js', 'empty.spec.js', 'env.spec.js']
    assert.deepEqual([...loaded].sort(), specs.map(at).sort())
    assert.deepEqual(seconds, {
      [at('timed.spec.js')]: 1.6,
      [at('bare.spec.js')]: 0.3,
      [at('bare-skipped.spec.js')]: 0,
      [at('skipped.spec.js')]: 0,
      [at('env.spec.js')]: 0,
    })
    // verify reports the file none of whose tests started
    assert.match(loadedProblems({ shard: 1, files: loaded, loaded, seconds }).join('\n'), /reported no time for .*empty\.spec\.js/)

    // A failing test and a failing hook: the reporter changes no failure count, and still writes its file.
    const failing = ['failing.spec.js', 'timed.spec.js']
    const plain = runReporter(dir, failing, 'spec')
    const shard = runReporter(dir, failing)
    assert.equal(plain.failures, 2)
    assert.equal(shard.failures, plain.failures)
    assert.deepEqual([...shard.times.loaded].sort(), failing.map(at).sort())
    assert.deepEqual(Object.keys(shard.times.seconds).sort(), failing.map(at).sort())

    for (const f of ['tracer-hre.spec.js', 'tracer-module.spec.js']) {
      const traced = runReporter(dir, [f])
      assert.equal(traced.failures, 0)
      assert.equal(traced.times.tracerLoaded, true, f)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
