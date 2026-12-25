// Writes a gas-report measurement file only from a complete, passing run. A test that failed (after its retries),
// was filtered out with --grep, or was skipped leaves its suite incomplete, and the file is then left as it was.
// The case checks are scripts/limit-orders/report-check.js, which gas-report-md.js also runs before rendering.
import fs from 'fs'
import path from 'path'

const DOCS = path.resolve(__dirname, '../../../docs')

// eslint-disable-next-line @typescript-eslint/no-var-requires
export const reportCheck: {
  caseProblems(kind: string, actual: string[], expected: string[]): string[]
  payoutProblems(payout: unknown): string[]
  gasProblems(report: unknown): string[]
  fillGas(maxCharged: number): number
  keeperLimit(est: number): number
  chargedGas(x: number, L: number): number
  deriveConstants(fills: unknown[]): {
    derived: { FILL_GAS: Record<string, number>; PAYOUT_SLACK: number; PAYOUT_SLACK_MAX: number }
    problems: string[]
  }
} = require('../../../scripts/limit-orders/report-check')

export class PassTracker {
  private readonly passed = new Set<string>()
  private readonly suites: Mocha.Suite[] = []

  // Call from inside a describe(function () { ... }) with its `this`.
  watch(suite: Mocha.Suite) {
    this.suites.push(suite)
    const passed = this.passed
    suite.afterEach(function () {
      const t = this.currentTest
      if (t && t.state === 'passed') passed.add(t.fullTitle())
    })
  }

  // Tests of the watched suites that did not pass.
  notPassed(): string[] {
    const out: string[] = []
    const walk = (s: Mocha.Suite) => {
      for (const t of s.tests) if (!this.passed.has(t.fullTitle())) out.push(`did not pass: ${t.fullTitle()}`)
      s.suites.forEach(walk)
    }
    this.suites.forEach(walk)
    return out
  }
}

// True when `target` is `dir` or inside it. Windows and macOS file systems are usually case-insensitive, so there
// `DOCS/...` or a lower-case drive letter names the same files and is compared case-folded. It compares resolved path
// strings: it stops a spec writing to docs/ by accident, and does not follow links or junctions.
export function insideDir(dir: string, target: string, platform: string = process.platform): boolean {
  const fold = platform === 'win32' || platform === 'darwin' ? (p: string) => p.toLowerCase() : (p: string) => p
  const [d, t] = [fold(path.resolve(dir)), fold(path.resolve(target))]
  return t === d || t.startsWith(d.endsWith(path.sep) ? d : d + path.sep) // a root such as C:\ or / already ends in one
}

// Writes `data` to `file`, or throws without writing when anything is missing. The committed files under docs/ are
// published only by scripts/limit-orders/write-report.js, which also requires the whole run to exit cleanly (no
// failed hook) and the file to be fresh, so a spec never writes there directly.
export function writeReport(file: string, data: unknown, problems: string[]) {
  if (insideDir(DOCS, file)) {
    throw new Error(`${file} was not written: publish docs/ reports with node scripts/limit-orders/write-report.js`)
  }
  if (problems.length) throw new Error(`${file} was not written:\n  - ${problems.join('\n  - ')}`)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}
