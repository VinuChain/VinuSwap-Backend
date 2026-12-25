// Coverage for the limit-order contracts only (ticket #27's coverage report):
//
//   npx hardhat coverage --config scripts/limit-orders/coverage.config.ts \
//     --solcoverjs scripts/limit-orders/solcover.js \
//     --testfiles "test/limit-orders/{LimitOrderSettlement.spec,LimitOrderSettlement.threats.spec,LimitOrderSettlement.fuzz.spec}.ts"
//
// Why a wrapper: solidity-coverage (loaded by hardhat-toolbox) turns the optimizer off in every compilation job,
// including sources it does not instrument. That changes VinuSwapPool's creation code, so the periphery's hardcoded
// POOL_INIT_CODE_HASH no longer matches and every router call reaches an empty pool address. This wrapper puts the
// repository's own compiler settings back for every source outside contracts/limit-orders, so the AMM compiles
// exactly as in the normal build, and only the limit-order sources are compiled for coverage.
import path from 'path'
import { subtask } from 'hardhat/config'
import { TASK_COMPILE_SOLIDITY_GET_COMPILATION_JOB_FOR_FILE } from 'hardhat/builtin-tasks/task-names'
import { createCompilationJobFromFile } from 'hardhat/internal/solidity/compilation-job'
import base from '../../hardhat.config'

let original: any // the resolved solidity config, cloned before solidity-coverage changes it
const restored = new Map<string, any>() // one object per original config, so files still share compilation jobs

subtask(TASK_COMPILE_SOLIDITY_GET_COMPILATION_JOB_FOR_FILE).setAction(async (args: any, hre, runSuper) => {
  if (!original) original = JSON.parse(JSON.stringify(hre.config.solidity))
  // solidity-coverage's own override throws a TypeError on a failed job ({ reason, file }). Return that job before
  // it runs, so Hardhat reports its own compile error.
  const plain = await createCompilationJobFromFile(args.dependencyGraph, args.file, hre.config.solidity)
  if ('reason' in plain) return plain
  const job = await runSuper(args)
  const sourceName: string = args.file.sourceName
  if (sourceName.startsWith('contracts/limit-orders/')) return job
  const key = original.overrides[sourceName] ? `override:${sourceName}` : `compiler:${job.solidityConfig.version}`
  if (!restored.has(key)) {
    const cfg = original.overrides[sourceName] ?? original.compilers.find((c: any) => c.version === job.solidityConfig.version)
    if (!cfg) throw new Error(`no original compiler config for ${sourceName} (${job.solidityConfig.version})`)
    restored.set(key, JSON.parse(JSON.stringify(cfg)))
  }
  job.solidityConfig = restored.get(key)
  return job
})

export default { ...base, paths: { root: path.join(__dirname, '../..') } }
