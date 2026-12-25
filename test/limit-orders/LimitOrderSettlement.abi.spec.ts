// Spec §11: the compiled ABI contains every function, event and error of ILimitOrderSettlement and
// ILimitOrderSettlementAdmin, plus receive(), with the same parameter types, tuple layouts and indexed flags, and no
// other external function. The compiled interface is the normative docs file, byte for byte.
import { expect } from 'chai'
import { artifacts } from 'hardhat'
import fs from 'fs'
import path from 'path'

// OpenZeppelin 5.x errors the interface allows the implementation to inherit (its NatSpec lists these).
const OZ_ERRORS = new Set([
  'OwnableUnauthorizedAccount',
  'OwnableInvalidOwner',
  'EnforcedPause',
  'ExpectedPause',
  'ReentrancyGuardReentrantCall',
  'SafeERC20FailedOperation',
])

function canonicalParam(p: any): any {
  return {
    name: p.name,
    type: p.type,
    internalType: p.internalType,
    indexed: p.indexed ?? null,
    components: p.components ? p.components.map(canonicalParam) : null,
  }
}

function canonical(item: any): string {
  return JSON.stringify({
    type: item.type,
    name: item.name ?? null,
    stateMutability: item.stateMutability ?? null,
    anonymous: item.anonymous ?? null,
    inputs: (item.inputs ?? []).map(canonicalParam),
    outputs: (item.outputs ?? []).map(canonicalParam),
  })
}

function byKey(abi: any[], type: string): Map<string, any> {
  const m = new Map<string, any>()
  for (const item of abi.filter((x) => x.type === type)) {
    const key = `${item.name}(${(item.inputs ?? []).map((i: any) => i.type).join(',')})`
    m.set(key, item)
  }
  return m
}

describe('LimitOrderSettlement ABI (§11)', () => {
  it('compiles the normative interface file unchanged', () => {
    const root = path.resolve(__dirname, '..', '..')
    const docs = fs.readFileSync(path.join(root, 'docs/limit-orders/ILimitOrderSettlement.sol'))
    const compiled = fs.readFileSync(path.join(root, 'contracts/limit-orders/interfaces/ILimitOrderSettlement.sol'))
    expect(compiled.equals(docs)).to.equal(true)
  })

  it('matches ILimitOrderSettlement + ILimitOrderSettlementAdmin exactly, plus receive(), and no other function', async () => {
    const impl = (await artifacts.readArtifact('LimitOrderSettlement')).abi
    const trading = (await artifacts.readArtifact('ILimitOrderSettlement')).abi
    const admin = (await artifacts.readArtifact('ILimitOrderSettlementAdmin')).abi
    const spec = [...trading, ...admin]

    // Functions: identical sets, identical canonical form (types, tuple layouts, names, mutability).
    const implFns = byKey(impl, 'function')
    const specFns = byKey(spec, 'function')
    expect([...implFns.keys()].sort()).to.deep.equal([...specFns.keys()].sort())
    for (const [k, v] of specFns) expect(canonical(implFns.get(k)), k).to.equal(canonical(v))

    // Events: identical sets, identical indexed flags.
    const implEvents = byKey(impl, 'event')
    const specEvents = byKey(spec, 'event')
    expect([...implEvents.keys()].sort()).to.deep.equal([...specEvents.keys()].sort())
    for (const [k, v] of specEvents) expect(canonical(implEvents.get(k)), k).to.equal(canonical(v))

    // Errors: every interface error present and identical; any extra error is one of OpenZeppelin's.
    const implErrors = byKey(impl, 'error')
    const specErrors = byKey(spec, 'error')
    for (const [k, v] of specErrors) expect(canonical(implErrors.get(k)), k).to.equal(canonical(v))
    for (const [k, v] of implErrors) {
      if (!specErrors.has(k)) expect(OZ_ERRORS.has(v.name), `unexpected error ${k}`).to.equal(true)
    }

    // receive() is part of the ABI; there is no fallback and no constructor surprise.
    expect(impl.filter((x: any) => x.type === 'receive')).to.deep.equal(spec.filter((x: any) => x.type === 'receive'))
    expect(impl.filter((x: any) => x.type === 'receive').length).to.equal(1)
    expect(impl.filter((x: any) => x.type === 'fallback').length).to.equal(0)
    const ctor = impl.find((x: any) => x.type === 'constructor')
    expect(ctor.inputs.map((i: any) => `${i.type} ${i.name}`)).to.deep.equal([
      'address router',
      'address wvc',
      'address factory',
      'address initialOwner',
    ])
  })

  it('has no delegatecall or selfdestruct in its runtime code (§5.1)', async () => {
    const { deployedBytecode } = await artifacts.readArtifact('LimitOrderSettlement')
    const code = Buffer.from(deployedBytecode.slice(2), 'hex')
    // Walk opcodes, skipping PUSH data, up to the metadata trailer.
    const metaLen = code.readUInt16BE(code.length - 2) + 2
    const ops = new Set<number>()
    for (let i = 0; i < code.length - metaLen; i++) {
      const op = code[i]
      ops.add(op)
      if (op >= 0x60 && op <= 0x7f) i += op - 0x5f
    }
    expect(ops.has(0xf4), 'DELEGATECALL').to.equal(false)
    expect(ops.has(0xff), 'SELFDESTRUCT').to.equal(false)
    expect(ops.has(0x4a), 'BLOBBASEFEE').to.equal(false)
    expect(ops.has(0x49), 'BLOBHASH').to.equal(false)
    expect(ops.has(0x5c) || ops.has(0x5d), 'TLOAD/TSTORE').to.equal(false)
  })
})
