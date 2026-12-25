// Deploy-and-handover library for LimitOrderSettlement (spec docs/limit-orders/limit-order-settlement.md §9.3).
//
// Used by scripts/limit-orders/deploy.ts and safe-acceptance.ts, and by the chain-207 fork rehearsal
// (test/limit-orders/handover.fork.spec.ts). Everything here is either a read or a transaction sent by the signer the
// caller passes in. Every check's read goes through strict-rpc.ts's StrictReader: strict JSON-RPC, canonical ABI results,
// and state read at one block named by its hash. The signer's own path does not: its address and chain id, the send, and
// the receipt it waits for (whose hash and block deploy() and nominate() return) come from ethers and Hardhat's
// provider, and the checks that follow read the chain again. Deployment itself is owner ticket #45, after the audit (#28): nothing in
// this repository's CI or tests sends a transaction to chain 207.
import path from 'path'
import { artifacts, ethers, network } from 'hardhat'
import { Signer, utils } from 'ethers'
import { Snapshot, StrictReader, describeError, eip1193Transport, httpTransport, retrying, safeCode } from './strict-rpc'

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

// The two VinuSafe reads the Safe file needs: its nonce and its hash of the file's fields.
const SAFE = new utils.Interface([
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
])
const ROUTER = new utils.Interface(['function WETH9() view returns (address)', 'function factory() view returns (address)'])
const RUNTIME_DIFFERS = 'runtime code differs from the artifact'
const NOT_ZERO_PENDING = 'pendingOwner() != 0'

async function settlementInterface(): Promise<utils.Interface> {
  return new utils.Interface((await artifacts.readArtifact('LimitOrderSettlement')).abi)
}

type Env = Record<string, string | undefined>

/// The RPC a script reads from: the network's JSON-RPC URL (undefined for the in-process Hardhat network), or LO_RPC_URL,
/// which repeats a check against a second, independently run RPC (handover README). `source` says which, without the URL.
/// An LO_RPC_URL on the network's own host is refused: it would only ask the same node twice. Another host can still be
/// the same node (a local proxy in front of it, an alias), which only the operator can know.
export function rpcSource(env: Env = process.env, net: { name: string; config: unknown } = network): { url?: string; source: string; second: boolean } {
  const own = (net.config as { url?: unknown }).url
  const url = typeof own === 'string' ? own : undefined
  const override = env.LO_RPC_URL
  if (override === undefined) return { url, source: `network ${net.name}`, second: false }
  if (!override) throw new Error('LO_RPC_URL is set but empty: unset it or name an RPC URL')
  const host = (u: string) => {
    try {
      return new URL(u).host.toLowerCase()
    } catch {
      return undefined // httpTransport refuses it, without showing it
    }
  }
  if (url !== undefined && host(override) !== undefined && host(override) === host(url)) throw new Error("LO_RPC_URL is on the same host as the network's own RPC: name a second, independently run RPC or unset it")
  return { url: override, source: 'LO_RPC_URL (another host)', second: true }
}

/// The reader for the network a script runs on (rpcSource). A request that gets no answer is asked again a few times.
export function networkReader(env: Env = process.env): StrictReader {
  const { url } = rpcSource(env)
  return new StrictReader(url !== undefined ? retrying(httpTransport(url)) : eip1193Transport(network.provider))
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

/// A sent transaction that is not yet mined: when to wait, and how to settle one the network dropped (README step 1).
export const UNDECIDED_SENT = "If it is still pending or not yet visible, it is undecided: wait until it is mined, or until another transaction from the Deployer EOA uses its nonce (a replacement). If neither has happened after 10 minutes, the Deployer EOA may settle it by sending a zero-value transfer to itself at that same nonce, which the run printed, with a gas price at least 10% higher (nodes usually refuse a smaller increase as underpriced): whichever of the two is mined decides, and a mined self-transfer counts as a different transaction that your team sent."
/// An unpause, an order or a replacement that the team cannot explain: the key is no longer the team's alone, and a new
/// deployment from the same key would be open to the same person.
export const KEY_COMPROMISE = "If nobody on the team can explain an unpause, an order placed, or a transaction that replaced the deployment or the nomination, treat the Deployer EOA's key as compromised: after any pause, stop, and do not deploy again until a new Deployer EOA is in the spec and in handover-lib.ts's EXPECTED."
/// Once the deployment is sent. A failed read never means deploying again: LO_RESUME_DEPLOY_TX continues from the
/// deployment that is on chain (README step 1).
export const STEP2_NEXT = "This run sent no nomination. Do not start a new deployment yet: send mode without LO_RESUME_DEPLOY_TX deploys another contract. Check the deployment on an explorer. " + UNDECIDED_SENT + " If it succeeded, or a replacement with the same input did, run send mode with LO_RESUME_DEPLOY_TX set to the hash that was mined: it deploys nothing, checks that deployment and nominates VinuSafe. If the RPC keeps failing or stays behind, run that same send mode command with VINUSWAP_RPC_URL set to another RPC. If it reverted, or a different transaction replaced it, this run created no contract: restart from step 1. If the checks find any problem other than a node that is behind, an RPC that contradicts itself about this transaction included, check the deployment again on another RPC, which sends nothing: set LO_RESUME_DEPLOY_TX and LO_RPC_URL, and leave LO_DEPLOY_SEND unset. If that run finds the problem too, abandon the contract, which the Deployer EOA still owns, and restart from step 1. If the two disagree, or there is no other RPC, nominate nothing and abandon nothing until an explorer or #45's own node shows which is right. Then, if the problem is real, abandon the contract and restart from step 1; if it is not, run send mode with LO_RESUME_DEPLOY_TX, with VINUSWAP_RPC_URL set to the RPC that is right and LO_RPC_URL unset. If the problems show it unpaused or with an order placed, handle it as an incident first: the Deployer EOA pauses it and checks paused() == true, and any order follows spec §9.4 steps 2-3. " + KEY_COMPROMISE
/// Once the nomination is sent.
export const STEP3_CHECK = "Do not start a new deployment. Check this nomination on an explorer. " + UNDECIDED_SENT + " If it succeeded, or a replacement with the same input did, continue with safe-acceptance.ts (step 4), whose checks require it. If it reverted, or a different transaction that your team sent replaced it, run send mode with LO_RESUME_DEPLOY_TX set to the deployment's hash: it deploys nothing, checks the deployment again and nominates VinuSafe. " + KEY_COMPROMISE

/// When a send fails without a hash, the transaction may still be on chain.
export const MAYBE_SENT = "It may have been broadcast: before anything else, check the Deployer EOA's latest nonce and transactions on an explorer, and do not run send mode again until you know which (README step 1 says when it counts as not broadcast)."
/// A deployment that was not broadcast left nothing on chain.
export const STEP2_NOT_SENT = 'If it was not broadcast, nothing is on chain: restart from step 1.'
/// A nomination that was not broadcast leaves the deployment live and un-nominated.
export function step3NotSent(settlement: string) {
  return `If it was not broadcast, the deployment at ${settlement} is live, not nominated and still owned by the Deployer EOA: run send mode with LO_RESUME_DEPLOY_TX set to the deployment's hash, which deploys nothing, checks the deployment again and nominates VinuSafe. Never run send mode without it: that deploys a new contract.`
}

// Errors on the signer's path come from Hardhat's provider and ethers, whose messages can carry the RPC URL, so they
// show only their code and a fixed label (describeError) and carry no cause.

/// A call to the signer or its provider (its address, its chain id), with its error made safe to print.
export async function signerCall<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (e: any) {
    throw Object.assign(new Error(`${what} failed (${describeError(e)})`), { code: safeCode(e) })
  }
}

/// Sends a transaction. ethers broadcasts and then looks the transaction up: a failed lookup rejects with the hash in
/// transactionHash, and a lost reply to the broadcast rejects with no hash. Either failure names what to do next: with
/// a hash, the step's guidance; without one, MAYBE_SENT first, then what to do in each case. The lookup has no time
/// limit, so a node that accepted the transaction but never shows it makes the send hang with no hash: deploy.ts prints
/// a line before each send saying what to do then (README step 1).
export async function sendStep<T>(send: () => Promise<T>, what: string, next: string, notSent: string): Promise<T> {
  try {
    return await send()
  } catch (e: any) {
    const hash = isTxHash(e?.transactionHash) ? e.transactionHash : undefined
    const message = hash
      ? `${what} was sent in ${hash}, but the send did not complete (${describeError(e)}). ${next}`
      : `${what} failed (${describeError(e)}). ${MAYBE_SENT} If it was broadcast: ${next} ${notSent}`
    throw Object.assign(new Error(message), { code: safeCode(e) })
  }
}

/// Waits for a sent transaction's receipt. A failure names the transaction and what to do next, and tells a revert and a
/// replacement (with the same input, which did what this one would have, or a different transaction) from a wait that
/// failed. ethers calls a replacement 'repriced' when its input, recipient and value are the same.
export async function waitSent<T>(tx: { hash: string; wait(): Promise<T> }, sent: string, next: string): Promise<T> {
  try {
    return await tx.wait()
  } catch (e: any) {
    let why = `waiting for its receipt failed (${describeError(e)})`
    if (e?.code === 'CALL_EXCEPTION' && e.receipt?.status === 0) why = 'it was mined and reverted'
    if (e?.code === 'TRANSACTION_REPLACED' && isTxHash(e.replacement?.hash)) {
      const what = e.reason === 'repriced' ? 'a transaction with the same input' : 'a different transaction'
      why = `it was replaced by ${what}, ${e.replacement.hash}${e.receipt?.status === 0 ? ', which reverted' : ''}`
    }
    throw Object.assign(new Error(`${sent} in ${tx.hash}, but ${why}. ${next}`), { code: safeCode(e) })
  }
}

/// The hash and nonce of a transaction just sent, before its receipt: the operator records them at once, since waiting
/// for a receipt has no time limit and an interrupted run would otherwise lose them.
export type OnSent = (sent: { txHash: string; nonce: number; address?: string }) => void

/// A message and its code, never an error object and its cause chain: what the CLIs print for an error.
export function errorText(e: any): string {
  const code = safeCode(e)
  return `${e?.message ?? String(e)}${code !== undefined ? ` (code ${code})` : ''}`
}

/// `nonce`, when given, is the only nonce this can deploy at, so repeating the call cannot make a second contract.
export async function deploy(deployer: Signer, onSent: OnSent = () => undefined, nonce?: number) {
  const from = await signerCall("the deployer's address", () => deployer.getAddress())
  const Settlement = await ethers.getContractFactory('LimitOrderSettlement', deployer)
  const c = await sendStep(() => Settlement.deploy(EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, from, nonce === undefined ? {} : { nonce }), 'the deployment', STEP2_NEXT, STEP2_NOT_SENT)
  onSent({ txHash: c.deployTransaction.hash, nonce: c.deployTransaction.nonce, address: c.address })
  const receipt = await waitSent(c.deployTransaction, `the deployment of ${c.address} was sent`, STEP2_NEXT)
  return { address: c.address, txHash: receipt.transactionHash, block: receipt.blockNumber, nonce: c.deployTransaction.nonce }
}

// What to do when LO_RESUME_DEPLOY_TX's transaction cannot be used: the runbook's row says how to decide.
const RESUME_NEXT = "Check on an explorer that this hash is the deployment's, then follow the row for a deployment hash in README step 1's table."

/// The deployment that `deployTx` made, with its nonce, to continue from or to check without deploying again. Only an
/// audited creation from the Deployer EOA qualifies (deployTxChecks). Sends nothing.
export async function resumeDeployment(r: StrictReader, deployTx: string) {
  if (!isTxHash(deployTx)) throw new Error('set LO_RESUME_DEPLOY_TX to the hash of the mined deployment')
  const failed = (e: any) => {
    throw Object.assign(new Error(`reading the deployment ${deployTx} failed: ${e?.message ?? e}. Nothing was sent: run the same command again. If it fails again: ${RESUME_NEXT}`), { code: e?.code, cause: e })
  }
  const receipt = await r.receipt(deployTx).catch(failed)
  if (!receipt) throw new Error(`${deployTx} has no receipt: it is not mined, or the node is behind. Nothing was sent. ${RESUME_NEXT}`)
  if (!receipt.contractAddress) throw new Error(`${deployTx} created no contract. Nothing was sent. ${RESUME_NEXT}`)
  const { problems, nonce } = await deployTxChecks(r, receipt.contractAddress, deployTx).catch(failed)
  if (problems.length) throw new Error(`${deployTx} is not a deployment to continue from: ${problems.join('; ')}. Nothing was sent. ${RESUME_NEXT}`)
  return { address: receipt.contractAddress, txHash: deployTx, block: receipt.blockNumber, nonce }
}

/// Step 2's reads after the deployment, passed to `show`. A failed read or any problem throws, naming the deployment
/// and STEP2_NEXT. A contract that VinuSafe already owns, or whose only difference is that VinuSafe is already nominated,
/// is past step 3: nothing is sent and nothing is abandoned.
export async function checkDeployment(r: StrictReader, d: { address: string; txHash: string; block: number }, deployer: string, show: (reads: Record<string, unknown>) => void) {
  const post = await postDeployReads(r, d.address, deployer, d.block).catch((e) => {
    throw Object.assign(new Error(`step 2 reads failed after deploying ${d.address} in ${d.txHash}: ${e?.message ?? e}. ${STEP2_NEXT}`), { code: e?.code, cause: e })
  })
  show(post.reads)
  if (post.reads.owner === EXPECTED.vinuSafe) {
    throw new Error(`VinuSafe already owns ${d.address} (${d.txHash}): the acceptance has executed. Nothing was sent. If step 5 has not run yet, run safe-acceptance.ts with LO_PHASE=post-accept, and follow what it says; after step 5 the handover is complete.`)
  }
  if (post.problems.length === 1 && post.problems[0] === NOT_ZERO_PENDING && post.reads.pendingOwner === EXPECTED.vinuSafe) {
    throw new Error(`${d.address} (${d.txHash}) already has VinuSafe nominated. Nothing more to send: continue with safe-acceptance.ts (step 4).`)
  }
  if (post.problems.length) throw new Error(`step 2 checks failed for ${d.address} (${d.txHash}): ${post.problems.join('; ')}. ${STEP2_NEXT}`)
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
/// transaction's block and nonce.
export async function deployTxChecks(r: StrictReader, settlement: string, deployTx: string, sink: string[] = []): Promise<{ problems: string[]; block?: number; nonce?: number }> {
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
  return { problems: sink.slice(start), block: receipt.blockNumber, nonce: tx.nonce }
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
    if ((reads.pendingOwner = await v('pendingOwner')) !== ethers.constants.AddressZero) problems.push(NOT_ZERO_PENDING)
    if ((reads.DEPLOY_BLOCK = (await v('DEPLOY_BLOCK')).toNumber()) !== deployBlock) problems.push(`DEPLOY_BLOCK() ${reads.DEPLOY_BLOCK} != the deploy block ${deployBlock}`)
    if ((reads.nextOrderId = (await v('nextOrderId')).toNumber()) !== 1) problems.push('nextOrderId() != 1')
    return { reads, problems }
  } catch (e) {
    throw withFound(e, problems)
  }
}

// ------------------------------------------------------------------------------------------- step 3: nominate

export async function nominate(deployer: Signer, address: string, r: StrictReader, onSent: OnSent = () => undefined, nonce?: number) {
  const data = (await settlementInterface()).encodeFunctionData('transferOwnership', [EXPECTED.vinuSafe])
  if (data.slice(0, 10) !== SELECTORS.transferOwnership) throw new Error('transferOwnership selector')
  checkAddress('nominee', utils.getAddress('0x' + data.slice(34, 74)), EXPECTED.vinuSafe)
  const tx = await sendStep(() => deployer.sendTransaction({ to: address, data, ...(nonce === undefined ? {} : { nonce }) }), `the nomination of ${EXPECTED.vinuSafe}`, STEP3_CHECK, step3NotSent(address))
  onSent({ txHash: tx.hash, nonce: tx.nonce })
  const receipt = await waitSent(tx, `the nomination of ${EXPECTED.vinuSafe} was sent`, STEP3_CHECK)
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
  tx.safeTxHash = localSafeTxHash(tx)
  return tx
}

// Safe v1.4.1's EIP-712 types: its domain is the chain id and the Safe's address, with no name or version.
const SAFE_TX_TYPES = {
  SafeTx: [
    ['to', 'address'], ['value', 'uint256'], ['data', 'bytes'], ['operation', 'uint8'], ['safeTxGas', 'uint256'], ['baseGas', 'uint256'],
    ['gasPrice', 'uint256'], ['gasToken', 'address'], ['refundReceiver', 'address'], ['nonce', 'uint256'],
  ].map(([name, type]) => ({ name, type })),
}

/// The hash the owners approve, computed here from the file's fields alone, so no RPC can substitute another
/// transaction's hash. validateSafeTx also compares it with VinuSafe's own answer.
export function localSafeTxHash(tx: SafeTxFile): string {
  const { to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce } = tx
  return utils._TypedDataEncoder.hash({ chainId: tx.chainId, verifyingContract: tx.safe }, SAFE_TX_TYPES, { to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce })
}

/// VinuSafe's getTransactionHash for the file's fields, at block `at` (latest when omitted).
export async function safeTxHash(r: StrictReader, tx: SafeTxFile, at?: Snapshot): Promise<string> {
  const block = at ?? (await r.block())
  const args = [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce]
  return (await r.view(SAFE, EXPECTED.vinuSafe, 'getTransactionHash', args, block.hash))[0]
}

/// The Safe file's schema: exactly the template's keys plus safeTxHash, each with its type and format, and every value
/// that §9.3 step 4 fixes, with safeTxHash the hash of those fields (localSafeTxHash). Returns problems, empty when it
/// conforms; none shows the right hash, so a failed run prints nothing to approve. The nonce is checked on chain.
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
  if (problems.length) return problems
  let hash: string
  try {
    hash = localSafeTxHash(f as unknown as SafeTxFile)
  } catch {
    // A format the checks above allow and the encoder does not: a wrong checksum, or a nonce above uint256.
    return ["safeTxHash cannot be computed: an address has a wrong checksum, or the nonce is too large"]
  }
  if ((f.safeTxHash as string).toLowerCase() !== hash) problems.push("safeTxHash is not the hash of the file's fields")
  return problems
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
//
// Why the state carries safety (spec §9.3, handover README). In LimitOrderSettlement.sol, nextOrderId is written only
// by its initialiser (= 1) and by `nextOrderId++` in placeOrder, and never goes down; fill and cancelOrder revert
// UnknownOrder for an order that does not exist (fill also reverts while paused); the owner can only pause, unpause and
// transfer ownership. So, for a contract that deployTxChecks shows was created by the verified deploy transaction (so
// the audited constructor set the initial state; matching runtime code alone does not prove that), the audited code at
// the address, owner, pendingOwner, paused() == true and nextOrderId() == 1, all read at one block hash, show that no
// order was ever placed and that the contract is paused at that block. Past pauses, unpauses or ownership changes leave
// nothing else behind, so event logs are not read.

/// The §9.3 step 4 state checks. First the deploy-transaction checks, by transaction hash and block height: `deployTx`,
/// the hash deploy.ts prints, created `settlement` from the audited creation code in a canonical block
/// (deployTxChecks). Then the code and state reads, all at one snapshot block named by its hash (latest unless `at`
/// gives a block number or snapshot): the code is the audited artifact with the expected immutables (codeChecks); DEPLOY_BLOCK() is the
/// creation's block; before acceptance owner = Deployer EOA and pendingOwner = VinuSafe, after it owner = VinuSafe and
/// pendingOwner = 0; in both, paused and nextOrderId == 1. The snapshot block must still have the same hash at the end.
/// Returns every problem found; a failed read throws, carrying the problems found before it.
export async function stateChecks(r: StrictReader, settlement: string, deployTx: string, phase: 'pre-accept' | 'post-accept', at?: number | Snapshot) {
  const problems: string[] = []
  const lo = await settlementInterface()
  try {
    const created = await deployTxChecks(r, settlement, deployTx, problems)
    const snap = typeof at === 'object' ? at : await r.block(at)
    // blockTime is compared with the chain head's time on an explorer (handover README, freshness).
    const reads: Record<string, unknown> = { block: snap.number, blockHash: snap.hash, blockTime: new Date(snap.timestamp * 1000).toISOString(), deployTx }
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
    // The reads that carry the safety claim (see above).
    const pre = phase === 'pre-accept'
    const owner = (reads.owner = utils.getAddress(await v('owner')))
    if (owner !== (pre ? EXPECTED.deployer : EXPECTED.vinuSafe)) problems.push(pre ? 'owner() != Deployer EOA' : 'owner() != VinuSafe')
    const pendingOwner = (reads.pendingOwner = utils.getAddress(await v('pendingOwner')))
    if (pendingOwner !== (pre ? EXPECTED.vinuSafe : ethers.constants.AddressZero)) problems.push(pre ? 'pendingOwner() != VinuSafe' : 'pendingOwner() != 0')
    if ((reads.paused = await v('paused')) !== true) problems.push('paused() != true')
    const nextOrderId = (reads.nextOrderId = (await v('nextOrderId')).toNumber())
    if (nextOrderId !== 1) problems.push(`nextOrderId() == ${nextOrderId}, expected 1`)

    const end = await r.block(snap.number)
    if (end.hash.toLowerCase() !== snap.hash.toLowerCase()) problems.push(`block ${snap.number} changed hash during the checks (${snap.hash} then ${end.hash})`)
    return { snapshot: snap, reads, problems }
  } catch (e) {
    throw withFound(e, problems)
  }
}

/// Validates a Safe acceptance file against a deployed settlement (§9.3 step 4, the ticket's acceptance criterion): the
/// file's schema, every fixed value and the safeTxHash, computed locally; then, at one snapshot block, the nonce rule,
/// VinuSafe's own hash of the file and an eth_call
/// of the call from the Safe; then the pre-accept state checks (the deploy-transaction checks, and the code and state
/// reads at that snapshot block). Returns every problem found (ok when there are none); a
/// failed read throws. The Safe nonce is read again at the latest block last, so a Safe transaction mined while the
/// checks ran makes the file stale instead of passing; a latest block that went back, a latest block at a later height
/// with the snapshot's hash, or a snapshot block that changed hash meanwhile, is a problem too. These latest-block
/// checks are this function's: the post-accept run reads one snapshot block and re-reads only its hash.
export async function validateSafeTx(r: StrictReader, tx: unknown, template: SafeTxFile, settlement: string, opts: { chainId?: number; deployTx: string; snapshot?: Snapshot }) {
  const schema = safeFileProblems(tx, template, settlement, opts.chainId ?? CHAIN_ID)
  if (schema.length) return { ok: false, problems: schema, callOk: false }
  const file = tx as SafeTxFile
  const problems: string[] = []
  try {
    const snap = opts.snapshot ?? (await r.block()) // a generated file passes the snapshot it was built at
    const nonce = (await r.view(SAFE, EXPECTED.vinuSafe, 'nonce', [], snap.hash))[0].toString()
    if (file.nonce !== nonce) problems.push(`nonce ${file.nonce} != VinuSafe.nonce() ${nonce}: regenerate the file`)
    // The file's hash is already the locally computed one (safeFileProblems): VinuSafe must agree.
    if ((await safeTxHash(r, file, snap)).toLowerCase() !== file.safeTxHash!.toLowerCase()) problems.push("VinuSafe.getTransactionHash() is not the hash computed from the file's fields: do not trust this RPC")
    const sim = await simulateAcceptance(r, settlement, snap)
    if (sim.problem) problems.push(sim.problem)
    const state = await stateChecks(r, settlement, opts.deployTx, 'pre-accept', snap)
    problems.push(...state.problems)
    const latest = await r.block()
    if (latest.number < snap.number) problems.push(`the node went back: its latest block ${latest.number} precedes the snapshot block ${snap.number}`)
    else if (latest.number === snap.number && latest.hash.toLowerCase() !== snap.hash.toLowerCase()) problems.push(`block ${snap.number} changed hash during the checks (${snap.hash} then ${latest.hash})`)
    // One hash names one block: a later height with the snapshot's hash would make the nonce re-read below the snapshot again.
    else if (latest.number > snap.number && latest.hash.toLowerCase() === snap.hash.toLowerCase()) problems.push(`block hash ${snap.hash} names both block ${snap.number} and block ${latest.number}`)
    const nonceAfter = (await r.view(SAFE, EXPECTED.vinuSafe, 'nonce', [], latest.hash))[0].toString()
    if (nonceAfter !== nonce) problems.push(`VinuSafe.nonce() moved from ${nonce} to ${nonceAfter} during validation: regenerate the file`)
    const end = await r.block(snap.number)
    if (end.hash.toLowerCase() !== snap.hash.toLowerCase()) problems.push(`block ${snap.number} changed hash after the checks (${snap.hash} then ${end.hash})`)
    return { ok: problems.length === 0, problems, safeTxHash: file.safeTxHash, safeNonce: nonce, callOk: sim.callOk, state: state.reads }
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
