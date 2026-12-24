// solidity-coverage options for the limit-order coverage report: instrument the limit-order contracts only.
// Used with scripts/limit-orders/coverage.config.ts (see there for the command and why the wrapper is needed).
// Gas-exact suites (payout.spec.ts, fee-floor.spec.ts, the opcode scan in abi.spec.ts) are left out: instrumentation changes gas and code.
const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '../../contracts')
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? walk(p) : p.endsWith('.sol') ? [path.relative(root, p).split(path.sep).join('/')] : []
  })
}

module.exports = {
  skipFiles: walk(root).filter((f) => !f.startsWith('limit-orders/') || f.startsWith('limit-orders/test/')),
  configureYulOptimizer: false,
  mocha: { timeout: 600000 },
}
