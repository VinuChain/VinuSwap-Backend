// Deploy-and-handover library for LimitOrderSettlement (spec docs/limit-orders/limit-order-settlement.md §9.3).
//
// Used by scripts/limit-orders/deploy.ts and safe-acceptance.ts, and by the chain-207 fork rehearsal
// (test/limit-orders/handover.fork.spec.ts). Everything here is either a read or a transaction sent by the signer the
// caller passes in. Every read goes through strict-rpc.ts's StrictReader: strict JSON-RPC, canonical ABI results, and
// state read at one block named by its hash. Deployment itself is owner ticket #45, after the audit (#28): nothing in
// this repository's CI or tests sends a transaction to chain 207.
import path from 'path'
import { artifacts, ethers, network } from 'hardhat'
import { BigNumber, Signer, utils } from 'ethers'
import { LogRecord, Snapshot, StrictReader, eip1193Transport, httpTransport } from './strict-rpc'

export const CHAIN_ID = 207

export const TEMPLATE_PATH = path.join(__dirname, '../../docs/limit-orders/handover/accept-ownership.template.json')

/// §9.3 step 1: the constructor arguments #45 must use, with initialOwner = the deploying Deployer EOA.
export const EXPECTED = {
  router: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
  wvc: '0xEd8c5530a0A086a12f57275728128a60DFf04230',
  factory: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
  deployer: '0x12BD0b15D5010De455DCe7944265Fe1D35a84023',
  vinuSafe: '0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a',
}

export const SELECTORS = {
  transferOwnership: '0xf2fde38b',
  acceptOwnership: '0x79ba5097',
  pause: '0x8456cb59',
  unpause: '0x3f4ba83a',
}

export const SAFE_ABI = [
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
  'function approveHash(bytes32 hashToApprove)',
  'function approvedHashes(address owner, bytes32 hash) view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address payable refundReceiver, bytes signatures) payable returns (bool)',
  'event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)',
  'event ExecutionFailure(bytes32 indexed txHash, uint256 payment)',
]

// The RPC rejects log ranges wider than 100,001 blocks inclusive (spec F13): scan in chunks of 100,000.
export const LOG_CHUNK = 100_000

const SAFE = new utils.Interface(SAFE_ABI)
const ROUTER = new utils.Interface(['function WETH9() view returns (address)', 'function factory() view returns (address)'])
const RUNTIME_DIFFERS = 'runtime code differs from the artifact'

async function settlementInterface(): Promise<utils.Interface> {
  return new utils.Interface((await artifacts.readArtifact('LimitOrderSettlement')).abi)
}

/// The reader for the network a script runs on: its JSON-RPC URL, or the in-process Hardhat network. LO_RPC_URL
/// replaces the network's URL, to repeat a check against a second, independently run RPC (handover README).
export function networkReader(): StrictReader {
  const override = process.env.LO_RPC_URL
  if (override !== undefined) {
    if (!override) throw new Error('LO_RPC_URL is set but empty: unset it or name an RPC URL')
    return new StrictReader(httpTransport(override))
  }
  const cfg = network.config as { url?: unknown }
  return new StrictReader(typeof cfg.url === 'string' ? httpTransport(cfg.url) : eip1193Transport(network.provider))
}

export function checkAddress(label: string, actual: string, expected: string) {
  // Character by character, checksummed (§9.3 step 3).
  if (utils.getAddress(actual) !== utils.getAddress(expected)) {
    throw new Error(`${label}: ${actual} != expected ${expected}`)
  }
}

// ------------------------------------------------------------------------------------------- step 1: comparison

export async function artifactInfo() {
  const art = await artifacts.readArtifact('LimitOrderSettlement')
  const build = await artifacts.getBuildInfo('contracts/limit-orders/LimitOrderSettlement.sol:LimitOrderSettlement')
  if (!build) throw new Error('no build info: run npx hardhat compile')
  const out = build.output.contracts['contracts/limit-orders/LimitOrderSettlement.sol'].LimitOrderSettlement as any
  return {
    bytecodeHash: utils.keccak256(art.bytecode),
    deployedBytecodeHash: utils.keccak256(art.deployedBytecode),
    deployedBytecode: art.deployedBytecode,
    immutableReferences: out.evm.deployedBytecode.immutableReferences as Record<string, { start: number; length: number }[]>,
    solcVersion: build.solcVersion,
    settings: build.input.settings,
  }
}

/// §9.3 step 1: the router's wiring on chain, and the constructor arguments, before anything is sent.
export async function preDeployComparison(r: StrictReader, deployer: string) {
  checkAddress('deployer', deployer, EXPECTED.deployer)
  const at = await r.block()
  checkAddress('router.WETH9()', (await r.view(ROUTER, EXPECTED.router, 'WETH9', [], at.hash))[0], EXPECTED.wvc)
  checkAddress('router.factory()', (await r.view(ROUTER, EXPECTED.router, 'factory', [], at.hash))[0], EXPECTED.factory)
  const info = await artifactInfo()
  return {
    block: at.number,
    constructorArgs: [EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, deployer],
    encodedConstructorArgs: utils.defaultAbiCoder.encode(['address', 'address', 'address', 'address'], [EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, deployer]),
    bytecodeHash: info.bytecodeHash,
    deployedBytecodeHash: info.deployedBytecodeHash,
    solcVersion: info.solcVersion,
  }
}

// ------------------------------------------------------------------------------------------- step 2: deploy

export async function deploy(deployer: Signer) {
  const from = await deployer.getAddress()
  const Settlement = await ethers.getContractFactory('LimitOrderSettlement', deployer)
  const c = await Settlement.deploy(EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, from)
  const receipt = await c.deployTransaction.wait()
  return { address: c.address, txHash: receipt.transactionHash, block: receipt.blockNumber }
}

// Runtime code equals the artifact once the immutables' byte ranges are masked out in both (§9.3 step 2), and every
// reference to an immutable carries the same bytes, so the getter checks on one occurrence cover all of them.
export async function runtimeMatches(r: StrictReader, address: string, at: Snapshot): Promise<{ ok: boolean; immutables: Record<string, string> }> {
  const info = await artifactInfo()
  const onchain = utils.arrayify(await r.code(address, at.hash))
  const local = utils.arrayify(info.deployedBytecode)
  if (onchain.length !== local.length) return { ok: false, immutables: {} }
  const masked = new Uint8Array(onchain)
  const immutables: Record<string, string> = {}
  let consistent = true
  for (const [id, refs] of Object.entries(info.immutableReferences)) {
    for (const ref of refs) {
      const value = utils.hexlify(onchain.slice(ref.start, ref.start + ref.length))
      if (immutables[id] !== undefined && immutables[id] !== value) consistent = false
      immutables[id] = value
      for (let i = ref.start; i < ref.start + ref.length; i++) masked[i] = local[i]
    }
  }
  return { ok: consistent && utils.hexlify(masked) === utils.hexlify(local), immutables }
}

/// The code at `address` in block `at` is the audited artifact wired to the expected router, WVC and factory. Returns
/// problems, empty when it is.
export async function codeChecks(r: StrictReader, address: string, at: Snapshot): Promise<string[]> {
  if (!(await runtimeMatches(r, address, at)).ok) return [RUNTIME_DIFFERS]
  const lo = await settlementInterface()
  const problems: string[] = []
  for (const [fn, expected] of [['ROUTER', EXPECTED.router], ['WVC', EXPECTED.wvc], ['FACTORY', EXPECTED.factory]]) {
    if (utils.getAddress((await r.view(lo, address, fn, [], at.hash))[0]) !== expected) problems.push(`${fn}()`)
  }
  return problems
}

/// The creation transaction's input #45 sends (§9.3 step 2): the artifact's creation code followed by the ABI-encoded
/// EXPECTED constructor arguments, initialOwner the Deployer EOA.
export async function creationData(): Promise<string> {
  const art = await artifacts.readArtifact('LimitOrderSettlement')
  const args = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'address'], [EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, EXPECTED.deployer])
  return utils.hexConcat([art.bytecode, args])
}

export function isTxHash(h: unknown): h is string {
  return typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h)
}

/// The deployment itself: `deployTx` is a plain creation transaction from the Deployer EOA whose input is
/// creationData(), it succeeded in a canonical block, and it created `settlement`. The runtime check alone does not
/// prove this: custom creation code can install the audited runtime with chosen immutables (DEPLOY_BLOCK among them)
/// and pre-set storage, such as token approvals, without running the audited constructor. The transaction and receipt
/// must be the ones asked for and agree on their block. Returns the problems (empty when it is) and, when found, the
/// transaction's block.
export async function deployTxChecks(r: StrictReader, settlement: string, deployTx: string): Promise<{ problems: string[]; block?: number }> {
  if (!isTxHash(deployTx)) throw new Error('set LO_DEPLOY_TX to the deployment transaction hash that deploy.ts printed')
  const tx = await r.tx(deployTx)
  const receipt = await r.receipt(deployTx)
  if (!tx || !receipt) return { problems: [`deploy transaction ${deployTx} not found`] }
  const problems: string[] = []
  const same = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase()
  if (!same(tx.hash, deployTx)) problems.push(`the transaction lookup for ${deployTx} returned ${tx.hash}`)
  if (!same(receipt.transactionHash, deployTx)) problems.push(`the receipt lookup for ${deployTx} returned ${receipt.transactionHash}`)
  if (tx.blockNumber !== receipt.blockNumber || !same(tx.blockHash, receipt.blockHash)) problems.push('the deploy transaction and its receipt disagree on the block')
  if (!same((await r.block(receipt.blockNumber)).hash, receipt.blockHash)) problems.push(`the deploy transaction's block ${receipt.blockNumber} is not the canonical block at that height`)
  if (tx.to) problems.push('deploy transaction is not a contract creation')
  if (!receipt.contractAddress || utils.getAddress(receipt.contractAddress) !== utils.getAddress(settlement)) problems.push(`deploy transaction created ${receipt.contractAddress}, not ${settlement}`)
  if (tx.from !== EXPECTED.deployer) problems.push(`deploy transaction sent by ${tx.from}, not the Deployer EOA`)
  if (tx.input.toLowerCase() !== (await creationData()).toLowerCase()) problems.push('deploy transaction input != audited creation code + expected constructor arguments')
  if (receipt.status !== 1) problems.push('deploy transaction reverted')
  return { problems, block: receipt.blockNumber }
}

/// §9.3 step 2 reads, at one block.
export async function postDeployReads(r: StrictReader, address: string, deployer: string) {
  const at = await r.block()
  const code = await codeChecks(r, address, at)
  if (code.includes(RUNTIME_DIFFERS)) return { reads: { block: at.number, runtimeMatches: false }, problems: code }
  const lo = await settlementInterface()
  const v = async (fn: string) => (await r.view(lo, address, fn, [], at.hash))[0]
  const reads = {
    block: at.number,
    paused: await v('paused'),
    owner: await v('owner'),
    pendingOwner: await v('pendingOwner'),
    ROUTER: await v('ROUTER'),
    WVC: await v('WVC'),
    FACTORY: await v('FACTORY'),
    DEPLOY_BLOCK: (await v('DEPLOY_BLOCK')).toNumber(),
    nextOrderId: (await v('nextOrderId')).toNumber(),
    runtimeMatches: true,
  }
  const problems: string[] = [...code]
  if (reads.paused !== true) problems.push('paused() != true')
  if (utils.getAddress(reads.owner) !== utils.getAddress(deployer)) problems.push('owner() != deployer')
  if (reads.pendingOwner !== ethers.constants.AddressZero) problems.push('pendingOwner() != 0')
  if (reads.nextOrderId !== 1) problems.push('nextOrderId() != 1')
  return { reads, problems }
}

// ------------------------------------------------------------------------------------------- step 3: nominate

export async function nominate(deployer: Signer, address: string, r: StrictReader) {
  const data = (await settlementInterface()).encodeFunctionData('transferOwnership', [EXPECTED.vinuSafe])
  if (data.slice(0, 10) !== SELECTORS.transferOwnership) throw new Error('transferOwnership selector')
  checkAddress('nominee', utils.getAddress('0x' + data.slice(34, 74)), EXPECTED.vinuSafe)
  const receipt = await (await deployer.sendTransaction({ to: address, data })).wait()
  const at = await r.block(receipt.blockNumber)
  checkAddress('pendingOwner()', (await r.view(await settlementInterface(), address, 'pendingOwner', [], at.hash))[0], EXPECTED.vinuSafe)
  return { txHash: receipt.transactionHash, block: receipt.blockNumber }
}

// ------------------------------------------------------------------------------------------- step 4: the Safe file

export interface SafeTxFile {
  description: string
  chainId: number
  safe: string
  to: string
  value: string
  data: string
  operation: number
  safeTxGas: string
  baseGas: string
  gasPrice: string
  gasToken: string
  refundReceiver: string
  nonce: string
  nonceRule: string
  safeTxHash?: string
}

/// Fills the committed template for a deployed settlement: `to` = the settlement, data = acceptOwnership(), and the
/// nonce read from VinuSafe now (§9.3 step 4). Regenerate if another Safe transaction executes first.
export async function buildSafeTx(r: StrictReader, template: SafeTxFile, settlement: string, chainId: number = CHAIN_ID): Promise<SafeTxFile> {
  const at = await r.block()
  const nonce = (await r.view(SAFE, EXPECTED.vinuSafe, 'nonce', [], at.hash))[0].toString()
  const tx: SafeTxFile = { ...template, chainId, to: utils.getAddress(settlement), nonce }
  tx.safeTxHash = await safeTxHash(r, tx, at)
  return tx
}

/// VinuSafe's getTransactionHash for the file's fields, at block `at` (latest when omitted).
export async function safeTxHash(r: StrictReader, tx: SafeTxFile, at?: Snapshot): Promise<string> {
  const block = at ?? (await r.block())
  const args = [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce]
  return (await r.view(SAFE, EXPECTED.vinuSafe, 'getTransactionHash', args, block.hash))[0]
}

/// The Safe file's schema: exactly the template's keys plus safeTxHash, each with its type and format, and every value
/// that §9.3 step 4 fixes. Returns problems, empty when it conforms. The nonce and safeTxHash are checked on chain.
export function safeFileProblems(tx: unknown, template: SafeTxFile, settlement: string, chainId: number): string[] {
  if (!tx || typeof tx !== 'object' || Array.isArray(tx)) return ['the Safe file is not a JSON object']
  const f = tx as Record<string, unknown>
  const problems: string[] = []
  const keys = [...Object.keys(template), 'safeTxHash']
  for (const k of Object.keys(f)) if (!keys.includes(k)) problems.push(`unknown key ${k}`)
  for (const k of keys) if (!(k in f)) problems.push(`${k} missing`)
  const ADDRESS = /^0x[0-9a-fA-F]{40}$/
  const DECIMAL = /^(0|[1-9][0-9]*)$/
  const str = (k: string, re: RegExp, what: string) => {
    if (!(k in f)) return undefined
    if (typeof f[k] !== 'string' || !re.test(f[k] as string)) {
      problems.push(`${k} is not ${what}: ${JSON.stringify(f[k])?.slice(0, 80)}`)
      return undefined
    }
    return f[k] as string
  }
  const address = (k: string, expected: string) => {
    const v = str(k, ADDRESS, 'an address string')
    if (v !== undefined && v.toLowerCase() !== expected.toLowerCase()) problems.push(`${k}: ${v} != ${expected}`)
  }
  const exact = (k: string, re: RegExp, what: string, expected: string) => {
    const v = str(k, re, what)
    if (v !== undefined && v.toLowerCase() !== expected.toLowerCase()) problems.push(`${k}: ${v} != ${expected}`)
  }
  for (const k of ['description', 'nonceRule'] as const) if (k in f && f[k] !== template[k]) problems.push(`${k} differs from the template`)
  if ('chainId' in f && f.chainId !== chainId) problems.push(`chainId ${JSON.stringify(f.chainId)} != ${chainId}`)
  address('safe', EXPECTED.vinuSafe)
  address('to', settlement)
  exact('value', DECIMAL, 'a decimal string', '0')
  exact('data', /^0x([0-9a-fA-F]{2})*$/, 'a hex byte string', SELECTORS.acceptOwnership)
  if ('operation' in f && f.operation !== 0) problems.push(`operation ${JSON.stringify(f.operation)} != 0 (CALL)`)
  for (const k of ['safeTxGas', 'baseGas', 'gasPrice']) exact(k, DECIMAL, 'a decimal string', '0')
  address('gasToken', ethers.constants.AddressZero)
  address('refundReceiver', ethers.constants.AddressZero)
  str('nonce', DECIMAL, 'a decimal string')
  str('safeTxHash', /^0x[0-9a-fA-F]{64}$/, 'a 32-byte hex string')
  return problems
}

async function scanLogs(r: StrictReader, address: string, topics: string[], from: number, to: number): Promise<LogRecord[]> {
  const out: LogRecord[] = []
  for (let start = from; start <= to; start += LOG_CHUNK) out.push(...(await r.logs(address, [topics], start, Math.min(start + LOG_CHUNK - 1, to))))
  return out
}

// A failed read stops the check; the problems already found go with it, so the operator sees them (§9.3 step 4 says
// what a post-acceptance problem such as paused() != true requires).
function withFound(e: any, found: string[]) {
  if (!found.length) return e
  return Object.assign(new Error(`${e?.message ?? e} [problems found before this failure: ${found.join('; ')}]`), { code: e?.code, cause: e })
}

// The validator has two outcomes, as §9.3 step 4 does: it passes, or it stops the handover with the reasons. Every
// difference is a problem and every read that fails or that the reader cannot vouch for throws, so nothing unexpected
// can pass; what a stop means (a wrong input, a node that is behind, or a deployment to abandon) is the operator's call
// from the reasons, per §9.3.

/// The §9.3 step 4 state checks, all at one snapshot block named by its hash (latest unless `at` gives a block number
/// or snapshot): `deployTx`, the hash deploy.ts prints, created `settlement` from the audited creation code
/// (deployTxChecks); the code is the audited artifact with the expected wiring (codeChecks); DEPLOY_BLOCK() is the
/// creation's block; before acceptance owner = Deployer EOA and pendingOwner = VinuSafe, after it owner = VinuSafe and
/// pendingOwner = 0; in both, paused, nextOrderId == 1 and no Unpaused or OrderPlaced log from the deploy block through
/// the snapshot. The logs that must exist are required too (the constructor's OwnershipTransferred(0, Deployer EOA),
/// then the nomination before acceptance or the transfer to VinuSafe after it), because a node answers an empty list
/// for blocks it does not have. The snapshot block must still have the same hash at the end. Returns every problem
/// found; a failed read throws, carrying the problems found before it.
export async function stateChecks(r: StrictReader, settlement: string, deployTx: string, phase: 'pre-accept' | 'post-accept', at?: number | Snapshot) {
  const problems: string[] = []
  try {
    const created = await deployTxChecks(r, settlement, deployTx)
    problems.push(...created.problems)
    const snap = typeof at === 'object' ? at : await r.block(at)
    const reads: Record<string, unknown> = { block: snap.number, blockHash: snap.hash, deployTx }
    if (created.block !== undefined && snap.number < created.block) {
      problems.push(`snapshot block ${snap.number} precedes the deploy transaction's block ${created.block}`)
      return { snapshot: snap, reads, problems }
    }
    // Not the audited code: its getters may not exist, so stop here with what was found.
    const code = await codeChecks(r, settlement, snap)
    if (code.length) {
      problems.push(...code)
      return { snapshot: snap, reads, problems }
    }
    const lo = await settlementInterface()
    const v = async (fn: string) => (await r.view(lo, settlement, fn, [], snap.hash))[0]
    const deployBlock = (reads.deployBlock = (await v('DEPLOY_BLOCK')).toNumber())
    if (created.block !== undefined && created.block !== deployBlock) problems.push(`DEPLOY_BLOCK() ${deployBlock} != the deploy transaction's block ${created.block}`)
    if (deployBlock > snap.number) {
      problems.push(`DEPLOY_BLOCK() ${deployBlock} is after the snapshot block ${snap.number}`)
      return { snapshot: snap, reads, problems }
    }
    const pre = phase === 'pre-accept'
    const owner = (reads.owner = utils.getAddress(await v('owner')))
    if (owner !== (pre ? EXPECTED.deployer : EXPECTED.vinuSafe)) problems.push(pre ? 'owner() != Deployer EOA' : 'owner() != VinuSafe')
    const pendingOwner = (reads.pendingOwner = utils.getAddress(await v('pendingOwner')))
    if (pendingOwner !== (pre ? EXPECTED.vinuSafe : ethers.constants.AddressZero)) problems.push(pre ? 'pendingOwner() != VinuSafe' : 'pendingOwner() != 0')
    if ((reads.paused = await v('paused')) !== true) problems.push('paused() != true')
    const nextOrderId = (reads.nextOrderId = (await v('nextOrderId')).toNumber())
    if (nextOrderId !== 1) problems.push(`nextOrderId() == ${nextOrderId}, expected 1`)

    const topic = (e: string) => lo.getEventTopic(e)
    const from = Math.min(deployBlock, created.block ?? deployBlock) // the earlier of the two if they disagree
    const logs = await scanLogs(r, settlement, ['Unpaused', 'OrderPlaced', 'OwnershipTransferStarted', 'OwnershipTransferred'].map(topic), from, snap.number)
    const is = (l: LogRecord, event: string) => l.topics[0].toLowerCase() === topic(event)
    const bad = (reads.unpausedOrPlacedLogs = logs.filter((l) => is(l, 'Unpaused') || is(l, 'OrderPlaced')).length)
    if (bad) problems.push(`${bad} Unpaused/OrderPlaced log(s) since the deploy block`)
    const word = (a: string) => utils.hexZeroPad(a, 32).toLowerCase()
    const has = (event: string, a: string, b: string, block?: number) =>
      logs.some((l) => is(l, event) && l.topics[1]?.toLowerCase() === word(a) && l.topics[2]?.toLowerCase() === word(b) && (block === undefined || l.blockNumber === block))
    if (!has('OwnershipTransferred', ethers.constants.AddressZero, EXPECTED.deployer, created.block)) problems.push('no OwnershipTransferred(0, Deployer EOA) log in the deploy block: the log scan is incomplete or the constructor did not run')
    if (pre && !has('OwnershipTransferStarted', EXPECTED.deployer, EXPECTED.vinuSafe)) problems.push('no OwnershipTransferStarted(Deployer EOA, VinuSafe) log since the deploy block: step 3 has not run or the log scan is incomplete')
    if (!pre && !has('OwnershipTransferred', EXPECTED.deployer, EXPECTED.vinuSafe)) problems.push('no OwnershipTransferred(Deployer EOA, VinuSafe) log since the deploy block: the acceptance has not run or the log scan is incomplete')

    const end = await r.block(snap.number)
    if (end.hash.toLowerCase() !== snap.hash.toLowerCase()) problems.push(`block ${snap.number} changed hash during the checks (${snap.hash} then ${end.hash})`)
    return { snapshot: snap, reads, problems }
  } catch (e) {
    throw withFound(e, problems)
  }
}

/// Validates a Safe acceptance file against a deployed settlement (§9.3 step 4, the ticket's acceptance criterion): the
/// file's schema and every fixed value, the nonce rule and the safeTxHash, an eth_call of the call from the Safe, and
/// the pre-accept state checks, all at one snapshot block. Returns every problem found (ok when there are none); a
/// failed read throws. The Safe nonce is read again at the latest block last, so a Safe transaction mined while the
/// checks ran makes the file stale instead of passing.
export async function validateSafeTx(r: StrictReader, tx: unknown, template: SafeTxFile, settlement: string, opts: { chainId?: number; deployTx: string }) {
  const schema = safeFileProblems(tx, template, settlement, opts.chainId ?? CHAIN_ID)
  if (schema.length) return { ok: false, problems: schema, callOk: false }
  const file = tx as SafeTxFile
  const problems: string[] = []
  try {
    const snap = await r.block()
    const nonce = (await r.view(SAFE, EXPECTED.vinuSafe, 'nonce', [], snap.hash))[0].toString()
    if (file.nonce !== nonce) problems.push(`nonce ${file.nonce} != VinuSafe.nonce() ${nonce}: regenerate the file`)
    const hash = await safeTxHash(r, file, snap)
    if (file.safeTxHash!.toLowerCase() !== hash.toLowerCase()) problems.push(`safeTxHash ${file.safeTxHash} != ${hash}`)
    // Before the log scan, which can take long enough for the node to drop the snapshot's state.
    const sim = await simulateAcceptance(r, settlement, snap)
    if (sim.problem) problems.push(sim.problem)
    const state = await stateChecks(r, settlement, opts.deployTx, 'pre-accept', snap)
    problems.push(...state.problems)
    const latest = await r.block()
    const nonceAfter = (await r.view(SAFE, EXPECTED.vinuSafe, 'nonce', [], latest.hash))[0].toString()
    if (nonceAfter !== nonce) problems.push(`VinuSafe.nonce() moved from ${nonce} to ${nonceAfter} during validation: regenerate the file`)
    return { ok: problems.length === 0, problems, safeTxHash: hash, safeNonce: nonce, callOk: sim.callOk, state: state.reads }
  } catch (e) {
    throw withFound(e, problems)
  }
}

/// The acceptance itself, from the Safe, against the settlement, in block `at`: it passes only on no error and exactly
/// empty return data; anything else (a revert, return data, a malformed or failed response) is a problem that stops the
/// handover.
export async function simulateAcceptance(r: StrictReader, settlement: string, at: Snapshot) {
  const what = 'eth_call of acceptOwnership() from VinuSafe'
  try {
    const ret = await r.call({ from: EXPECTED.vinuSafe, to: settlement, data: SELECTORS.acceptOwnership, value: '0x0' }, at.hash)
    if (ret === '0x') return { callOk: true }
    return { callOk: false, problem: `${what} returned ${ret.slice(0, 74)}, expected 0x` }
  } catch (e: any) {
    return { callOk: false, problem: `${what} failed (${String(e?.code ?? 'error')}): ${String(e?.message ?? e).slice(0, 120)}` }
  }
}

/// Signatures for a Safe transaction whose hash every listed owner approved with approveHash, or that one of them
/// executes (v = 1, r = owner, sorted by owner address): the format Safe v1.4.1 checks in checkNSignatures.
export function approvedHashSignatures(owners: string[]): string {
  return utils.hexConcat(
    [...owners]
      .sort((a, b) => (BigNumber.from(a).lt(BigNumber.from(b)) ? -1 : 1))
      .map((o) => utils.hexConcat([utils.hexZeroPad(o, 32), utils.hexZeroPad('0x00', 32), '0x01']))
  )
}
