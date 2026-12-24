// Read-only: the verification status of every contract in verification/results.json
// on the VinuChain Blockscout explorer (HTTP GET only, nothing is submitted).
//
//   npx ts-node --transpile-only scripts/owner-actions/explorer.ts
//
// Writes docs/owner-actions/verification/explorer-status.json. Exit code 1 if a
// contract that reproduces exactly is not fully verified.
import { writeJson } from './lib'

// pinned, no environment override: a shell variable cannot decide which explorer's status is recorded
const API = 'https://mainnet.vinuexplorer.org/api/v2'
const results = require('../../docs/owner-actions/verification/results.json').results

async function main() {
    const out = []
    let failed = false
    for (const r of results) {
        const res = await fetch(`${API}/smart-contracts/${r.address}`)
        if (!res.ok && res.status !== 404) throw new Error(`${r.address}: HTTP ${res.status}`)
        const d: any = res.ok ? await res.json() : {}
        const status = d.is_fully_verified ? 'full' : d.is_partially_verified ? 'partial' : d.is_verified ? 'verified' : 'unverified'
        const row = { name: r.name, address: r.address, reproduction: r.verdict.split(' ')[0], explorer: status, explorerName: d.name ?? null, compiler: d.compiler_version ?? null, optimizationRuns: d.optimization_runs ?? null, verifiedAt: d.verified_at ?? null }
        if (row.reproduction === 'exact' && status !== 'full') failed = true
        console.log(`${row.reproduction.padEnd(8)} ${status.padEnd(10)} ${r.address} ${r.name}`)
        out.push(row)
    }
    writeJson('docs/owner-actions/verification/explorer-status.json', { generatedBy: 'scripts/owner-actions/explorer.ts', api: API, readAt: new Date().toISOString(), contracts: out })
    if (failed) {
        console.log('FAIL an exactly reproducible contract is not fully verified')
        process.exit(1)
    }
}
main().catch(e => { console.error(e); process.exit(1) })
