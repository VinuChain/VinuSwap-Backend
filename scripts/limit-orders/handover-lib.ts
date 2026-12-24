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

// Runtime code equals the artifact once the immutables' byte ranges are masked out in both (§9.3 step 2).
export async function runtimeMatches(provider: providers.Provider, address: string): Promise<{ ok: boolean; immutables: Record<string, string> }> {
  const info = await artifactInfo()
  const onchain = utils.arrayify(await provider.getCode(address))
  const local = utils.arrayify(info.deployedBytecode)
  if (onchain.length !== local.length) return { ok: false, immutables: {} }
  const masked = new Uint8Array(onchain)
  const immutables: Record<string, string> = {}
  for (const [id, refs] of Object.entries(info.immutableReferences)) {
    for (const r of refs) {
      immutables[id] = utils.hexlify(onchain.slice(r.start, r.start + r.length))
      for (let i = r.start; i < r.start + r.length; i++) masked[i] = local[i]
    }
  }
  return { ok: utils.hexlify(masked) === utils.hexlify(local), immutables }
}

/// §9.3 step 2 reads.
export async function postDeployReads(provider: providers.Provider, address: string, deployer: string) {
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
    runtimeMatches: (await runtimeMatches(provider, address)).ok,
  }
  const problems: string[] = []
  if (reads.paused !== true) problems.push('paused() != true')
  if (utils.getAddress(reads.owner) !== utils.getAddress(deployer)) problems.push('owner() != deployer')
  if (reads.pendingOwner !== ethers.constants.AddressZero) problems.push('pendingOwner() != 0')
  if (utils.getAddress(reads.ROUTER) !== EXPECTED.router) problems.push('ROUTER()')
  if (utils.getAddress(reads.WVC) !== EXPECTED.wvc) problems.push('WVC()')
  if (utils.getAddress(reads.FACTORY) !== EXPECTED.factory) problems.push('FACTORY()')
  if (reads.nextOrderId !== 1) problems.push('nextOrderId() != 1')
  if (!reads.runtimeMatches) problems.push('runtime code differs from the artifact')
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

async function scanLogs(provider: providers.Provider, address: string, topics: string[], from: number, to: number) {
  const out: providers.Log[] = []
  for (let start = from; start <= to; start += LOG_CHUNK) {
    const end = Math.min(start + LOG_CHUNK - 1, to)
    out.push(...(await provider.getLogs({ address, fromBlock: start, toBlock: end, topics: [topics] })))
  }
  return out
}

/// The §9.3 step 4 state checks: before acceptance (owner = deployer, pendingOwner = VinuSafe) or after it
/// (owner = VinuSafe, pendingOwner = 0); in both, paused, nextOrderId == 1 and no Unpaused or OrderPlaced log from the
/// deploy block through `toBlock` (latest by default).
export async function stateChecks(provider: providers.Provider, settlement: string, phase: 'pre-accept' | 'post-accept', toBlock?: number) {
  const c = await settlementAt(settlement, provider)
  const latest = toBlock ?? (await provider.getBlockNumber())
  const deployBlock = (await c.DEPLOY_BLOCK()).toNumber()
  const logs = await scanLogs(provider, settlement, [c.interface.getEventTopic('Unpaused'), c.interface.getEventTopic('OrderPlaced')], deployBlock, latest)
  const reads = {
    block: latest,
    owner: await c.owner({ blockTag: latest }),
    pendingOwner: await c.pendingOwner({ blockTag: latest }),
    paused: await c.paused({ blockTag: latest }),
    nextOrderId: (await c.nextOrderId({ blockTag: latest })).toNumber(),
    unpausedOrPlacedLogs: logs.length,
    deployBlock,
  }
  const problems: string[] = []
  if (phase === 'pre-accept') {
    if (utils.getAddress(reads.pendingOwner) !== EXPECTED.vinuSafe) problems.push('pendingOwner() != VinuSafe')
  } else {
    if (utils.getAddress(reads.owner) !== EXPECTED.vinuSafe) problems.push('owner() != VinuSafe')
    if (reads.pendingOwner !== ethers.constants.AddressZero) problems.push('pendingOwner() != 0')
  }
  if (reads.paused !== true) problems.push('paused() != true')
  if (reads.nextOrderId !== 1) problems.push(`nextOrderId() == ${reads.nextOrderId}, expected 1`)
  if (reads.unpausedOrPlacedLogs !== 0) problems.push(`${reads.unpausedOrPlacedLogs} Unpaused/OrderPlaced log(s) since the deploy block`)
  return { reads, problems }
}

/// Validates a Safe acceptance file against a deployed settlement (§9.3 step 4, the ticket's acceptance criterion):
/// every field, the nonce rule, the safeTxHash, the pre-accept state checks, and an eth_call of the call from the Safe.
export async function validateSafeTx(provider: providers.Provider, tx: SafeTxFile, settlement: string, opts: { chainId?: number } = {}) {
  const problems: string[] = []
  const expectChain = opts.chainId ?? CHAIN_ID
  if (tx.chainId !== expectChain) problems.push(`chainId ${tx.chainId} != ${expectChain}`)
  const eq = (label: string, a: string, b: string) => {
    if (a.toLowerCase() !== b.toLowerCase()) problems.push(`${label}: ${a} != ${b}`)
  }
  eq('safe', tx.safe, EXPECTED.vinuSafe)
  eq('to', tx.to, settlement)
  eq('value', tx.value, '0')
  eq('data', tx.data, SELECTORS.acceptOwnership)
  if (tx.operation !== 0) problems.push('operation != 0 (CALL)')
  for (const k of ['safeTxGas', 'baseGas', 'gasPrice'] as const) eq(k, tx[k], '0')
  eq('gasToken', tx.gasToken, ethers.constants.AddressZero)
  eq('refundReceiver', tx.refundReceiver, ethers.constants.AddressZero)
  const safe = new ethers.Contract(tx.safe, SAFE_ABI, provider)
  const nonce = (await safe.nonce()).toString()
  if (tx.nonce !== nonce) problems.push(`nonce ${tx.nonce} != VinuSafe.nonce() ${nonce}: regenerate the file`)
  const hash = await safeTxHash(provider, tx)
  if (tx.safeTxHash && tx.safeTxHash !== hash) problems.push(`safeTxHash ${tx.safeTxHash} != ${hash}`)
  const state = await stateChecks(provider, settlement, 'pre-accept')
  problems.push(...state.problems)
  // The call itself, from the Safe.
  let callOk = true
  try {
    await provider.call({ from: tx.safe, to: tx.to, data: tx.data, value: 0 })
  } catch (e: any) {
    callOk = false
    problems.push(`eth_call of acceptOwnership() from VinuSafe reverts: ${e.message?.slice(0, 120)}`)
  }
  return { ok: problems.length === 0, problems, safeTxHash: hash, safeNonce: nonce, callOk, state: state.reads }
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
