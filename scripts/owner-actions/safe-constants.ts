// Pinned, owner-approved identity of the Safe that takes ownership, and a live
// check against it. Generators and checkers compare the chain to these values;
// they never adopt what they read as the new expectation.
import { ethers } from 'ethers'
import { ABI, ADDR, codeHash, must, provider } from './lib'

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

export type SafeSpec = { address: string; owners: string[]; threshold: number }

// Recommended target: already the sole payee of both Controllers.
export const APPROVED_SAFE: SafeSpec = {
    address: ADDR.payee,
    owners: ['0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279', '0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE', '0x864bDC3E088dcC201262F0102af61FbdAbB1A511'],
    threshold: 2,
}

// Never a valid target, whatever the environment says.
export const REJECTED_SAFES: Record<string, string> = {
    '0x4bF24314202c196f663e39862455558909FCaC76': 'lookalike: same three owners as 0xA529…B93a but threshold 1 (any single key controls it)',
}
export const MIN_THRESHOLD = 2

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

const SENTINEL = '0x0000000000000000000000000000000000000001'
const slotAddr = async (a: string, slot: string) => ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_getStorageAt', [a, slot, 'latest']), 12))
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
        guard: await slotAddr(spec.address, ethers.utils.id('guard_manager.guard.address')),
        fallbackHandler: await slotAddr(spec.address, ethers.utils.id('fallback_manager.handler.address')),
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
    if (live.guard !== ethers.constants.AddressZero) problems.push(`guard set: ${live.guard}`)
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
const ZERO_ADDR = ethers.constants.AddressZero

/** safeTxHash exactly as protocol-kit 1.3.0 builds it for a VinuSafe 1.4.1 CALL with gasPrice 0. */
export async function safeTxHash(safe: string, to: string, data: string, nonce: number): Promise<string> {
    const raw = await provider.send('eth_call', [{ to: safe, data: SAFE_IFACE.encodeFunctionData('getTransactionHash', [to, 0, data, 0, 0, 0, 0, ZERO_ADDR, ZERO_ADDR, nonce]) }, 'latest'])
    return SAFE_IFACE.decodeFunctionResult('getTransactionHash', raw)[0]
}

/**
 * Simulates the full signing path for a Safe transaction that is due now (its nonce is the
 * Safe's current nonce): owner 1 approveHash, then owner 2 execTransaction with on-chain
 * approvals (v = 1). `targetOwnerSlot0` sets the target contract's Ownable slot 0 to the Safe,
 * for actions that run after the migration. Also checks that execution without the approval
 * reverts. Only the first threshold owners (sorted by address) are used.
 */
export async function simulateSafeExec(safe: SafeSpec, to: string, data: string, nonce: number, targetOwnerSlot0: boolean) {
    const hash = await safeTxHash(safe.address, to, data, nonce)
    const signers = [...safe.owners].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, safe.threshold)
    const executor = signers[signers.length - 1]
    const approvers = signers.slice(0, -1)
    const sigs = '0x' + signers.map(o => ethers.utils.hexZeroPad(o, 32).slice(2) + '0'.repeat(64) + '01').join('')
    const exec = SAFE_IFACE.encodeFunctionData('execTransaction', [to, 0, data, 0, 0, 0, 0, ZERO_ADDR, ZERO_ADDR, sigs])
    const pad = (v: string) => ethers.utils.hexZeroPad(v, 32)
    const safeState: any = { [pad('0x5')]: pad(ethers.utils.hexValue(nonce)) }
    const withApprovals: any = { ...safeState }
    for (const a of approvers) withApprovals[approvedSlot(a, hash)] = pad('0x1')
    const target = targetOwnerSlot0 ? { [to]: { stateDiff: { [pad('0x0')]: pad(safe.address) } } } : {}
    const run = async (from: string, calldata: string, ov: any) => {
        try {
            return { ok: true, result: await provider.send('eth_call', [{ from, to: safe.address, data: calldata }, 'latest', ov]) }
        } catch (e: any) {
            return { ok: false, error: String(e?.body || e?.message || e).slice(0, 240) }
        }
    }
    const approve = []
    for (const a of approvers) approve.push({ owner: a, ...(await run(a, SAFE_IFACE.encodeFunctionData('approveHash', [hash]), { [safe.address]: { stateDiff: safeState } })) })
    // the approval override must really read back as approved
    const approvedReadsBack = await Promise.all(approvers.map(async a => BigInt((await run(executor, SAFE_IFACE.encodeFunctionData('approvedHashes', [a, hash]), { [safe.address]: { stateDiff: withApprovals } })).result || '0x0') === 1n))
    const executed = await run(executor, exec, { ...target, [safe.address]: { stateDiff: withApprovals } })
    const execReturnsTrue = executed.ok && SAFE_IFACE.decodeFunctionResult('execTransaction', executed.result)[0] === true
    const withoutApproval = await run(executor, exec, { ...target, [safe.address]: { stateDiff: safeState } })
    return {
        safeTxHash: hash, approvers, executor,
        approveHash: approve, approvedReadsBack: approvedReadsBack.every(Boolean),
        execTransaction: { ok: execReturnsTrue, error: executed.ok ? undefined : executed.error },
        withoutApprovalReverts: !withoutApproval.ok,
        ok: approve.every(a => a.ok) && approvedReadsBack.every(Boolean) && execReturnsTrue && !withoutApproval.ok,
    }
}
