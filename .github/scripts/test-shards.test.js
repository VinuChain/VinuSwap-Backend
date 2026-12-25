// Unit tests for test-shards.js: the split (`assign`) and the coverage check the "Compile & test" job relies on
// (`verify`). Run with `node --test .github/scripts/test-shards.test.js`; shard 1's static checks run them on every PR.
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

delete process.env.GITHUB_STEP_SUMMARY // keep verify's table out of the CI job summary
const { SHARD1_EXTRA, assign, weightOf, counts, verify, testScriptProblem, parseShardCount } = require('./test-shards.js')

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
  const base = { total: 3, allFiles: all, pending: 0, failing: 0, exitCode: 0 }
  return [
    { ...base, shard: 1, files: ['test/core/UniswapV3Pool.swaps.spec.ts'], passing: 240 },
    { ...base, shard: 2, files: ['test/a.spec.ts', 'test/shared/utilities.ts'], passing: 10 },
    { ...base, shard: 3, files: ['test/b.spec.ts', 'test/c.spec.ts'], passing: 5 },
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
  // The 44 s swaps file goes to the empty shard 2 and the three 15 s default specs to shard 1 (which starts at
  // SHARD1_EXTRA); the near-zero helper then joins the lighter shard 2.
  assert.deepEqual(plan.map((s) => s.files), [
    ['test/a.spec.ts', 'test/b.spec.ts', 'test/c.spec.ts'],
    ['test/core/UniswapV3Pool.swaps.spec.ts', 'test/shared/utilities.ts'],
  ])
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
  assert.equal(weightOf('test/core/UniswapV3Pool.swaps.spec.ts'), 44)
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
  assert.match(out, /\*\*5 of 5 \(4 spec files\)\*\* \| \*\*255\*\*/)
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
}
for (const [name, [mutate, problem]] of Object.entries(failures)) {
  test(`verify fails on ${name}`, () => {
    const { code, out } = verifyReports(mutate(goodReports()))
    assert.equal(code, 1, out)
    assert.match(out, problem)
  })
}

test('testScriptProblem accepts only the single Hardhat test command, with the tracer off', () => {
  const cmd = 'node scripts/run_hardhat_with_ts_node_files.js test --disabletracer'
  assert.equal(testScriptProblem(cmd), null)
  assert.equal(testScriptProblem(`${cmd} --bail`), null)
  for (const bad of [`${cmd} && node other.js`, `${cmd} test/a.spec.ts`, `${cmd}; true`, `${cmd} | tee log`, 'hardhat test', undefined]) {
    assert.notEqual(testScriptProblem(bad), null, String(bad))
  }
  // --disabletracer is required: it overrides --trace and the -v flags, so a shard can't trace even if one is added
  const bare = 'node scripts/run_hardhat_with_ts_node_files.js test'
  for (const traced of [bare, `${bare} --trace`, `${bare} --trace-error`]) {
    assert.match(testScriptProblem(traced), /--disabletracer/, traced)
  }
  assert.equal(testScriptProblem(`${cmd} --trace`), null) // tracing stays off: --disabletracer wins
})

test('parseShardCount rejects anything but a positive integer', () => {
  assert.equal(parseShardCount('5'), 5)
  for (const bad of ['0', '-1', '2.5', 'abc', '']) assert.throws(() => parseShardCount(bad), /bad shard count/)
})
