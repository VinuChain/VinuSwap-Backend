// Standard-JSON verification input for LimitOrderSettlement (spec §9.3 step 2, ticket #27's handover rehearsal).
//
//   npx hardhat run scripts/limit-orders/verify-input.ts
//       writes docs/limit-orders/handover/LimitOrderSettlement.standard-input.json: the solc 0.8.26 input that
//       Hardhat compiled, cut down to the settlement's import closure, with the compiler version and contract name.
//       The verifier also needs the ABI-encoded constructor arguments, which are not in this file: deploy.ts prints
//       them in its step-1 comparison (encodedConstructorArgs).
//
// test/limit-orders/handover.spec.ts recompiles that file with solc 0.8.26 and checks the bytecode is identical to the
// artifact, and that the committed file is what this script generates.
import fs from 'fs'
import path from 'path'
import { artifacts } from 'hardhat'

export const SOURCE = 'contracts/limit-orders/LimitOrderSettlement.sol'
export const OUT = path.join(__dirname, '../../docs/limit-orders/handover/LimitOrderSettlement.standard-input.json')

export async function standardInput() {
  const build = await artifacts.getBuildInfo(`${SOURCE}:LimitOrderSettlement`)
  if (!build) throw new Error('no build info: run npx hardhat compile')
  const closure = new Set<string>()
  const visit = (src: string) => {
    if (closure.has(src)) return
    closure.add(src)
    const ast = (build.output.sources as any)[src].ast
    for (const node of ast.nodes) if (node.nodeType === 'ImportDirective') visit(node.absolutePath)
  }
  visit(SOURCE)
  const sources: Record<string, { content: string }> = {}
  for (const src of [...closure].sort()) sources[src] = { content: build.input.sources[src].content }
  const settings = JSON.parse(JSON.stringify(build.input.settings))
  settings.outputSelection = { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences', 'metadata'], '': ['ast'] } }
  return {
    compilerVersion: `v${build.solcLongVersion}`,
    contract: `${SOURCE}:LimitOrderSettlement`,
    input: { language: 'Solidity', sources, settings },
  }
}

async function main() {
  const out = await standardInput()
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n')
  console.log(`wrote ${OUT}: ${Object.keys(out.input.sources).length} sources, ${out.compilerVersion}`)
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
}
