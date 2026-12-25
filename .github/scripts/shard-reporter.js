// Mocha reporter for the CI test shards (.github/scripts/test-shards.js). It prints exactly what Mocha's spec reporter
// prints, and also writes a JSON file (path in TEST_SHARD_TIMES) with:
//   loaded:  the test files Mocha actually loaded suites from, relative to the repo root;
//   seconds: for each of those files, the time its top-level suites took (hooks included).
// hardhat.config.ts selects this reporter only when TEST_SHARD_TIMES is set, so `npm test` is unchanged elsewhere.
'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..', '..')
// Extend the Mocha that Hardhat runs (hardhat may bundle its own, newer than the repo's top-level mocha).
const hardhatDir = path.dirname(require.resolve('hardhat/package.json', { paths: [ROOT] }))
const Mocha = require(require.resolve('mocha', { paths: [hardhatDir] }))
const { EVENT_RUN_BEGIN, EVENT_RUN_END, EVENT_SUITE_BEGIN, EVENT_SUITE_END } = Mocha.Runner.constants

const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/')

class ShardReporter extends Mocha.reporters.Spec {
  constructor(runner, options) {
    super(runner, options)
    const out = process.env.TEST_SHARD_TIMES
    if (!out) throw new Error('shard-reporter needs TEST_SHARD_TIMES (the JSON file to write)')
    const ms = new Map()
    const started = new Map()
    let loaded = []
    const topLevel = (s) => s.parent && s.parent.root && s.file
    runner.once(EVENT_RUN_BEGIN, () => {
      loaded = [...new Set(runner.suite.suites.map((s) => s.file).filter(Boolean).map(rel))]
    })
    runner.on(EVENT_SUITE_BEGIN, (s) => {
      if (topLevel(s)) started.set(s, Date.now())
    })
    runner.on(EVENT_SUITE_END, (s) => {
      if (!topLevel(s) || !started.has(s)) return
      const f = rel(s.file)
      ms.set(f, (ms.get(f) ?? 0) + Date.now() - started.get(s))
    })
    runner.once(EVENT_RUN_END, () => {
      const seconds = Object.fromEntries(loaded.map((f) => [f, Math.round((ms.get(f) ?? 0) / 100) / 10]))
      fs.writeFileSync(out, JSON.stringify({ loaded, seconds }, null, 2) + '\n')
    })
  }
}

module.exports = ShardReporter
