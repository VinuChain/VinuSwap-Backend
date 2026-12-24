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
    immutableNames: immutableNames(build.output.sources),
    solcVersion: build.solcVersion,
    settings: build.input.settings,
  }
}

// The compiler keys immutable references by AST id; their declarations give the names (ROUTER, WVC, FACTORY,
// DEPLOY_BLOCK).
function immutableNames(sources: Record<string, { ast: unknown }>): Record<string, string> {
  const names: Record<string, string> = {}
  const walk = (n: any) => {
    if (!n || typeof n !== 'object') return
    if (n.nodeType === 'VariableDeclaration' && n.mutability === 'immutable') names[String(n.id)] = n.name
    for (const v of Object.values(n)) (Array.isArray(v) ? v.forEach(walk) : walk(v))
  }
  Object.values(sources).forEach((src) => walk(src.ast))
  return names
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

/// Once the deployment is sent, send mode cannot resume: a rerun deploys a new contract (README step 1).
export const STEP2_ABANDON = 'This run sent no nomination. Do not run send mode again to retry: it deploys a new contract. Abandon this deployment, which the Deployer EOA still owns, and restart from step 1. If the deployment\'s state is unknown, or the problems show it unpaused or with an order placed, handle it as an incident first: the Deployer EOA pauses it and checks paused() == true, and any order follows spec §9.4 steps 2-3.'
/// Once the nomination is sent.
export const STEP3_CHECK = 'Do not run send mode again: it deploys a new contract. Check this nomination on an explorer: if it succeeded, continue with safe-acceptance.ts (step 4), whose checks require it; if not, abandon this deployment and restart from step 1.'

/// Waits for a sent transaction's receipt. A failure names the transaction, the step's evidence, and what to do next.
export async function waitSent<T>(tx: { hash: string; wait(): Promise<T> }, sent: string, next: string): Promise<T> {
  try {
    return await tx.wait()
  } catch (e: any) {
    throw Object.assign(new Error(`${sent} in ${tx.hash}, but waiting for its receipt failed: ${e?.message ?? e}. ${next}`), { code: e?.code, cause: e })
  }
}

export async function deploy(deployer: Signer) {
  const from = await deployer.getAddress()
  const Settlement = await ethers.getContractFactory('LimitOrderSettlement', deployer)
  const c = await Settlement.deploy(EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, from)
  const receipt = await waitSent(c.deployTransaction, `deployed ${c.address}`, STEP2_ABANDON)
  return { address: c.address, txHash: receipt.transactionHash, block: receipt.blockNumber }
}

/// Step 2's reads after the deployment, passed to `show`. A failed read or any problem throws, naming the deployment
/// and STEP2_ABANDON.
export async function checkDeployment(r: StrictReader, d: { address: string; txHash: string; block: number }, deployer: string, show: (reads: Record<string, unknown>) => void) {
  const post = await postDeployReads(r, d.address, deployer, d.block).catch((e) => {
    throw Object.assign(new Error(`step 2 reads failed after deploying ${d.address} in ${d.txHash}: ${e?.message ?? e}. ${STEP2_ABANDON}`), { code: e?.code, cause: e })
  })
  show(post.reads)
  if (post.problems.length) throw new Error(`step 2 checks failed for ${d.address} (${d.txHash}): ${post.problems.join('; ')}. ${STEP2_ABANDON}`)
  return post
}

// Runtime code equals the artifact once the immutables' byte ranges are masked out in both (§9.3 step 2), and every
// reference to an immutable carries the same bytes. Returns the immutables' values by name.
export async function runtimeMatches(r: StrictReader, address: string, at: Snapshot): Promise<{ ok: boolean; immutables: Record<string, string> }> {
  const info = await artifactInfo()
  const onchain = utils.arrayify(await r.code(address, at.hash))
  const local = utils.arrayify(info.deployedBytecode)
  if (onchain.length !== local.length) return { ok: false, immutables: {} }
  const masked = new Uint8Array(onchain)
  const immutables: Record<string, string> = {}
  let consistent = true
  for (const [id, refs] of Object.entries(info.immutableReferences)) {
    const name = info.immutableNames[id] ?? id
    for (const ref of refs) {
      const value = utils.hexlify(onchain.slice(ref.start, ref.start + ref.length))
      if (immutables[name] !== undefined && immutables[name] !== value) consistent = false
      immutables[name] = value
      for (let i = ref.start; i < ref.start + ref.length; i++) masked[i] = local[i]
    }
  }
  return { ok: consistent && utils.hexlify(masked) === utils.hexlify(local), immutables }
}

/// The code at `address` in block `at` is the audited artifact, its immutables are the expected router, WVC, factory
/// and (when given) deploy block, and its getters agree. Pushes each problem into `problems` as it is found, so a later
/// failed read cannot lose it, and returns them.
export async function codeChecks(r: StrictReader, address: string, at: Snapshot, opts: { deployBlock?: number; problems?: string[]; values?: Record<string, string> } = {}): Promise<string[]> {
  const problems = opts.problems ?? []
  const start = problems.length
  const rt = await runtimeMatches(r, address, at)
  if (!rt.ok) {
    problems.push(RUNTIME_DIFFERS)
    return problems.slice(start)
  }
  const word = (v: string | number) => utils.hexZeroPad(utils.hexlify(v), 32).toLowerCase()
  const expected: [string, string | number | undefined][] = [['ROUTER', EXPECTED.router], ['WVC', EXPECTED.wvc], ['FACTORY', EXPECTED.factory], ['DEPLOY_BLOCK', opts.deployBlock]]
  for (const [name, value] of expected) {
    if (value !== undefined && rt.immutables[name]?.toLowerCase() !== word(value)) problems.push(`the runtime's ${name} immutable != the expected ${name === 'DEPLOY_BLOCK' ? 'deploy block' : name}`)
  }
  const lo = await settlementInterface()
  for (const [fn, value] of expected.slice(0, 3)) {
    const got = utils.getAddress((await r.view(lo, address, fn, [], at.hash))[0])
    if (opts.values) opts.values[fn] = got
    if (got !== value) problems.push(`${fn}()`)
  }
  return problems.slice(start)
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
export async function deployTxChecks(r: StrictReader, settlement: string, deployTx: string, sink: string[] = []): Promise<{ problems: string[]; block?: number; blockHash?: string }> {
  if (!isTxHash(deployTx)) throw new Error('set LO_DEPLOY_TX to the deployment transaction hash that deploy.ts printed')
  const start = sink.length
  const problem = (p: string) => sink.push(p)
  const tx = await r.tx(deployTx)
  if (!tx) {
    problem(`deploy transaction ${deployTx} not found`)
    return { problems: sink.slice(start) }
  }
  const same = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase()
  // The transaction's own problems first, so a failed receipt read cannot hide them.
  if (!same(tx.hash, deployTx)) problem(`the transaction lookup for ${deployTx} returned ${tx.hash}`)
  if (tx.to) problem('deploy transaction is not a contract creation')
  if (tx.from !== EXPECTED.deployer) problem(`deploy transaction sent by ${tx.from}, not the Deployer EOA`)
  if (tx.input.toLowerCase() !== (await creationData()).toLowerCase()) problem('deploy transaction input != audited creation code + expected constructor arguments')
  const receipt = await r.receipt(deployTx)
  if (!receipt) {
    problem(`no receipt for deploy transaction ${deployTx}`)
    return { problems: sink.slice(start) }
  }
  if (!same(receipt.transactionHash, deployTx)) problem(`the receipt lookup for ${deployTx} returned ${receipt.transactionHash}`)
  if (tx.blockNumber !== receipt.blockNumber || !same(tx.blockHash, receipt.blockHash)) problem('the deploy transaction and its receipt disagree on the block')
  if (!receipt.contractAddress || utils.getAddress(receipt.contractAddress) !== utils.getAddress(settlement)) problem(`deploy transaction created ${receipt.contractAddress}, not ${settlement}`)
  if (receipt.status !== 1) problem('deploy transaction reverted')
  // Last, the one further read, so a failure here cannot hide what was found above from the caller's list.
  if (!same((await r.block(receipt.blockNumber)).hash, receipt.blockHash)) problem(`the deploy transaction's block ${receipt.blockNumber} is not the canonical block at that height`)
  return { problems: sink.slice(start), block: receipt.blockNumber, blockHash: receipt.blockHash }
}

/// §9.3 step 2 reads, at one block at or after the deployment's block `deployBlock`: each value is read once.
export async function postDeployReads(r: StrictReader, address: string, deployer: string, deployBlock: number) {
  const problems: string[] = []
  try {
    const at = await r.block()
    if (at.number < deployBlock) {
      problems.push(`the node is behind: its latest block ${at.number} precedes the deploy block ${deployBlock}`)
      return { reads: { block: at.number } as Record<string, unknown>, problems }
    }
    const wiring: Record<string, string> = {}
    await codeChecks(r, address, at, { deployBlock, values: wiring, problems })
    if (problems.includes(RUNTIME_DIFFERS)) return { reads: { block: at.number, runtimeMatches: false } as Record<string, unknown>, problems }
    const lo = await settlementInterface()
    const v = async (fn: string) => (await r.view(lo, address, fn, [], at.hash))[0]
    // ROUTER, WVC and FACTORY as codeChecks read them; then each value is checked as soon as it is read.
    const reads: Record<string, unknown> = { block: at.number, blockHash: at.hash, runtimeMatches: true, ...wiring }
    if ((reads.paused = await v('paused')) !== true) problems.push('paused() != true')
    if (utils.getAddress((reads.owner = await v('owner')) as string) !== utils.getAddress(deployer)) problems.push('owner() != deployer')
    if ((reads.pendingOwner = await v('pendingOwner')) !== ethers.constants.AddressZero) problems.push('pendingOwner() != 0')
    if ((reads.DEPLOY_BLOCK = (await v('DEPLOY_BLOCK')).toNumber()) !== deployBlock) problems.push(`DEPLOY_BLOCK() ${reads.DEPLOY_BLOCK} != the deploy block ${deployBlock}`)
    if ((reads.nextOrderId = (await v('nextOrderId')).toNumber()) !== 1) problems.push('nextOrderId() != 1')
    return { reads, problems }
  } catch (e) {
    throw withFound(e, problems)
  }
}

// ------------------------------------------------------------------------------------------- step 3: nominate

export async function nominate(deployer: Signer, address: string, r: StrictReader) {
  const data = (await settlementInterface()).encodeFunctionData('transferOwnership', [EXPECTED.vinuSafe])
  if (data.slice(0, 10) !== SELECTORS.transferOwnership) throw new Error('transferOwnership selector')
  checkAddress('nominee', utils.getAddress('0x' + data.slice(34, 74)), EXPECTED.vinuSafe)
  const receipt = await waitSent(await deployer.sendTransaction({ to: address, data }), `nominated ${EXPECTED.vinuSafe}`, STEP3_CHECK)
  try {
    const at = await r.block(receipt.blockNumber)
    checkAddress('pendingOwner()', (await r.view(await settlementInterface(), address, 'pendingOwner', [], at.hash))[0], EXPECTED.vinuSafe)
  } catch (e: any) {
    // The nomination is sent: its hash is §9.3 step 3's evidence, so it goes with the failure.
    throw Object.assign(new Error(`nominated in ${receipt.transactionHash} (block ${receipt.blockNumber}), but the check after it failed: ${e?.message ?? e}. ${STEP3_CHECK}`), { code: e?.code, cause: e })
  }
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
export async function buildSafeTx(r: StrictReader, template: SafeTxFile, settlement: string, chainId: number = CHAIN_ID, snapshot?: Snapshot): Promise<SafeTxFile> {
  const at = snapshot ?? (await r.block())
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

// A failed read stops the check; the problems already found go with it, so the operator sees them (§9.3 step 4 says
// what a post-acceptance problem such as paused() != true requires).
function withFound(e: any, found: string[]) {
  if (!found.length) return e
  return Object.assign(new Error(`${e?.message ?? e} [problems found before this failure: ${found.join('; ')}]`), { code: e?.code, cause: e })
}

/// The problems a missing ownership log raises. The logs corroborate: the state reads carry the safety claim (handover
/// README, "Why the state carries safety"), so a missing log is a stop, never a pass by itself.
export const LOG_PROBLEMS = {
  noCtor: 'no OwnershipTransferred(0, Deployer EOA) log from the deploy transaction: the node answered an incomplete log list or the constructor did not run',
  noStart: 'no OwnershipTransferStarted(Deployer EOA, VinuSafe) log since the deploy block: step 3 has not run or the node answered an incomplete log list',
  noAccept: 'no OwnershipTransferred(Deployer EOA, VinuSafe) log since the deploy block: the acceptance has not run or the node answered an incomplete log list',
}

// The validator has two outcomes, as §9.3 step 4 does: it passes, or it stops the handover with the reasons. Every
// difference is a problem and every read that fails or that the reader cannot vouch for throws, so nothing unexpected
// can pass; what a stop means (a wrong input, a node that is behind, or a deployment to abandon) is the operator's call
// from the reasons, per §9.3.
//
// Why the state carries safety (spec §9.3, handover README). In LimitOrderSettlement.sol, nextOrderId is written only
// by its initialiser (= 1, line 70) and by `nextOrderId++` in placeOrder (line 102), and never goes down; fill and
// cancelOrder revert UnknownOrder for an order that does not exist (fill also reverts while paused); pause and unpause change only the paused flag. So,
// for a contract that deployTxChecks shows was created by the verified deploy transaction (so the audited constructor set
// the initial state; matching runtime code alone does not prove that), the audited code at the address, owner,
// pendingOwner, paused() == true and nextOrderId() == 1, all read at one block hash, show that no order was ever placed and that the contract is paused at that block, whatever the node's log
// answer says. The log checks corroborate: any returned log that is unexpected or malformed is still a stop.

/// The §9.3 step 4 state checks, all at one snapshot block named by its hash (latest unless `at` gives a block number
/// or snapshot): `deployTx`, the hash deploy.ts prints, created `settlement` from the audited creation code
/// (deployTxChecks); the code is the audited artifact with the expected immutables (codeChecks); DEPLOY_BLOCK() is the
/// creation's block; before acceptance owner = Deployer EOA and pendingOwner = VinuSafe, after it owner = VinuSafe and
/// pendingOwner = 0; in both, paused and nextOrderId == 1. Then the logs from the deploy block through the snapshot: no
/// Unpaused or OrderPlaced log, and the ownership logs are exactly the constructor's OwnershipTransferred(0, Deployer
/// EOA) from `deployTx`, the nomination, and after acceptance the transfer to VinuSafe, in that order, each in a block
/// that is canonical at its height. The snapshot block must still have the same hash at the end. Returns every problem
/// found; a failed read throws, carrying the problems found before it.
export async function stateChecks(r: StrictReader, settlement: string, deployTx: string, phase: 'pre-accept' | 'post-accept', at?: number | Snapshot) {
  const problems: string[] = []
  const logs: LogRecord[] = []
  const lo = await settlementInterface()
  const topic = (e: string) => lo.getEventTopic(e)
  const is = (l: LogRecord, event: string) => l.topics[0].toLowerCase() === topic(event)
  const ownership = (l: LogRecord) => is(l, 'OwnershipTransferStarted') || is(l, 'OwnershipTransferred')
  try {
    const created = await deployTxChecks(r, settlement, deployTx, problems)
    const snap = typeof at === 'object' ? at : await r.block(at)
    const reads: Record<string, unknown> = { block: snap.number, blockHash: snap.hash, deployTx }
    if (created.block !== undefined && snap.number < created.block) {
      problems.push(`the node is behind: snapshot block ${snap.number} precedes the deploy transaction's block ${created.block}`)
      return { snapshot: snap, reads, problems }
    }
    // Not the audited code: its getters may not exist, so stop here with what was found.
    const code = await codeChecks(r, settlement, snap, { deployBlock: created.block, problems })
    if (code.includes(RUNTIME_DIFFERS)) return { snapshot: snap, reads, problems }
    const v = async (fn: string) => (await r.view(lo, settlement, fn, [], snap.hash))[0]
    const deployBlock = (reads.deployBlock = (await v('DEPLOY_BLOCK')).toNumber())
    if (created.block !== undefined && created.block !== deployBlock) problems.push(`DEPLOY_BLOCK() ${deployBlock} != the deploy transaction's block ${created.block}`)
    if (deployBlock > snap.number) {
      problems.push(`DEPLOY_BLOCK() ${deployBlock} is after the snapshot block ${snap.number}`)
      return { snapshot: snap, reads, problems }
    }
    // The reads that carry the safety claim (see above).
    const pre = phase === 'pre-accept'
    const owner = (reads.owner = utils.getAddress(await v('owner')))
    if (owner !== (pre ? EXPECTED.deployer : EXPECTED.vinuSafe)) problems.push(pre ? 'owner() != Deployer EOA' : 'owner() != VinuSafe')
    const pendingOwner = (reads.pendingOwner = utils.getAddress(await v('pendingOwner')))
    if (pendingOwner !== (pre ? EXPECTED.vinuSafe : ethers.constants.AddressZero)) problems.push(pre ? 'pendingOwner() != VinuSafe' : 'pendingOwner() != 0')
    if ((reads.paused = await v('paused')) !== true) problems.push('paused() != true')
    const nextOrderId = (reads.nextOrderId = (await v('nextOrderId')).toNumber())
    if (nextOrderId !== 1) problems.push(`nextOrderId() == ${nextOrderId}, expected 1`)

    // The logs, which corroborate.
    const word = (a: string) => utils.hexZeroPad(a, 32).toLowerCase()
    const same = (a: string, b: string | undefined) => b === undefined || a.toLowerCase() === b.toLowerCase()
    type Want = { event: string; from: string; to: string; problem: string; tx?: string; blockHash?: string; block?: number }
    const want: Want[] = [
      { event: 'OwnershipTransferred', from: ethers.constants.AddressZero, to: EXPECTED.deployer, problem: LOG_PROBLEMS.noCtor, tx: deployTx, blockHash: created.blockHash, block: created.block },
      { event: 'OwnershipTransferStarted', from: EXPECTED.deployer, to: EXPECTED.vinuSafe, problem: LOG_PROBLEMS.noStart },
      ...(pre ? [] : [{ event: 'OwnershipTransferred', from: EXPECTED.deployer, to: EXPECTED.vinuSafe, problem: LOG_PROBLEMS.noAccept }]),
    ]
    const matches = (l: LogRecord, w: Want) =>
      is(l, w.event) && l.topics.length === 3 && l.topics[1].toLowerCase() === word(w.from) && l.topics[2].toLowerCase() === word(w.to) && same(l.transactionHash, w.tx) && same(l.blockHash, w.blockHash) && (w.block === undefined || l.blockNumber === w.block)
    const arg = (t: string | undefined) => (t === undefined ? '?' : utils.getAddress(utils.hexDataSlice(t, 12)))
    const name = (l: LogRecord) => `${is(l, 'OwnershipTransferred') ? 'OwnershipTransferred' : 'OwnershipTransferStarted'}(${arg(l.topics[1])}, ${arg(l.topics[2])}) in block ${l.blockNumber}`
    // Each chunk's logs are checked as soon as it returns, so a later failed chunk cannot hide a problem already seen:
    // a trading log, a malformed or unexpected ownership log, two logs at one position, a transaction in two blocks, or
    // two ownership logs from one transaction (the constructor, the nomination and the acceptance are three).
    const seenAt = new Set<string>()
    const txBlock = new Map<string, LogRecord>()
    const ownershipTx = new Set<string>()
    let checked = 0
    const checkReturned = () => {
      for (; checked < logs.length; checked++) {
        const l = logs[checked]
        if (is(l, 'Unpaused') || is(l, 'OrderPlaced')) problems.push(`${is(l, 'Unpaused') ? 'Unpaused' : 'OrderPlaced'} log in block ${l.blockNumber} (tx ${l.transactionHash})`)
        else {
          if (l.topics.length !== 3 || l.data !== '0x') problems.push(`malformed ownership log in block ${l.blockNumber} (tx ${l.transactionHash}): ${l.topics.length} topics, data ${l.data.slice(0, 18)}`)
          if (!want.some((w) => matches(l, w))) problems.push(`unexpected ownership log since the deploy block: ${name(l)}`)
          const tx = l.transactionHash.toLowerCase()
          if (ownershipTx.has(tx)) problems.push(`two ownership logs come from transaction ${l.transactionHash}`)
          ownershipTx.add(tx)
        }
        const at = `${l.blockNumber}:${l.logIndex}`
        if (seenAt.has(at)) problems.push(`two logs in block ${l.blockNumber} share log index ${l.logIndex}`)
        seenAt.add(at)
        const first = txBlock.get(l.transactionHash.toLowerCase())
        if (first && (first.blockNumber !== l.blockNumber || first.blockHash.toLowerCase() !== l.blockHash.toLowerCase())) problems.push(`transaction ${l.transactionHash} has logs in blocks ${first.blockNumber} and ${l.blockNumber}`)
        if (!first) txBlock.set(l.transactionHash.toLowerCase(), l)
      }
    }
    const from = Math.min(deployBlock, created.block ?? deployBlock) // the earlier of the two if they disagree
    const topic0s = ['Unpaused', 'OrderPlaced', 'OwnershipTransferStarted', 'OwnershipTransferred'].map(topic)
    for (let start = from; start <= snap.number; start += LOG_CHUNK) {
      logs.push(...(await r.logs(settlement, topic0s, start, Math.min(start + LOG_CHUNK - 1, snap.number))))
      checkReturned()
    }
    reads.unpausedOrPlacedLogs = logs.filter((l) => is(l, 'Unpaused') || is(l, 'OrderPlaced')).length
    const got = logs.filter(ownership).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
    // After the whole scan: the required logs that are missing. Unexpected logs were reported as they came, so a stop
    // is never mistaken for a log list that is only incomplete.
    const missing = want.filter((w) => !got.some((l) => matches(l, w)))
    for (const w of missing) problems.push(w.problem)
    // Each expected log once, also when another is missing.
    const found = want.map((w) => got.filter((l) => matches(l, w)))
    found.forEach((m, i) => m.length > 1 && problems.push(`${m.length} ownership logs match ${want[i].event}(${want[i].from}, ${want[i].to}): ${m.map(name).join('; ')}`))
    // Each step is a later block than the one before: deploy.ts nominates only after the deployment's receipt and
    // checks, and the Safe accepts only after the pre-accept checks.
    const [ctor, start, acceptance] = found.map((m) => m[0])
    if (ctor && start && start.blockNumber <= ctor.blockNumber) problems.push(`the nomination's block ${start.blockNumber} is not after the deployment's block ${ctor.blockNumber}`)
    if (start && acceptance && acceptance.blockNumber <= start.blockNumber) problems.push(`the acceptance's block ${acceptance.blockNumber} is not after the nomination's block ${start.blockNumber}`)
    // Together: no unexpected ownership log (reported as it came), each expected one exactly once, and each in a later
    // block than the one before. So with no problem here, the ownership logs are exactly the expected ordered list.
    // After acceptance: the acceptance found, for the explorer comparison before step 5 (handover README).
    const accepted = pre ? undefined : got.find((l) => matches(l, want[2]))
    if (accepted) reads.acceptance = { transactionHash: accepted.transactionHash, blockNumber: accepted.blockNumber, blockHash: accepted.blockHash }
    // Each returned log's block must be the canonical block at its height.
    for (const n of [...new Set(logs.map((l) => l.blockNumber))]) {
      // The snapshot height is compared with the snapshot's own hash, never with a fresh lookup.
      const canonical = n === snap.number ? snap.hash.toLowerCase() : (await r.block(n)).hash.toLowerCase()
      const off = logs.filter((l) => l.blockNumber === n && l.blockHash.toLowerCase() !== canonical)
      if (off.length) problems.push(`${off.length} log(s) name block hash ${off[0].blockHash} for block ${n}, whose canonical hash is ${canonical}`)
    }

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
/// checks ran makes the file stale instead of passing; a latest block that went back, or a snapshot block that changed
/// hash meanwhile, is a problem too.
export async function validateSafeTx(r: StrictReader, tx: unknown, template: SafeTxFile, settlement: string, opts: { chainId?: number; deployTx: string; snapshot?: Snapshot }) {
  const schema = safeFileProblems(tx, template, settlement, opts.chainId ?? CHAIN_ID)
  if (schema.length) return { ok: false, problems: schema, callOk: false }
  const file = tx as SafeTxFile
  const problems: string[] = []
  try {
    const snap = opts.snapshot ?? (await r.block()) // a generated file passes the snapshot it was built at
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
    if (latest.number < snap.number) problems.push(`the node went back: its latest block ${latest.number} precedes the snapshot block ${snap.number}`)
    else if (latest.number === snap.number && latest.hash.toLowerCase() !== snap.hash.toLowerCase()) problems.push(`block ${snap.number} changed hash during the checks (${snap.hash} then ${latest.hash})`)
    const nonceAfter = (await r.view(SAFE, EXPECTED.vinuSafe, 'nonce', [], latest.hash))[0].toString()
    if (nonceAfter !== nonce) problems.push(`VinuSafe.nonce() moved from ${nonce} to ${nonceAfter} during validation: regenerate the file`)
    const end = await r.block(snap.number)
    if (end.hash.toLowerCase() !== snap.hash.toLowerCase()) problems.push(`block ${snap.number} changed hash after the checks (${snap.hash} then ${end.hash})`)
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
    return { callOk: false, problem: `${what} returned data (${utils.hexDataLength(ret)} bytes), expected none` } // never the bytes: they can echo the URL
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
