// Writes a gas-report measurement file only from a complete, passing run. A test that failed (after its retries),
// was filtered out with --grep, or was skipped leaves its suite incomplete, and the file is then left as it was.
// The case checks are scripts/limit-orders/report-check.js, which gas-report-md.js also runs before rendering.
import fs from 'fs'

// eslint-disable-next-line @typescript-eslint/no-var-requires
export const reportCheck: {
  caseProblems(kind: string, actual: string[], expected: string[]): string[]
  payoutProblems(payout: unknown): string[]
  gasProblems(report: unknown): string[]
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

// Writes `data` to `file`, or throws without writing when anything is missing.
export function writeReport(file: string, data: unknown, problems: string[]) {
  if (problems.length) throw new Error(`${file} was not written:\n  - ${problems.join('\n  - ')}`)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}
