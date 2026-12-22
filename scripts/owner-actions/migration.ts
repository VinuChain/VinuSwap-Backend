// Ownership migration (deployer EOA -> VinuSafe): live inventory, read-only
// simulations and the transaction files. Nothing is signed or sent.
//
//   npx ts-node --transpile-only scripts/owner-actions/migration.ts
//
// Writes docs/owner-actions/migration-inventory.json, docs/owner-actions/safe-tx-batch.json
// and one VinuSafe-UI transaction file per Safe transaction under
// docs/owner-actions/vinusafe/.
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, call, codeHash, getLogs, iface, mapLimit, provider, writeJson } from './lib'
import { PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, ZERO } from './pilot-constants'

const snapshot = require('../../docs/owner-actions/state-snapshot.json')

const TARGET_SAFE = process.env.TARGET_SAFE || ADDR.payee // 0xA529...B93a, VinuSafe 2-of-3
const VINUSAFE = {
    masterCopy: '0x4C8E030234284C3A857cFA413b0D793aB8844429',
    proxyFactory: '0xeAa0C090eE953b9F2fb803dd1A98D72cd8cf5Bed',
    fallbackHandler: '0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850',
}
const SAFE_SCHEMA_VERSION = 1 // MULTISIG-P/src/config.json schemaVersion

const sel = (sig: string) => ethers.utils.id(sig).slice(0, 10)
const SELECTORS = {
    transferOwnership: sel('transferOwnership(address)'),
    renounceOwnership: sel('renounceOwnership()'),
    transferFactoryOwnership: sel('transferFactoryOwnership(address,address)'),
    setOwner: sel('setOwner(address)'),
}

function dispatcherSelectors(code: string) {
    const b = Buffer.from(code.slice(2), 'hex')
    const out = new Set<string>()
    for (let i = 0; i < b.length; i++) {
        if (b[i] === 0x63 && i + 5 < b.length) out.add('0x' + b.slice(i + 1, i + 5).toString('hex'))
        if (b[i] >= 0x60 && b[i] <= 0x7f) i += b[i] - 0x5f
    }
    return out
}

async function sim(from: string, to: string, data: string, ov: any = {}) {
    try {
        await provider.send('eth_call', [{ from, to, data }, 'latest', ov])
        return { ok: true }
    } catch (e: any) {
        return { ok: false, error: String(e?.body || e?.message || e).slice(0, 240) }
    }
}
async function estimate(from: string, to: string, data: string) {
    try {
        return parseInt(await provider.send('eth_estimateGas', [{ from, to, data }]), 16)
    } catch (e: any) {
        return null
    }
}

// Contracts whose owner() is the deployer EOA, by role. `status` drives the plan.
const ROLE: Record<string, { name: string; status: 'live' | 'pilot' | 'abandoned' | 'other-product' | 'unidentified' }> = {
    [ADDR.tieredUnreferenced]: { name: 'TieredDiscount #2 (unreferenced; pilot instance)', status: 'pilot' },
    [ADDR.ofm]: { name: 'OverridableFeeManager (routes all current-factory pools)', status: 'live' },
    [ADDR.tieredLegacy]: { name: 'TieredDiscount #1 (immutable feeManager of the 6 legacy pools)', status: 'live' },
    [ADDR.controller]: { name: 'Controller (owns current factory 0xd74d...3EEe)', status: 'live' },
    [ADDR.legacyController]: { name: 'Legacy Controller (owns legacy factories 0x822F...5939 and 0x9070...54C5)', status: 'live' },
    '0x80eC2B3D1540e821eA39Bfad64E5F085280D73D3': { name: 'Controller, abandoned generation (nonce 0)', status: 'abandoned' },
    '0x437623BB855375031eeC8e604613f0C7ee5A3682': { name: 'Controller, abandoned generation (nonce 4)', status: 'abandoned' },
    '0x0FF7fe919b73001c58Df1366b26678B9FA406E61': { name: 'TieredDiscount, abandoned generation (nonce 11)', status: 'abandoned' },
    '0x2534D552942fda31B45845c7Eab7C587999D17b9': { name: 'Controller, abandoned generation (nonce 32)', status: 'abandoned' },
    '0x5Ad5Ee945f9369Dee868E713C209884f662c8773': { name: 'TieredDiscount, abandoned generation (nonce 39)', status: 'abandoned' },
    '0x71c3698d3F454f24EA85eb6657988C09Abd91A85': { name: 'Controller, abandoned generation (nonce 65)', status: 'abandoned' },
    '0x43ee0DA720f86E3C65556b97672Fb7269631e8B9': { name: 'TieredDiscount, abandoned generation (nonce 72)', status: 'abandoned' },
    '0x92f0b30d68f6D59d72e0Ab9542d252D5B08911E9': { name: 'Controller, abandoned Dec-2024 rehearsal (nonce 231)', status: 'abandoned' },
    '0x04F806E320705aAD4F9B3aFb126571C768Ff3edb': { name: 'TieredDiscount, abandoned Dec-2024 rehearsal (nonce 238)', status: 'abandoned' },
    '0xb35A86BdC32683C07Dd65449D2BdD45736FB5345': { name: 'Controller, abandoned Dec-2024 rehearsal (nonce 240)', status: 'abandoned' },
    '0xfd1854E205a5C39720320a2C92f75aa0b92A319A': { name: 'TieredDiscount, abandoned Dec-2024 rehearsal (nonce 247)', status: 'abandoned' },
    '0x122B5f5347aC4456A9E7BdC6610B4d2214f81199': { name: 'OverridableFeeManager, abandoned Dec-2024 rehearsal (nonce 249)', status: 'abandoned' },
    '0xcA396A95E0EB8B6804e25F9db131780a60564047': { name: 'VinuNFT Marketplace (VinuNFT-Backend deployments/vinuchain-207.json)', status: 'other-product' },
    '0xd6b0fAc41dA0298e1804ea4AF56AE986a37b4cb9': { name: 'Unidentified (nonce 142; deposit/withdraw ABI; 0 VC)', status: 'unidentified' },
}
// Execution order inside each phase.
const ORDER = [
    ADDR.tieredUnreferenced, ADDR.ofm, ADDR.tieredLegacy, ADDR.controller, ADDR.legacyController,
]

function safeTxFile(name: string, to: string, fn: string, args: { name: string; type: string; value: string }[], data: string, nonce: number | null) {
    const t: any = { to, value: '0', inputInfo: args, functionName: fn, data, name, type: 'contract', safeAddress: TARGET_SAFE, version: SAFE_SCHEMA_VERSION }
    if (nonce !== null) t.nonce = nonce
    return t
}

async function main() {
    await assertChain()
    const head = parseInt(await provider.send('eth_blockNumber', []), 16)
    const gasPrice = BigInt(await provider.send('eth_gasPrice', []))
    const vc = (gas: number) => Number((BigInt(gas) * gasPrice) / 10n ** 12n) / 1e6

    // ---- target Safe, live ----
    const safeCode = await codeHash(TARGET_SAFE)
    const safe = {
        address: TARGET_SAFE,
        runtimeCodeKeccak: safeCode.keccak,
        masterCopy: await call(TARGET_SAFE, ABI.safe, 'masterCopy'),
        version: await call(TARGET_SAFE, ABI.safe, 'VERSION'),
        owners: await call(TARGET_SAFE, ABI.safe, 'getOwners'),
        threshold: Number(await call(TARGET_SAFE, ABI.safe, 'getThreshold')),
        nonce: Number(await call(TARGET_SAFE, ABI.safe, 'nonce')),
        modules: (await call(TARGET_SAFE, ABI.safe, 'getModulesPaginated', ['0x0000000000000000000000000000000000000001', 10]))?.[0],
        guard: ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_getStorageAt', [TARGET_SAFE, ethers.utils.id('guard_manager.guard.address'), 'latest']), 12)),
        fallbackHandler: ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_getStorageAt', [TARGET_SAFE, ethers.utils.id('fallback_manager.handler.address'), 'latest']), 12)),
        isControllerPayee: { current: true, legacy: true },
        ownersAreEOAs: [] as boolean[],
        deployerIsOwner: false,
    }
    safe.ownersAreEOAs = await Promise.all(safe.owners.map(async (o: string) => (await codeHash(o)).size === 0))
    safe.deployerIsOwner = safe.owners.map((o: string) => o.toLowerCase()).includes(ADDR.deployer.toLowerCase())
    if (safe.masterCopy !== VINUSAFE.masterCopy || safe.version !== '1.4.1') throw new Error('target is not a VinuSafe 1.4.1 proxy')

    // ---- inventory: every Ownable whose owner() is the EOA ----
    const created = snapshot.ownership.contractsCreatedByDeployer
    const eoaOwned = []
    for (const c of created) {
        const owner = await call(c.address, ABI.ownable, 'owner')
        if (owner !== ADDR.deployer) continue
        const code = (await codeHash(c.address)).code
        const sels = dispatcherSelectors(code)
        const slot0 = await provider.send('eth_getStorageAt', [c.address, '0x0', 'latest'])
        const xfer = ABI.controller.encodeFunctionData('transferOwnership', [TARGET_SAFE])
        const asSafe = { [c.address]: { stateDiff: { ['0x' + '0'.repeat(64)]: ethers.utils.hexZeroPad(TARGET_SAFE, 32) } } }
        const role = ROLE[c.address] || { name: 'UNCLASSIFIED', status: 'unidentified' }
        eoaOwned.push({
            address: c.address, deployerNonce: c.nonce, runtimeCodeSize: c.runtimeCodeSize, ...role,
            owner, ownerInSlot0: ethers.utils.getAddress(ethers.utils.hexDataSlice(slot0, 12)) === ADDR.deployer,
            has: Object.fromEntries(Object.entries(SELECTORS).map(([k, s]) => [k, sels.has(s)])),
            transferOwnership: {
                data: xfer,
                simulateFromEoa: await sim(ADDR.deployer, c.address, xfer),
                gasEstimate: await estimate(ADDR.deployer, c.address, xfer),
                // with owner() overridden to the Safe, the Safe can itself pass onlyOwner
                simulateSafePassesOnlyOwnerAfter: await sim(TARGET_SAFE, c.address, xfer, asSafe),
                simulateEoaRejectedAfter: await sim(ADDR.deployer, c.address, xfer, asSafe),
            },
        })
    }

    // ---- factories controlled through each EOA-owned Controller ----
    const factories = snapshot.ownership.currentOwnerOfThoseContracts.filter((x: any) => eoaOwned.some(o => o.address === x.owner) && x.contract !== x.owner)
    const poolCreatedTopic = ethers.utils.id('PoolCreated(address,address,uint24,int24,address,address)')
    const factoryPools = await mapLimit(factories, 3, async (f: any) => {
        const created = snapshot.ownership.ownershipEventsNamingDeployer.find((e: any) => e.contract === f.contract && e.event === 'OwnerChanged' && e.from === ZERO)
        const logs = await getLogs({ address: f.contract, topics: [poolCreatedTopic] }, created.block, head)
        const pools = await mapLimit(logs, 4, async (l: any) => {
            const pool = ethers.utils.getAddress(ethers.utils.defaultAbiCoder.decode(['int24', 'address', 'address'], l.data)[2])
            const t0 = await call(pool, ABI.pool, 'token0')
            const t1 = await call(pool, ABI.pool, 'token1')
            return {
                pool, feeManager: await call(pool, ABI.pool, 'feeManager'), liquidity: (await call(pool, ABI.pool, 'liquidity'))?.toString(),
                balance0: (await call(t0, ABI.erc20, 'balanceOf', [pool]))?.toString(), balance1: (await call(t1, ABI.erc20, 'balanceOf', [pool]))?.toString(),
            }
        })
        return { factory: f.contract, owner: f.owner, poolCount: pools.length, poolsWithLiquidity: pools.filter(p => p.liquidity !== '0').length, pools }
    })

    // ---- fresh-Safe alternative: gas for createProxyWithNonce, 5 placeholder owners, threshold 3 ----
    const safeIface = iface(['function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)'])
    const factoryIface = iface(['function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)'])
    const placeholderOwners = [1, 2, 3, 4, 5].map(i => ethers.utils.getAddress('0x' + (0x1000 + i).toString(16).padStart(40, '0')))
    const initializer = safeIface.encodeFunctionData('setup', [placeholderOwners, 3, ZERO, '0x', VINUSAFE.fallbackHandler, ZERO, 0, ZERO])
    const createData = factoryIface.encodeFunctionData('createProxyWithNonce', [VINUSAFE.masterCopy, initializer, head])
    const createGas = await estimate(ADDR.deployer, VINUSAFE.proxyFactory, createData)

    // ---- Safe-side transactions (VinuSafe UI files) ----
    const td = ABI.tiered
    const ofm = ABI.ofm
    let n = safe.nonce
    const tiersArg = (t: any[]) => [
        { name: '_token', type: 'address', value: ADDR.VINU },
        { name: '_thresholds', type: 'uint256[]', value: JSON.stringify(t.map(x => x.threshold)) },
        { name: '_discounts', type: 'uint16[]', value: JSON.stringify(t.map(x => x.discountBps)) },
    ]
    const files: Record<string, any> = {}
    files['01-canary-td2-updateInfo-tiersB'] = safeTxFile('01_canary_TD2_updateInfo_tiersB', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_B),
        td.encodeFunctionData('updateInfo', [ADDR.VINU, TIERS_B.map((t: any) => t.threshold), TIERS_B.map((t: any) => t.discountBps)]), n++)
    files['01alt-canary-td2-updateInfo-tiersA-noop'] = safeTxFile('01alt_canary_TD2_updateInfo_tiersA_noop', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_A),
        td.encodeFunctionData('updateInfo', [ADDR.VINU, TIERS_A.map((t: any) => t.threshold), TIERS_A.map((t: any) => t.discountBps)]), files['01-canary-td2-updateInfo-tiersB'].nonce)
    PILOT_POOLS.forEach((p, i) => {
        files[`0${2 + i}-pilot-on-${p.slice(2, 8).toLowerCase()}`] = safeTxFile(`0${2 + i}_pilot_ON_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)',
            [{ name: 'pool', type: 'address', value: p }, { name: 'newFeeManager', type: 'address', value: PILOT_DISCOUNT }], ofm.encodeFunctionData('setFeeManagerOverride', [p, PILOT_DISCOUNT]), n++)
    })
    PILOT_POOLS.forEach((p, i) => {
        files[`9${i}-pilot-off-${p.slice(2, 8).toLowerCase()}`] = safeTxFile(`9${i}_pilot_OFF_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)',
            [{ name: 'pool', type: 'address', value: p }, { name: 'newFeeManager', type: 'address', value: ZERO }], ofm.encodeFunctionData('setFeeManagerOverride', [p, ZERO]), null)
    })
    for (const [k, v] of Object.entries(files)) writeJson(`docs/owner-actions/vinusafe/${k}.json`, v)

    // Safe-side simulations, owner() overridden to the Safe
    const safeSims: any = {}
    for (const [k, v] of Object.entries(files)) {
        const ov = { [v.to]: { stateDiff: { ['0x' + '0'.repeat(64)]: ethers.utils.hexZeroPad(TARGET_SAFE, 32) } } }
        safeSims[k] = await sim(TARGET_SAFE, v.to, v.data, ov)
    }

    // ---- ordered EOA steps ----
    const live = eoaOwned.filter(o => o.status === 'live' || o.status === 'pilot').sort((a, b) => ORDER.indexOf(a.address) - ORDER.indexOf(b.address))
    const abandoned = eoaOwned.filter(o => o.status === 'abandoned')
    const eoaSteps = [...live, ...abandoned].map((o, i) => ({
        step: i + 1, from: ADDR.deployer, to: o.address, value: '0', data: o.transferOwnership.data,
        fn: `transferOwnership(${TARGET_SAFE})`, contract: o.name, gasEstimate: o.transferOwnership.gasEstimate,
        verifyAfter: { call: `owner()`, to: o.address, expect: TARGET_SAFE },
    }))

    const totalEoaGas = eoaSteps.reduce((a, s) => a + (s.gasEstimate || 0), 0)
    writeJson('docs/owner-actions/migration-inventory.json', {
        generatedBy: 'scripts/owner-actions/migration.ts', chainId: 207, block: head,
        gasPriceWei: gasPrice.toString(),
        targetSafe: safe,
        eoaOwned,
        factoriesControlledViaEoaControllers: factoryPools.map(f => ({ ...f, pools: f.pools.filter(p => p.liquidity !== '0' || p.balance0 !== '0' || p.balance1 !== '0') })),
        freshSafeAlternative: { proxyFactory: VINUSAFE.proxyFactory, singleton: VINUSAFE.masterCopy, fallbackHandler: VINUSAFE.fallbackHandler, owners: '5 placeholders', threshold: 3, gasEstimate: createGas, costVC: createGas ? vc(createGas) : null, calldataShape: 'createProxyWithNonce(singleton, setup(owners, 3, 0x0, 0x, fallbackHandler, 0x0, 0, 0x0), saltNonce)' },
        costs: { eoaTransferSteps: eoaSteps.length, totalEoaGas, totalEoaCostVC: vc(totalEoaGas), deployerBalanceVC: Number(ethers.utils.formatEther(await provider.send('eth_getBalance', [ADDR.deployer, 'latest']))) },
        safeSideSimulations: safeSims,
    })
    writeJson('docs/owner-actions/safe-tx-batch.json', {
        format: 'VinuSafe UI (MULTISIG-P) transaction files, schemaVersion 1. Each entry of safeTransactions is byte-for-byte the object in docs/owner-actions/vinusafe/<file>.json; load one file at a time via "Load a transaction file".',
        chainId: 207,
        generatedAtBlock: head,
        targetSafe: { address: TARGET_SAFE, threshold: safe.threshold, owners: safe.owners, nonceAtGeneration: safe.nonce },
        eoaTransactions: { note: 'Sent by the deployer EOA, not by the Safe. Unsigned; to/data only. Execute in order; verify owner() == targetSafe after each.', steps: eoaSteps },
        safeTransactions: Object.entries(files).map(([file, tx]) => ({ file: `vinusafe/${file}.json`, simulated: safeSims[file], tx })),
        neverSend: [
            'renounceOwnership() on any contract',
            'Controller.transferFactoryOwnership(...) — the factories stay owned by their Controllers; the Safe controls them by owning the Controllers',
            'factory.setOwner(...) directly (only the Controller can call it anyway)',
        ],
    })
}

main().catch(e => { console.error(e); process.exit(1) })
