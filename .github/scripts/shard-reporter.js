// Mocha reporter for the CI test shards (.github/scripts/test-shards.js). It prints exactly what Mocha's spec reporter
// prints, and also writes a JSON file (path in TEST_SHARD_TIMES) with:
//   loaded:  the test files Mocha loaded tests from (top-level suites or bare top-level it() calls), relative to the
//            repo root;
//   seconds: for each loaded file Mocha ran or skipped tests in, the time they took: its top-level suites (hooks
//            included) plus its bare top-level tests; skipped tests count as 0 s. A file Mocha neither ran nor skipped
//            a test in (an empty describe, a grep that matches nothing) gets no time, and test-shards.js verify
//            reports it;
//   tracerLoaded: whether hardhat-tracer was loaded in this test process (its module in require.cache, or hre.tracer
//            set). The shards must run without it (#121: its hooks make the full suite take 2.6-2.9x as long even switched off), and
//            verify fails a shard unless this is false.
// hardhat.config.ts selects this reporter only when TEST_SHARD_TIMES is set, so `npm test` is unchanged elsewhere.
'use strict'

const fs = require('fs')
const path = require('path')

// Read the output path once, when Mocha loads the reporter (before any spec file), and remove it from the
// environment: specs that start a child Hardhat run (report-guard.spec.ts, write-report.js) pass process.env on, and
// the child would select this reporter too and overwrite the shard's file. Removing it here rather than in the
// constructor matters: specs that save process.env when they load (scripts.spec.ts) would put it back.
const OUT = process.env.TEST_SHARD_TIMES
delete process.env.TEST_SHARD_TIMES

const ROOT = path.resolve(__dirname, '..', '..')
// Extend the Mocha that Hardhat runs (hardhat may bundle its own, newer than the repo's top-level mocha).
const hardhatDir = path.dirname(require.resolve('hardhat/package.json', { paths: [ROOT] }))
const Mocha = require(require.resolve('mocha', { paths: [hardhatDir] }))
const { EVENT_RUN_BEGIN, EVENT_RUN_END, EVENT_SUITE_BEGIN, EVENT_SUITE_END, EVENT_TEST_BEGIN, EVENT_TEST_END } =
  Mocha.Runner.constants

const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/')
// Checked at the end of the run, so a spec or a late require that loads the plugin is caught too.
const tracerLoaded = () =>
  Object.keys(require.cache).some((k) => /[\\/]node_modules[\\/]hardhat-tracer[\\/]/.test(k)) ||
  (global.hre !== undefined && global.hre.tracer !== undefined)

class ShardReporter extends Mocha.reporters.Spec {
  constructor(runner, options) {
    super(runner, options)
    if (!OUT) throw new Error('shard-reporter needs TEST_SHARD_TIMES (the JSON file to write)')
    const ms = new Map()
    const started = new Map()
    let loaded = []
    // A top-level suite, or a test written directly at the top of a file: neither nests in the other, so no time
    // counts twice.
    const topLevel = (x) => x.parent && x.parent.root && x.file
    const begin = (x) => {
      if (topLevel(x)) started.set(x, Date.now())
    }
    // A skipped bare it() ends without beginning: it counts as 0 s, like a describe.skip. (An empty describe sends
    // no end at all, so its file still gets no time.)
    const end = (x) => {
      if (!topLevel(x)) return
      const now = Date.now()
      const f = rel(x.file)
      ms.set(f, (ms.get(f) ?? 0) + now - (started.get(x) ?? now))
    }
    runner.once(EVENT_RUN_BEGIN, () => {
      const root = runner.suite
      loaded = [...new Set([...root.suites, ...root.tests].map((x) => x.file).filter(Boolean).map(rel))]
    })
    runner.on(EVENT_SUITE_BEGIN, begin)
    runner.on(EVENT_SUITE_END, end)
    runner.on(EVENT_TEST_BEGIN, begin)
    runner.on(EVENT_TEST_END, end)
    runner.once(EVENT_RUN_END, () => {
      const seconds = Object.fromEntries([...ms].map(([f, t]) => [f, Math.round(t / 100) / 10]))
      fs.writeFileSync(OUT, JSON.stringify({ loaded, seconds, tracerLoaded: tracerLoaded() }, null, 2) + '\n')
    })
  }
}

module.exports = ShardReporter
