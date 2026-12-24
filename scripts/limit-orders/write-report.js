// Publishes a gas-report measurement file only from a successful, complete run:
//
//   node scripts/limit-orders/write-report.js payout   # docs/limit-orders/gas-report-payout.json, local
//   node scripts/limit-orders/write-report.js gas      # docs/limit-orders/gas-report.json, needs a chain-207 RPC
//                                                      # (VINUSWAP_RPC_URL; LO_FORK_BLOCK pins it on an archive node)
//
// It runs the spec with its report variable pointing at a fresh temporary file, and replaces the committed file only
// when the run exits 0 (no failed test or hook), the run wrote that file, and report-check.js finds nothing missing.
// Otherwise the committed file stays as it was and this exits non-zero. Pass extra mocha arguments after the kind;
// a --grep that leaves a case out is refused too, because the spec's own guard then writes nothing. --no-compile is
// refused: the run always compiles first, so a published report measures the current contract, not stale artifacts.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { gasProblems, payoutProblems } = require('./report-check')

const root = path.join(__dirname, '../..')
const KINDS = {
  payout: { spec: 'test/limit-orders/payout.spec.ts', env: 'LO_PAYOUT_REPORT', out: 'docs/limit-orders/gas-report-payout.json', check: payoutProblems, extraEnv: {} },
  gas: { spec: 'test/limit-orders/gas-report.fork.spec.ts', env: 'LO_GAS_REPORT', out: 'docs/limit-orders/gas-report.json', check: gasProblems, extraEnv: { LO_FORK: '1' } },
}

function main() {
  const [kind, ...mochaArgs] = process.argv.slice(2)
  const k = KINDS[kind]
  if (!k) {
    console.error(`usage: node scripts/limit-orders/write-report.js <${Object.keys(KINDS).join('|')}> [mocha args]`)
    process.exit(2)
  }
  if (mochaArgs.includes('--no-compile')) {
    console.error(`${k.out} not written: --no-compile is refused, a published report must measure freshly compiled contracts`)
    process.exit(2)
  }
  const tmp = path.join(os.tmpdir(), `lo-${kind}-report-${process.pid}-${Date.now()}.json`)
  const fail = (why) => {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    console.error(`${k.out} not written: ${why}`)
    process.exit(1)
  }
  const run = spawnSync(process.execPath, [path.join(root, 'scripts/run_hardhat_with_ts_node_files.js'), 'test', ...mochaArgs, k.spec], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...k.extraEnv, [k.env]: tmp },
  })
  if (run.error) fail(run.error.message)
  if (run.status !== 0) fail(`the run exited with ${run.status}`)
  if (!fs.existsSync(tmp)) fail('the run wrote no report (a suite that writes it did not run)')
  const data = JSON.parse(fs.readFileSync(tmp, 'utf8'))
  const problems = k.check(data)
  if (problems.length) fail(`\n  - ${problems.join('\n  - ')}`)
  fs.copyFileSync(tmp, path.join(root, k.out))
  fs.unlinkSync(tmp)
  console.log(`wrote ${k.out}`)
}

main()
