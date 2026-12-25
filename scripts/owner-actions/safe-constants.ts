// Pinned, owner-approved identity of the Safe that takes ownership, and a live
// check against it. Generators and checkers compare the chain to these values;
// they never adopt what they read as the new expectation.
import { ethers } from 'ethers'
import { ABI, ADDR, CHAIN_ID, codeHash, getLogs, must, ownerOverride, pad32, provider, RawLog, revertedWith, Sim, simulate, ZERO } from './lib'

// VinuSafe v1.4.1 deployment on chain 207 (MULTISIG-P/src/config.json safeConfig."207").
export const VINUSAFE = {
    version: '1.4.1',
    masterCopy: '0x4C8E030234284C3A857cFA413b0D793aB8844429',
    proxyFactory: '0xeAa0C090eE953b9F2fb803dd1A98D72cd8cf5Bed',
    fallbackHandler: '0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850',
    // runtime of every proxy the factory deployed (all 7 VinuSafes share it)
    proxyRuntimeKeccak: '0xaccfd3141d0e7ba3a63a211e6c1702695a885f77bc20ee0229640eddb407868a',
    proxyRuntimeSize: 171,
}

type SafeSpec = { address: string; owners: string[]; threshold: number }

// Recommended target: already the sole payee of both Controllers.
export const APPROVED_SAFE: SafeSpec = {
    address: ADDR.payee,
    owners: ['0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279', '0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE', '0x864bDC3E088dcC201262F0102af61FbdAbB1A511'],
    threshold: 2,
}

export const LOOKALIKE_SAFE = '0x4bF24314202c196f663e39862455558909FCaC76'
// Never a valid target, whatever the environment says.
const REJECTED_SAFES: Record<string, string> = {
    [LOOKALIKE_SAFE]: 'lookalike: same three owners as 0xA529…B93a but threshold 1 (any single key controls it)',
}
const MIN_THRESHOLD = 2

/**
 * The Safe this run targets. Default: APPROVED_SAFE. Another Safe (for example a
 * fresh higher-threshold one) needs TARGET_SAFE, EXPECT_OWNERS (comma-separated)
 * and EXPECT_THRESHOLD, all chosen by the owner; the live Safe must then match them.
 */
export function targetSafe(): SafeSpec {
    const env = process.env.TARGET_SAFE
    if (!env || ethers.utils.getAddress(env) === APPROVED_SAFE.address) return APPROVED_SAFE
    const address = ethers.utils.getAddress(env)
    if (REJECTED_SAFES[address]) throw new Error(`TARGET_SAFE ${address} is rejected: ${REJECTED_SAFES[address]}`)
    if (!process.env.EXPECT_OWNERS || !process.env.EXPECT_THRESHOLD) throw new Error('a TARGET_SAFE other than the approved Safe needs EXPECT_OWNERS and EXPECT_THRESHOLD')
    const spec = { address, owners: process.env.EXPECT_OWNERS.split(',').map(o => ethers.utils.getAddress(o.trim())), threshold: Number(process.env.EXPECT_THRESHOLD) }
    if (!(spec.threshold >= MIN_THRESHOLD && spec.threshold <= spec.owners.length)) throw new Error(`EXPECT_THRESHOLD must be between ${MIN_THRESHOLD} and the owner count`)
    return spec
}

/** The head of a Safe's module list. */
export const SENTINEL = '0x0000000000000000000000000000000000000001'
// Safe v1.4.1 keeps its guard and fallback handler at fixed keccak slots.
export const GUARD_SLOT = ethers.utils.id('guard_manager.guard.address')
export const FALLBACK_SLOT = ethers.utils.id('fallback_manager.handler.address')
export const slotAddr = async (a: string, slot: string) => ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_getStorageAt', [a, slot, 'latest']), 12))
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].map(x => x.toLowerCase()).sort().join() === [...b].map(x => x.toLowerCase()).sort().join()

/** Reads the Safe live and returns every way it differs from `spec` (empty = matches). */
export async function verifySafe(spec: SafeSpec) {
    const code = await codeHash(spec.address)
    const live = {
        runtimeCodeKeccak: code.keccak,
        runtimeCodeSize: code.size,
        masterCopy: await must(spec.address, ABI.safe, 'masterCopy'),
        version: await must(spec.address, ABI.safe, 'VERSION'),
        owners: (await must(spec.address, ABI.safe, 'getOwners')) as string[],
        threshold: Number(await must(spec.address, ABI.safe, 'getThreshold')),
        nonce: Number(await must(spec.address, ABI.safe, 'nonce')),
        modules: ((await must(spec.address, ABI.safe, 'getModulesPaginated', [SENTINEL, 10]))[0]) as string[],
        guard: await slotAddr(spec.address, GUARD_SLOT),
        fallbackHandler: await slotAddr(spec.address, FALLBACK_SLOT),
    }
    const problems: string[] = []
    if (REJECTED_SAFES[ethers.utils.getAddress(spec.address)]) problems.push(`rejected Safe: ${REJECTED_SAFES[ethers.utils.getAddress(spec.address)]}`)
    if (live.runtimeCodeKeccak !== VINUSAFE.proxyRuntimeKeccak || live.runtimeCodeSize !== VINUSAFE.proxyRuntimeSize) problems.push(`runtime code ${live.runtimeCodeKeccak} (${live.runtimeCodeSize} bytes) is not the VinuSafe proxy`)
    if (live.masterCopy !== VINUSAFE.masterCopy) problems.push(`masterCopy ${live.masterCopy} != ${VINUSAFE.masterCopy}`)
    if (live.version !== VINUSAFE.version) problems.push(`VERSION ${live.version} != ${VINUSAFE.version}`)
    if (!sameSet(live.owners, spec.owners)) problems.push(`owners ${live.owners.join(',')} != approved ${spec.owners.join(',')}`)
    if (live.threshold !== spec.threshold) problems.push(`threshold ${live.threshold} != approved ${spec.threshold}`)
    if (live.threshold < MIN_THRESHOLD) problems.push(`threshold ${live.threshold} is below ${MIN_THRESHOLD}`)
    if (live.modules.length) problems.push(`modules enabled: ${live.modules.join(',')}`)
    if (live.guard !== ZERO) problems.push(`guard set: ${live.guard}`)
    if (live.fallbackHandler !== VINUSAFE.fallbackHandler) problems.push(`fallback handler ${live.fallbackHandler} != ${VINUSAFE.fallbackHandler}`)
    for (const o of live.owners) if ((await codeHash(o)).size !== 0) problems.push(`owner ${o} is a contract`)
    if (live.owners.map(o => o.toLowerCase()).includes(ADDR.deployer.toLowerCase())) problems.push('the deployer EOA is a Safe owner')
    return { live, problems }
}

// ---- simulating a Safe transaction end to end, the way the VinuSafe UI signs it ----
// Safe v1.4.1 storage: slot 4 threshold, slot 5 nonce, slot 8 approvedHashes[owner][hash].
const SAFE_IFACE = new ethers.utils.Interface([
    'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
    'function approveHash(bytes32 hashToApprove)',
    'function approvedHashes(address, bytes32) view returns (uint256)',
    'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address payable refundReceiver, bytes signatures) payable returns (bool success)',
])
const approvedSlot = (owner: string, hash: string) => ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['bytes32', 'bytes32'], [hash, ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [owner, 8]))]))

/** safeTxHash exactly as protocol-kit 1.3.0 builds it for a VinuSafe 1.4.1 CALL with gasPrice 0, read from the Safe itself. */
async function safeTxHash(safe: string, to: string, data: string, nonce: number): Promise<string> {
    const raw = await provider.send('eth_call', [{ to: safe, data: SAFE_IFACE.encodeFunctionData('getTransactionHash', [to, 0, data, 0, 0, 0, 0, ZERO, ZERO, nonce]) }, 'latest'])
    return SAFE_IFACE.decodeFunctionResult('getTransactionHash', raw)[0]
}

/** The same hash computed off chain from the EIP-712 SafeTx type (Safe 1.3.0+ domain: chainId and verifyingContract). */
export function safeTxHashLocal(safe: string, to: string, data: string, nonce: number): string {
    return ethers.utils._TypedDataEncoder.hash({ chainId: CHAIN_ID, verifyingContract: safe }, {
        SafeTx: [
            { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
            { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' }, { name: 'gasPrice', type: 'uint256' }, { name: 'gasToken', type: 'address' },
            { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' },
        ],
    }, { to, value: 0, data, operation: 0, safeTxGas: 0, baseGas: 0, gasPrice: 0, gasToken: ZERO, refundReceiver: ZERO, nonce })
}

/** The block `safe` was created in, from state-snapshot.json, or 0 if the snapshot does not list it. */
export const safeCreatedBlock = (snapshot: any, safe: string): number =>
    snapshot.safeInfrastructure.safesFromProxyFactory.find((x: any) => x.address === safe)?.createdBlock ?? 0

export const EXECUTION_SUCCESS = ethers.utils.id('ExecutionSuccess(bytes32,uint256)')
/** The safeTxHash (indexed, topic 1) an ExecutionSuccess log records, with its tx hash and block. */
export const executionOf = (l: RawLog) => ({ safeTxHash: l.topics[1].toLowerCase(), txHash: l.transactionHash, block: parseInt(l.blockNumber, 16) })

/** Every execution the Safe has recorded. */
export async function executedSafeTxHashes(safe: string, fromBlock: number, toBlock: number) {
    return (await getLogs({ address: safe, topics: [EXECUTION_SUCCESS] }, fromBlock, toBlock)).map(executionOf)
}

/**
 * Simulates the full signing path for a Safe transaction at `nonce`, starting from the approvals
 * already on chain: owners who have not approved send approveHash until threshold - 1 approvals
 * exist (the VinuSafe UI's "Sign On-Chain"), then an owner who has not approved sends
 * execTransaction with on-chain approvals (v = 1), as the UI's "Execute" requires: MULTISIG-P
 * ExecuteTransaction.js renders "You have already signed" to every owner who approved, before it
 * considers canExecute, so only an owner who has not approved can execute from the UI. When every
 * owner has already approved, no owner can execute from the UI: the chain path is still simulated
 * (from an approving owner), but `uiExecutable` is false and `ok` fails. `targetOwnerSlot0` sets the target
 * contract's Ownable slot 0 to the Safe, for actions that run after the migration.
 * Also: execution with every approval slot explicitly zeroed must revert with GS025 (so a live
 * approval, or an unrelated failure, can't make the negative control pass), and the smallest outer gas limit at which execTransaction still
 * returns true is found to the gas. That search runs at the Safe's live nonce with no nonce
 * override, because an overridden slot is priced as already written (EIP-2200): the nonce
 * increment would come out ~2,800 gas cheaper than in the real transaction. gasLimitToUse is the
 * minimum plus 20%, rounded up to 1,000. (Every file is measured against the state it will meet:
 * the Safe files touch distinct slots, and OFF files are generated only while their pool is on.)
 * `liveNonce` is the Safe nonce the caller verified (gas is measured at it); the caller re-checks it once at the end.
 */
export async function simulateSafeExec(safe: SafeSpec, to: string, data: string, nonce: number, targetOwnerSlot0: boolean, liveNonce: number) {
    const hash = await safeTxHash(safe.address, to, data, nonce)
    const hashLocal = safeTxHashLocal(safe.address, to, data, nonce)
    const byAddr = (a: string, b: string) => (BigInt(a) < BigInt(b) ? -1 : 1)
    const existingApprovals: string[] = []
    for (const o of safe.owners) if (BigInt((await must(safe.address, SAFE_IFACE, 'approvedHashes', [o, hash])).toString()) === 1n) existingApprovals.push(o)
    const notApproved = [...safe.owners].filter(o => !existingApprovals.includes(o)).sort(byAddr)
    const newApprovers = notApproved.slice(0, Math.max(0, safe.threshold - 1 - existingApprovals.length))
    const approvers = [...existingApprovals, ...newApprovers]
    const uiExecutor = notApproved[newApprovers.length] // undefined when every owner already approved
    const executor = uiExecutor ?? [...existingApprovals].sort(byAddr)[0]
    const signers = [...new Set([...approvers, executor])].sort(byAddr).slice(0, safe.threshold)
    const sigs = '0x' + signers.map(o => ethers.utils.hexZeroPad(o, 32).slice(2) + '0'.repeat(64) + '01').join('')
    const exec = SAFE_IFACE.encodeFunctionData('execTransaction', [to, 0, data, 0, 0, 0, 0, ZERO, ZERO, sigs])
    const approvalsFor = (h: string, base: any) => { const o = { ...base }; for (const a of approvers) o[approvedSlot(a, h)] = pad32('0x1'); return o }
    const safeState: any = { [pad32('0x5')]: pad32(ethers.utils.hexValue(nonce)) }
    const withApprovals = approvalsFor(hash, safeState)
    const noApprovals: any = { ...safeState }
    for (const o of safe.owners) noApprovals[approvedSlot(o, hash)] = pad32('0x0')
    const target = targetOwnerSlot0 ? ownerOverride(to, safe.address) : {}
    const approve = []
    for (const a of newApprovers) {
        const r = await simulate(a, safe.address, SAFE_IFACE.encodeFunctionData('approveHash', [hash]), { [safe.address]: { stateDiff: safeState } })
        approve.push({ owner: a, ok: r.ok, error: r.ok ? undefined : r.error })
    }
    // the approval override must really read back as approved
    const approvedReadsBack = []
    for (const a of approvers) {
        const r = await simulate(executor, safe.address, SAFE_IFACE.encodeFunctionData('approvedHashes', [a, hash]), { [safe.address]: { stateDiff: withApprovals } })
        approvedReadsBack.push(r.ok && BigInt(r.result!) === 1n)
    }
    const execOv = { ...target, [safe.address]: { stateDiff: withApprovals } }
    const returnsTrue = (r: Sim) => r.ok && SAFE_IFACE.decodeFunctionResult('execTransaction', r.result!)[0] === true
    const executed = await simulate(executor, safe.address, exec, execOv)
    const execReturnsTrue = returnsTrue(executed)
    const withoutApproval = await simulate(executor, safe.address, exec, { ...target, [safe.address]: { stateDiff: noApprovals } })
    // smallest outer gas limit, to the gas, at the live nonce (no nonce override; approvals for the
    // live-nonce hash are reads, so overriding them does not change the price)
    const gasOv = { ...target, [safe.address]: { stateDiff: approvalsFor(safeTxHashLocal(safe.address, to, data, liveNonce), {}) } }
    let minExecGas: number | null = null
    if (execReturnsTrue && returnsTrue(await simulate(executor, safe.address, exec, gasOv))) {
        let lo = 21_000, hi = 2_000_000
        while (hi - lo > 1) {
            const mid = Math.floor((lo + hi) / 2)
            if (returnsTrue(await simulate(executor, safe.address, exec, gasOv, mid))) hi = mid
            else lo = mid
        }
        minExecGas = hi
    }
    const gasLimitToUse = minExecGas === null ? null : Math.ceil((minExecGas * 1.2) / 1000) * 1000
    return {
        safeTxHash: hash, safeTxHashMatchesLocalEip712: hash.toLowerCase() === hashLocal.toLowerCase(),
        existingApprovals, approvalsStillNeeded: newApprovers.length, approvers: newApprovers, executor,
        approveHash: approve, approvedReadsBack: approvedReadsBack.every(Boolean),
        execTransaction: { ok: execReturnsTrue, error: executed.ok ? undefined : executed.error, minGasLimit: minExecGas, measuredAtNonce: liveNonce, gasLimitToUse },
        uiExecutable: uiExecutor !== undefined, uiProblem: uiExecutor ? null : 'every owner has already approved: the VinuSafe UI shows "You have already signed" to each of them and offers no Execute button',
        withoutApprovalRevertsGS025: revertedWith(withoutApproval, 'GS025'), withoutApprovalReason: withoutApproval.reason ?? withoutApproval.error,
        ok: hash.toLowerCase() === hashLocal.toLowerCase() && approve.every(a => a.ok) && approvedReadsBack.every(Boolean) && execReturnsTrue && minExecGas !== null && revertedWith(withoutApproval, 'GS025') && uiExecutor !== undefined,
    }
}
