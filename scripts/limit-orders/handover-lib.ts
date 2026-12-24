// Deploy-and-handover library for LimitOrderSettlement (spec docs/limit-orders/limit-order-settlement.md §9.3).
//
// Used by scripts/limit-orders/deploy.ts and safe-acceptance.ts, and by the chain-207 fork rehearsal
// (test/limit-orders/handover.fork.spec.ts). Everything here is either a read (eth_call, eth_getCode, eth_getLogs)
// or a transaction sent by the signer the caller passes in. Deployment itself is owner ticket #45, after the audit
// (#28): nothing in this repository's CI or tests sends a transaction to chain 207.
import path from 'path'
import { artifacts, ethers } from 'hardhat'
import { BigNumber, Contract, Signer, providers, utils } from 'ethers'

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

export function checkAddress(label: string, actual: string, expected: string) {
  // Character by character, checksummed (§9.3 step 3).
  if (utils.getAddress(actual) !== utils.getAddress(expected)) {
    throw new Error(`${label}: ${actual} != expected ${expected}`)
  }
}

// hardhat-ethers' getContractAt accepts only a Signer, so a read-only handle is built from the artifact's ABI.
export async function settlementAt(address: string, signerOrProvider: Signer | providers.Provider): Promise<Contract> {
  const { abi } = await artifacts.readArtifact('LimitOrderSettlement')
  return new ethers.Contract(address, abi, signerOrProvider)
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
export async function preDeployComparison(provider: providers.Provider, deployer: string) {
  checkAddress('deployer', deployer, EXPECTED.deployer)
  const router = new ethers.Contract(EXPECTED.router, ['function WETH9() view returns (address)', 'function factory() view returns (address)'], provider)
  checkAddress('router.WETH9()', await router.WETH9(), EXPECTED.wvc)
  checkAddress('router.factory()', await router.factory(), EXPECTED.factory)
  const info = await artifactInfo()
  return {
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
// `code`, when given, is the bytes the caller already read, so one answer decides both "no code yet" and "differs".
export async function runtimeMatches(provider: providers.Provider, address: string, code?: string): Promise<{ ok: boolean; immutables: Record<string, string> }> {
  const info = await artifactInfo()
  const onchain = utils.arrayify(code ?? (await provider.getCode(address)))
  const local = utils.arrayify(info.deployedBytecode)
  if (onchain.length !== local.length) return { ok: false, immutables: {} }
  const masked = new Uint8Array(onchain)
  const immutables: Record<string, string> = {}
  let consistent = true
  for (const [id, refs] of Object.entries(info.immutableReferences)) {
    for (const r of refs) {
      const value = utils.hexlify(onchain.slice(r.start, r.start + r.length))
      if (immutables[id] !== undefined && immutables[id] !== value) consistent = false
      immutables[id] = value
      for (let i = r.start; i < r.start + r.length; i++) masked[i] = local[i]
    }
  }
  return { ok: consistent && utils.hexlify(masked) === utils.hexlify(local), immutables }
}

/// The deployed code is the audited artifact wired to the expected router, WVC and factory. Each problem is pushed to
/// `problems` as soon as it is read, so a later read that throws cannot discard it; returns `problems`, empty when the
/// code is right. `code`: as for runtimeMatches.
export async function codeChecks(provider: providers.Provider, address: string, code?: string, problems: string[] = []): Promise<string[]> {
  if (!(await runtimeMatches(provider, address, code)).ok) {
    problems.push('runtime code differs from the artifact')
    return problems
  }
  const c = await settlementAt(address, provider)
  if (utils.getAddress(await c.ROUTER()) !== EXPECTED.router) problems.push('ROUTER()')
  if (utils.getAddress(await c.WVC()) !== EXPECTED.wvc) problems.push('WVC()')
  if (utils.getAddress(await c.FACTORY()) !== EXPECTED.factory) problems.push('FACTORY()')
  return problems
}

/// The creation transaction's input #45 sends (§9.3 step 2): the artifact's creation code followed by the ABI-encoded
/// EXPECTED constructor arguments, initialOwner the Deployer EOA.
export async function creationData(): Promise<string> {
  const art = await artifacts.readArtifact('LimitOrderSettlement')
  const args = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'address'], [EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, EXPECTED.deployer])
  return utils.hexConcat([art.bytecode, args])
}

/// The deployment itself: `deployTx` is a plain creation transaction from the Deployer EOA whose input is
/// creationData(), it succeeded, and it created `settlement`. The runtime check alone does not prove this: custom
/// creation code can install the audited runtime with chosen immutables (DEPLOY_BLOCK among them) and pre-set storage,
/// such as token approvals, without running the audited constructor.
/// `inputProblems` mean `deployTx` is not shown to be this settlement's creation (not found, which a lagging node can
/// also cause; not a creation; it created another address): that proves nothing about the deployment, so check
/// LO_DEPLOY_TX and run again. Once it is shown to have created `settlement`, a wrong sender, input or status is a
/// state problem, and `block` is its block.
export async function deployTxChecks(provider: providers.Provider, settlement: string, deployTx: string): Promise<{ problems: string[]; inputProblems: string[]; block?: number }> {
  if (!isTxHash(deployTx)) throw new Error('set LO_DEPLOY_TX to the deployment transaction hash that deploy.ts printed')
  const [tx, receipt] = await Promise.all([provider.getTransaction(deployTx), provider.getTransactionReceipt(deployTx)])
  if (!tx || !receipt) return { problems: [], inputProblems: [`deploy transaction ${deployTx} not found`] }
  if (tx.to) return { problems: [], inputProblems: ['deploy transaction is not a contract creation'] }
  if (!receipt.contractAddress || utils.getAddress(receipt.contractAddress) !== utils.getAddress(settlement)) {
    return { problems: [], inputProblems: [`deploy transaction created ${receipt.contractAddress}, not ${settlement}`] }
  }
  const problems: string[] = []
  if (utils.getAddress(tx.from) !== EXPECTED.deployer) problems.push(`deploy transaction sent by ${tx.from}, not the Deployer EOA`)
  if (tx.data.toLowerCase() !== (await creationData()).toLowerCase()) problems.push('deploy transaction input != audited creation code + expected constructor arguments')
  if (receipt.status !== 1) problems.push('deploy transaction reverted')
  return { problems, inputProblems: [], block: receipt.blockNumber }
}

export function isTxHash(h: unknown): h is string {
  return typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h)
}

/// §9.3 step 2 reads.
export async function postDeployReads(provider: providers.Provider, address: string, deployer: string) {
  const code = await codeChecks(provider, address)
  const c = await settlementAt(address, provider)
  const reads = {
    paused: await c.paused(),
    owner: await c.owner(),
    pendingOwner: await c.pendingOwner(),
    ROUTER: await c.ROUTER(),
    WVC: await c.WVC(),
    FACTORY: await c.FACTORY(),
    DEPLOY_BLOCK: (await c.DEPLOY_BLOCK()).toNumber(),
    nextOrderId: (await c.nextOrderId()).toNumber(),
    runtimeMatches: !code.includes('runtime code differs from the artifact'),
  }
  const problems: string[] = [...code]
  if (reads.paused !== true) problems.push('paused() != true')
  if (utils.getAddress(reads.owner) !== utils.getAddress(deployer)) problems.push('owner() != deployer')
  if (reads.pendingOwner !== ethers.constants.AddressZero) problems.push('pendingOwner() != 0')
  if (reads.nextOrderId !== 1) problems.push('nextOrderId() != 1')
  return { reads, problems }
}

// ------------------------------------------------------------------------------------------- step 3: nominate

export async function nominate(deployer: Signer, address: string) {
  const c = await settlementAt(address, deployer)
  const data = c.interface.encodeFunctionData('transferOwnership', [EXPECTED.vinuSafe])
  if (data.slice(0, 10) !== SELECTORS.transferOwnership) throw new Error('transferOwnership selector')
  checkAddress('nominee', utils.getAddress('0x' + data.slice(34, 74)), EXPECTED.vinuSafe)
  const receipt = await (await deployer.sendTransaction({ to: address, data })).wait()
  checkAddress('pendingOwner()', await c.pendingOwner(), EXPECTED.vinuSafe)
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
export async function buildSafeTx(
  provider: providers.Provider,
  template: SafeTxFile,
  settlement: string,
  chainId: number = CHAIN_ID
): Promise<SafeTxFile> {
  const safe = new ethers.Contract(template.safe, SAFE_ABI, provider)
  const tx: SafeTxFile = { ...template, chainId, to: utils.getAddress(settlement), nonce: (await safe.nonce()).toString() }
  tx.safeTxHash = await safeTxHash(provider, tx)
  return tx
}

export async function safeTxHash(provider: providers.Provider, tx: SafeTxFile): Promise<string> {
  const safe = new ethers.Contract(tx.safe, SAFE_ABI, provider)
  return safe.getTransactionHash(tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce)
}

// Appends to `out` chunk by chunk, so the logs earlier chunks returned survive a failure in a later one.
async function scanLogs(provider: providers.Provider, address: string, topics: string[], from: number, to: number, out: providers.Log[]) {
  for (let start = from; start <= to; start += LOG_CHUNK) {
    const end = Math.min(start + LOG_CHUNK - 1, to)
    out.push(...(await provider.getLogs({ address, fromBlock: start, toBlock: end, topics: [topics] })))
  }
}

/// The §9.3 step 4 state checks, in this order:
/// 1. `deployTx`, the hash deploy.ts prints, created `settlement` (deployTxChecks). Until that is shown nothing links
///    the address to the deployment, so any failure there is an input problem and the remaining checks do not run.
/// 2. The code at `settlement` is the audited artifact with the expected wiring (codeChecks). No code at all, from a
///    creation that succeeded with the audited input, means the node answering is behind: an RPC problem.
/// 3. DEPLOY_BLOCK() is the creation's block; before acceptance owner = Deployer EOA and pendingOwner = VinuSafe, after
///    it owner = VinuSafe and pendingOwner = 0; in both, paused and nextOrderId == 1. Read at `toBlock` (latest by
///    default), each checked as soon as it is read.
/// 4. No Unpaused or OrderPlaced log from the deploy block through `toBlock`, scanned last.
/// Ownership that shows another step (accepted already or not nominated yet in pre-accept, not accepted yet in
/// post-accept) is an input problem naming LO_PHASE or the step, not a state problem. A read that throws becomes an RPC problem and ends the checks, but every
/// problem already decided stays in the result. `problems` holds them all.
export async function stateChecks(provider: providers.Provider, settlement: string, deployTx: string, phase: 'pre-accept' | 'post-accept', toBlock?: number) {
  if (!isTxHash(deployTx)) throw new Error('set LO_DEPLOY_TX to the deployment transaction hash that deploy.ts printed')
  const stateProblems: string[] = []
  const inputProblems: string[] = []
  const rpcProblems: string[] = []
  const reads: Record<string, unknown> = { deployTx }
  const logs: providers.Log[] = []
  const result = () => ({ reads, problems: [...inputProblems, ...stateProblems, ...rpcProblems], stateProblems, inputProblems, rpcProblems })
  try {
    const created = await deployTxChecks(provider, settlement, deployTx)
    if (created.inputProblems.length) {
      inputProblems.push(...created.inputProblems)
      return result()
    }
    stateProblems.push(...created.problems)
    const runtime = await provider.getCode(settlement)
    if (runtime === '0x') {
      if (!created.problems.length) rpcProblems.push(`no code at ${settlement} yet although its creation succeeded: the node is behind, run again`)
      return result()
    }
    const before = stateProblems.length
    await codeChecks(provider, settlement, runtime, stateProblems)
    reads.codeMatches = stateProblems.length === before
    if (!reads.codeMatches) return result()
    const c = await settlementAt(settlement, provider)
    const latest = toBlock ?? (await provider.getBlockNumber())
    reads.block = latest
    const deployBlock = (await c.DEPLOY_BLOCK()).toNumber()
    reads.deployBlock = deployBlock
    if (created.block !== undefined && created.block !== deployBlock) stateProblems.push(`DEPLOY_BLOCK() ${deployBlock} != the deploy transaction's block ${created.block}`)
    const zero = ethers.constants.AddressZero
    const owner = utils.getAddress(await c.owner({ blockTag: latest }))
    reads.owner = owner
    // An owner that is neither role fails both phases: recorded before the next read can fail.
    const strangeOwner = owner !== EXPECTED.deployer && owner !== EXPECTED.vinuSafe
    if (strangeOwner) stateProblems.push(phase === 'pre-accept' ? 'owner() != Deployer EOA' : 'owner() != VinuSafe')
    const pendingOwner = utils.getAddress(await c.pendingOwner({ blockTag: latest }))
    reads.pendingOwner = pendingOwner
    // Ownership that shows another step of the handover is a wrong LO_PHASE or a step not run yet (or a node that is
    // behind): an input problem, never a reason to abandon.
    let otherStep: string | undefined
    if (!strangeOwner && phase === 'pre-accept' && owner === EXPECTED.vinuSafe && pendingOwner === zero) {
      otherStep = 'owner() is already VinuSafe and pendingOwner() is 0: the acceptance has executed, so run the post-acceptance checks (LO_PHASE=post-accept)'
    } else if (!strangeOwner && phase === 'pre-accept' && owner === EXPECTED.deployer && pendingOwner === zero) {
      otherStep = 'pendingOwner() is 0: step 3 (nominate VinuSafe) has not executed, or the node does not show it yet; nominate, then run again'
    } else if (!strangeOwner && phase === 'post-accept' && owner === EXPECTED.deployer && pendingOwner === EXPECTED.vinuSafe) {
      otherStep = 'owner() is still the Deployer EOA with VinuSafe pending: the acceptance has not executed, or the node does not show it yet; run again once it is mined'
    }
    if (otherStep) inputProblems.push(otherStep)
    else if (phase === 'pre-accept') {
      if (!strangeOwner && owner !== EXPECTED.deployer) stateProblems.push('owner() != Deployer EOA')
      if (pendingOwner !== EXPECTED.vinuSafe) stateProblems.push('pendingOwner() != VinuSafe')
    } else {
      if (!strangeOwner && owner !== EXPECTED.vinuSafe) stateProblems.push('owner() != VinuSafe')
      if (pendingOwner !== zero) stateProblems.push('pendingOwner() != 0')
    }
    reads.paused = await c.paused({ blockTag: latest })
    if (reads.paused !== true) stateProblems.push('paused() != true')
    reads.nextOrderId = (await c.nextOrderId({ blockTag: latest })).toNumber()
    if (reads.nextOrderId !== 1) stateProblems.push(`nextOrderId() == ${reads.nextOrderId}, expected 1`)
    const from = Math.min(deployBlock, created.block ?? deployBlock) // the earlier of the two if they disagree
    try {
      await scanLogs(provider, settlement, [c.interface.getEventTopic('Unpaused'), c.interface.getEventTopic('OrderPlaced')], from, latest, logs)
    } finally {
      reads.unpausedOrPlacedLogs = logs.length
      if (logs.length) stateProblems.push(`${logs.length} Unpaused/OrderPlaced log(s) since the deploy block`)
    }
  } catch (e: any) {
    rpcProblems.push(`a read failed, so the checks after it did not run (${String(e?.code ?? 'error')}): ${String(e?.message ?? e).slice(0, 120)}`)
  }
  return result()
}

/// Validates a Safe acceptance file against a deployed settlement (§9.3 step 4, the ticket's acceptance criterion):
/// every field, the nonce rule, the safeTxHash, the pre-accept state checks, and an eth_call of the call from the Safe
/// (run only once the state checks finish cleanly enough to make its answer mean something; see below).
/// `fileProblems` mean the file is wrong or stale: regenerate it. `stateProblems` mean the deployment is not in the
/// state §9.3 requires: abandon it. `inputProblems` mean an input does not match this deployment (LO_DEPLOY_TX is not
/// LO_SETTLEMENT's creation, or LO_PHASE is the wrong phase): fix it and run again. `rpcProblems` mean a check could not run (a timeout, a rate limit): those checks decided nothing,
/// so validation fails and must be run again.
export async function validateSafeTx(provider: providers.JsonRpcProvider, tx: SafeTxFile, settlement: string, opts: { chainId?: number; deployTx: string }) {
  const fileProblems: string[] = []
  const expectChain = opts.chainId ?? CHAIN_ID
  if (tx.chainId !== expectChain) fileProblems.push(`chainId ${tx.chainId} != ${expectChain}`)
  // Field formats first: a field ethers cannot encode would otherwise fail the hash read locally and look like an RPC
  // failure, and running again with the same file can never pass.
  const formatProblems: string[] = []
  for (const k of ['nonce', 'value', 'safeTxGas', 'baseGas', 'gasPrice'] as const) {
    if (typeof tx[k] !== 'string' || !/^\d+$/.test(tx[k])) formatProblems.push(`${k} ${JSON.stringify(tx[k])} is not a decimal integer string`)
  }
  for (const k of ['safe', 'to', 'gasToken', 'refundReceiver'] as const) {
    if (typeof tx[k] !== 'string' || !utils.isAddress(tx[k])) formatProblems.push(`${k} ${JSON.stringify(tx[k])} is not an address`)
  }
  if (typeof tx.data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(tx.data)) formatProblems.push(`data ${JSON.stringify(tx.data)} is not hex byte data`)
  fileProblems.push(...formatProblems)
  const eq = (label: string, a: unknown, b: string) => {
    if (String(a).toLowerCase() !== b.toLowerCase()) fileProblems.push(`${label}: ${a} != ${b}`)
  }
  eq('safe', tx.safe, EXPECTED.vinuSafe)
  eq('to', tx.to, settlement)
  eq('value', tx.value, '0')
  eq('data', tx.data, SELECTORS.acceptOwnership)
  if (tx.operation !== 0) fileProblems.push('operation != 0 (CALL)')
  for (const k of ['safeTxGas', 'baseGas', 'gasPrice'] as const) eq(k, tx[k], '0')
  eq('gasToken', tx.gasToken, ethers.constants.AddressZero)
  eq('refundReceiver', tx.refundReceiver, ethers.constants.AddressZero)
  const rpcProblems: string[] = []
  // A failed read decides nothing, and the file checks already made stay in the result.
  const read = async <T>(what: string, f: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await f()
    } catch (e: any) {
      rpcProblems.push(`${what} could not be read (${String(e?.code ?? 'error')}): ${String(e?.message ?? e).slice(0, 120)}`)
      return undefined
    }
  }
  const safe = new ethers.Contract(EXPECTED.vinuSafe, SAFE_ABI, provider)
  const safeNonce = async () => (await safe.nonce()).toString() as string
  const nonce = await read('VinuSafe.nonce()', safeNonce)
  if (nonce !== undefined && tx.nonce !== nonce) fileProblems.push(`nonce ${tx.nonce} != VinuSafe.nonce() ${nonce}: regenerate the file`)
  const hash = formatProblems.length ? undefined : await read('the Safe transaction hash', () => safeTxHash(provider, { ...tx, safe: EXPECTED.vinuSafe }))
  if (!tx.safeTxHash) fileProblems.push('safeTxHash missing')
  else if (hash !== undefined && tx.safeTxHash.toLowerCase() !== hash.toLowerCase()) fileProblems.push(`safeTxHash ${tx.safeTxHash} != ${hash}`)

  const state = await stateChecks(provider, settlement, opts.deployTx, 'pre-accept')
  const stateProblems = [...state.stateProblems]
  const inputProblems = [...state.inputProblems]
  rpcProblems.push(...state.rpcProblems)
  // The acceptance is simulated only when the state checks finished on this deployment's audited code with no input
  // or RPC problem: a revert from another address (a wrong LO_SETTLEMENT), from a handover step that already ran or
  // has not run (a wrong LO_PHASE), or from state not fully read proves nothing about the deployment. It runs at the
  // block the state was read at.
  const simulate = state.reads.codeMatches === true && !state.inputProblems.length && !state.rpcProblems.length
  const sim = simulate ? await simulateAcceptance(provider, settlement, state.reads.block as number) : { callOk: false }
  if (sim.stateProblem) stateProblems.push(sim.stateProblem)
  if (sim.rpcProblem) rpcProblems.push(sim.rpcProblem)
  // Another Safe transaction mined while the checks ran makes the file stale: read the nonce again last.
  const nonceAfter = await read('VinuSafe.nonce() after the checks', safeNonce)
  if (nonce !== undefined && nonceAfter !== undefined && nonceAfter !== nonce) fileProblems.push(`VinuSafe.nonce() moved from ${nonce} to ${nonceAfter} during validation: regenerate the file`)
  const problems = [...fileProblems, ...inputProblems, ...stateProblems, ...rpcProblems]
  return { ok: problems.length === 0, problems, fileProblems, inputProblems, stateProblems, rpcProblems, safeTxHash: hash, safeNonce: nonce, callOk: sim.callOk, state: state.reads }
}

/// The acceptance itself, from the Safe, against the settlement: a raw eth_call, because ethers v5's provider.call()
/// returns revert data instead of throwing. It passes only on no error and exactly empty return data. A recognised
/// revert (isCallRevert) or non-empty return data is a state problem; anything else (a timeout, HTTP 429, a malformed
/// response or result) proves nothing about the deployment and is an RPC problem: the check must be run again.
export async function simulateAcceptance(provider: { send(method: string, params: unknown[]): Promise<any> }, settlement: string, block?: number) {
  const what = 'eth_call of acceptOwnership() from VinuSafe'
  const tag = block === undefined ? 'latest' : utils.hexValue(block)
  try {
    const ret: unknown = await provider.send('eth_call', [{ from: EXPECTED.vinuSafe, to: settlement, data: SELECTORS.acceptOwnership, value: '0x0' }, tag])
    if (ret === '0x') return { callOk: true }
    if (typeof ret !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(ret)) {
      return { callOk: false, rpcProblem: `${what} could not run (malformed result): ${JSON.stringify(ret)?.slice(0, 74)}` }
    }
    return { callOk: false, stateProblem: `${what} returned ${ret.slice(0, 74)}, expected 0x` }
  } catch (e: any) {
    const text = String(e?.message ?? e).slice(0, 120)
    if (isCallRevert(e)) return { callOk: false, stateProblem: `${what} reverts: ${text}` }
    return { callOk: false, rpcProblem: `${what} could not run (${String(e?.code ?? 'error')}): ${text}` }
  }
}

/// A revert of the call itself, recognised by the error's shape, never by the word "revert" anywhere in it (a gateway
/// error body can contain it). Chain 207 answers a reverting eth_call with JSON-RPC error -32000 "execution reverted"
/// (geth uses code 3 with "execution reverted: <reason>"). The in-process Hardhat network throws a SolidityError with
/// no `code` whose message starts with its VM wording; an error relayed from a node always carries a numeric code, so
/// the VM wording counts only without one (a gateway's -32603 "revert..." is not a revert). Hardhat's own errors
/// (HH110, an invalid JSON-RPC response) and ethers' transport errors (string codes such as SERVER_ERROR or TIMEOUT)
/// are never reverts.
export function isCallRevert(e: any): boolean {
  if (!e || e._isHardhatError === true || typeof e.code === 'string') return false
  const msg = String(e.message ?? '')
  if (e.code === 3 || e.code === -32000) return /^execution reverted(:|$)/i.test(msg)
  if (e.code !== undefined) return false
  return /^(VM Exception while processing transaction: )?(reverted\b|revert\b|invalid opcode|Transaction reverted)/i.test(msg)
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
