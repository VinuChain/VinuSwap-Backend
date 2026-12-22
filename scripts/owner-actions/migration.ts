// Ownership migration (deployer EOA -> VinuSafe): live inventory, read-only
// simulations and the transaction files. Nothing is signed or sent.
//
//   npx ts-node --transpile-only scripts/owner-actions/migration.ts
//
// Env (all optional):
//   TARGET_SAFE, EXPECT_OWNERS, EXPECT_THRESHOLD  another Safe than the approved one (see safe-constants.ts)
//   PILOT_POOLS=<addr>[,<addr>]                   a subset of the approved pilot pools
//   CANARY=done                                   the canary already ran (needed only after the A no-op canary)
//
// Writes docs/owner-actions/migration-inventory.json, docs/owner-actions/safe-tx-batch.json
// and one VinuSafe-UI transaction file per pending Safe transaction under
// docs/owner-actions/vinusafe/. Every simulation must pass before anything is written.
import { ethers } from 'ethers'
import * as fs from 'fs'
import * as path from 'path'
import { ABI, ADDR, assertChain, call, codeHash, getLogs, iface, mapLimit, must, pad32, provider, writeJson } from './lib'
import { PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, Tier, whichTable, ZERO } from './pilot-constants'
import { simulateSafeExec, targetSafe, verifySafe, VINUSAFE } from './safe-constants'

const snapshot = require('../../docs/owner-actions/state-snapshot.json')

const SAFE = targetSafe()
const SAFE_SCHEMA_VERSION = 1 // MULTISIG-P/src/config.json schemaVersion
const STRANGER = '0x000000000000000000000000000000000000dEaD'
const VINUSAFE_DIR = path.join(__dirname, '../../docs/owner-actions/vinusafe')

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
const estimate = async (from: string, to: string, data: string) => parseInt(await provider.send('eth_estimateGas', [{ from, to, data }]), 16)
const ownerIs = (who: string, to: string) => ({ [to]: { stateDiff: { [pad32('0x0')]: pad32(who) } } })

// Every contract the deployer EOA owned at survey time, by role. `status` drives the plan.
// A contract the EOA owns that is not listed here aborts the run: classify it first.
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
    // bytecode carries VinuEarn/contracts/VinuEarnFactory.sol's deployTokenPool (0x5f957307) and deployLpPool (0x7f4e2088)
    '0xd6b0fAc41dA0298e1804ea4AF56AE986a37b4cb9': { name: 'VinuEarnFactory (VinuEarn staking; nonce 142)', status: 'other-product' },
}
// Execution order of the live contracts (canary first); abandoned ones follow in ROLE order.
const ORDER = [ADDR.tieredUnreferenced, ADDR.ofm, ADDR.tieredLegacy, ADDR.controller, ADDR.legacyController]
// keccak256 of the file's canonical (compact) JSON, so line-ending conversion on checkout doesn't matter
const fileKeccak = (tx: any) => ethers.utils.keccak256(ethers.utils.toUtf8Bytes(JSON.stringify(tx)))
const MIGRATED = (s: string) => s === 'live' || s === 'pilot' || s === 'abandoned'

function safeTxFile(name: string, to: string, fn: string, args: { name: string; type: string; value: string }[], data: string, nonce: number) {
    return { to, value: '0', inputInfo: args, functionName: fn, data, name, type: 'contract', safeAddress: SAFE.address, version: SAFE_SCHEMA_VERSION, nonce }
}

async function tieredTable(td: string) {
    const thresholds: string[] = []
    const discounts: number[] = []
    for (let i = 0; i < 64; i++) {
        const t = await call(td, ABI.tiered, 'thresholds', [i]) // reverts past the end of the array
        if (t === null) break
        thresholds.push(t.toString())
        discounts.push(Number(await must(td, ABI.tiered, 'discounts', [i])))
    }
    return { thresholds, discounts }
}

async function main() {
    await assertChain()
    const head = parseInt(await provider.send('eth_blockNumber', []), 16)
    const gasPrice = BigInt(await provider.send('eth_gasPrice', []))
    const vc = (gas: number) => Number((BigInt(gas) * gasPrice) / 10n ** 12n) / 1e6

    // ---- target Safe: must match the pinned, owner-approved identity ----
    const { live: safeLive, problems } = await verifySafe(SAFE)
    if (problems.length) throw new Error(`target Safe ${SAFE.address} fails verification:\n  ${problems.join('\n  ')}`)
    const payeeOf = async (ctrl: string) => ({ controller: ctrl, shares: (await must(ctrl, ABI.controller, 'shares', [SAFE.address])).toString(), totalShares: (await must(ctrl, ABI.controller, 'totalShares')).toString() })
    const payee = { current: await payeeOf(ADDR.controller), legacy: await payeeOf(ADDR.legacyController) }
    const safe = { ...SAFE, ...safeLive, isControllerPayee: { current: payee.current.shares !== '0', legacy: payee.legacy.shares !== '0' }, controllerShares: payee }

    // ---- inventory: every contract in ROLE, plus anything else the EOA owns ----
    const candidates = [...new Set([
        ...Object.keys(ROLE),
        ...snapshot.ownership.contractsCreatedByDeployer.map((c: any) => c.address),
        ...snapshot.ownership.currentOwnerOfThoseContracts.map((c: any) => c.contract),
    ].map((a: string) => ethers.utils.getAddress(a)))]
    const xfer = ABI.controller.encodeFunctionData('transferOwnership', [SAFE.address])
    const inventory = []
    for (const address of candidates) {
        const owner = await call(address, ABI.ownable, 'owner')
        const role = ROLE[address]
        if (!role) {
            if (owner === ADDR.deployer) throw new Error(`${address} is owned by the EOA but not classified in ROLE`)
            continue
        }
        if (owner === null) throw new Error(`${address} (${role.name}): owner() read failed`)
        const state = owner === ADDR.deployer ? 'EOA' : owner === SAFE.address ? 'SAFE' : 'OTHER'
        if (state === 'OTHER') throw new Error(`${address} (${role.name}) is owned by ${owner}, neither the EOA nor the target Safe`)
        const code = (await codeHash(address)).code
        const sels = dispatcherSelectors(code)
        const slot0 = ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_getStorageAt', [address, '0x0', 'latest']), 12))
        const ownerInSlot0 = slot0 === owner
        // the Safe-side simulations override slot 0, so every contract this batch migrates must keep its owner there
        if (MIGRATED(role.status) && !ownerInSlot0) throw new Error(`${address}: owner() is not stored in slot 0, so the Safe-side overrides would be wrong`)
        const entry: any = {
            address, ...role, runtimeCodeSize: (code.length - 2) / 2, owner, state, ownerInSlot0,
            has: Object.fromEntries(Object.entries(SELECTORS).map(([k, s]) => [k, sels.has(s)])),
        }
        if (!MIGRATED(role.status) && state === 'EOA') {
            // other products: not in this batch, but record that the same transfer works from the EOA
            entry.transferOwnership = { data: xfer, simulateFromEoa: await sim(ADDR.deployer, address, xfer), gasEstimate: await estimate(ADDR.deployer, address, xfer), simulateFromUnrelatedAddress: await sim(STRANGER, address, xfer) }
            if (!entry.transferOwnership.simulateFromEoa.ok || entry.transferOwnership.simulateFromUnrelatedAddress.ok) throw new Error(`${address}: transferOwnership simulation failed: ${JSON.stringify(entry.transferOwnership)}`)
        }
        if (MIGRATED(role.status) && state === 'EOA') {
            entry.transferOwnership = {
                data: xfer,
                simulateFromEoa: await sim(ADDR.deployer, address, xfer),
                gasEstimate: await estimate(ADDR.deployer, address, xfer),
                // with the owner slot set to the Safe: the Safe passes onlyOwner, the EOA no longer does
                simulateSafePassesOnlyOwnerAfter: await sim(SAFE.address, address, xfer, ownerIs(SAFE.address, address)),
                simulateEoaRejectedAfter: await sim(ADDR.deployer, address, xfer, ownerIs(SAFE.address, address)),
                ownerReadsSafeAfter: ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_call', [{ to: address, data: ABI.ownable.encodeFunctionData('owner') }, 'latest', ownerIs(SAFE.address, address)]), 12)) === SAFE.address,
            }
            const t = entry.transferOwnership
            if (!t.simulateFromEoa.ok || !t.simulateSafePassesOnlyOwnerAfter.ok || t.simulateEoaRejectedAfter.ok || !t.ownerReadsSafeAfter) throw new Error(`${address}: transferOwnership simulations failed: ${JSON.stringify(t)}`)
        }
        inventory.push(entry)
    }
    for (const a of Object.keys(ROLE)) if (!inventory.some(e => e.address === a)) throw new Error(`${a} (${ROLE[a].name}) missing from the inventory`)

    // ---- factories controlled through each Controller ----
    const factories = snapshot.ownership.currentOwnerOfThoseContracts.filter((x: any) => inventory.some(o => o.address === x.owner) && x.contract !== x.owner)
    const poolCreatedTopic = ethers.utils.id('PoolCreated(address,address,uint24,int24,address,address)')
    const factoryPools = await mapLimit(factories, 3, async (f: any) => {
        const ownerNow = await must(f.contract, ABI.factory, 'owner')
        if (ownerNow !== f.owner) throw new Error(`factory ${f.contract} is now owned by ${ownerNow}, not its Controller ${f.owner}`)
        const created = snapshot.ownership.ownershipEventsNamingDeployer.find((e: any) => e.contract === f.contract && e.event === 'OwnerChanged' && e.from === ZERO)
        const logs = await getLogs({ address: f.contract, topics: [poolCreatedTopic] }, created.block, head)
        const pools = await mapLimit(logs, 4, async (l: any) => {
            const pool = ethers.utils.getAddress(ethers.utils.defaultAbiCoder.decode(['int24', 'address', 'address'], l.data)[2])
            const t0 = await must(pool, ABI.pool, 'token0')
            const t1 = await must(pool, ABI.pool, 'token1')
            return {
                pool, feeManager: await must(pool, ABI.pool, 'feeManager'), liquidity: (await must(pool, ABI.pool, 'liquidity')).toString(),
                balance0: (await must(t0, ABI.erc20, 'balanceOf', [pool])).toString(), balance1: (await must(t1, ABI.erc20, 'balanceOf', [pool])).toString(),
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

    // ---- Safe-side transactions: only what is still pending, nonces from the live Safe nonce ----
    const td = ABI.tiered
    const ofm = ABI.ofm
    const tdNow = await tieredTable(PILOT_DISCOUNT)
    const tableNow = whichTable(tdNow.thresholds, tdNow.discounts)
    if (!tableNow) throw new Error('TieredDiscount #2 holds neither pinned table A nor B: investigate before generating')
    const overrideNow: Record<string, string> = {}
    for (const p of PILOT_POOLS) overrideNow[p] = await must(ADDR.ofm, ofm, 'feeManagerOverride', [p])
    const tiersArg = (t: Tier[]) => [
        { name: '_token', type: 'address', value: ADDR.VINU },
        { name: '_thresholds', type: 'uint256[]', value: JSON.stringify(t.map(x => x.threshold)) },
        { name: '_discounts', type: 'uint16[]', value: JSON.stringify(t.map(x => x.discountBps)) },
    ]
    const encUpdate = (t: Tier[]) => td.encodeFunctionData('updateInfo', [ADDR.VINU, t.map(x => x.threshold), t.map(x => x.discountBps)])
    let n = safeLive.nonce
    const files: Record<string, any> = {}
    const done: string[] = []
    // start phase: canary (B, or the A no-op alternative on the same nonce), then ON per pool
    if (tableNow === 'B' || process.env.CANARY === 'done') done.push(`canary (TieredDiscount #2 table is ${tableNow}${process.env.CANARY === 'done' ? ', CANARY=done' : ''})`)
    else {
        files['01-canary-td2-updateInfo-tiersB'] = safeTxFile('01_canary_TD2_updateInfo_tiersB', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_B), encUpdate(TIERS_B), n)
        files['01alt-canary-td2-updateInfo-tiersA-noop'] = safeTxFile('01alt_canary_TD2_updateInfo_tiersA_noop', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_A), encUpdate(TIERS_A), n)
        n++
    }
    PILOT_POOLS.forEach((p, i) => {
        if (overrideNow[p] === PILOT_DISCOUNT) return void done.push(`pilot ON for ${p}`)
        files[`0${2 + i}-pilot-on-${p.slice(2, 8).toLowerCase()}`] = safeTxFile(`0${2 + i}_pilot_ON_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)',
            [{ name: 'pool', type: 'address', value: p }, { name: 'newFeeManager', type: 'address', value: PILOT_DISCOUNT }], ofm.encodeFunctionData('setFeeManagerOverride', [p, PILOT_DISCOUNT]), n++)
    })
    // stop phase: OFF per pool, nonces after every pending start action
    PILOT_POOLS.forEach((p, i) => {
        files[`9${i}-pilot-off-${p.slice(2, 8).toLowerCase()}`] = safeTxFile(`9${i}_pilot_OFF_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)',
            [{ name: 'pool', type: 'address', value: p }, { name: 'newFeeManager', type: 'address', value: ZERO }], ofm.encodeFunctionData('setFeeManagerOverride', [p, ZERO]), n++)
    })

    // Safe-side simulations and the safeTxHash each signer must see. protocol-kit 1.3.0 fills
    // operation 0, safeTxGas 0 (VinuSafe 1.4.1, gasPrice 0), baseGas 0, gasPrice 0, gasToken 0x0,
    // refundReceiver 0x0. Each file is simulated twice: the inner call from the Safe, and the full
    // approveHash + execTransaction path from the Safe's owners (target owner slot set to the Safe).
    const safeTransactions = []
    for (const [file, tx] of Object.entries(files)) {
        const fromSafe = await sim(SAFE.address, tx.to, tx.data, ownerIs(SAFE.address, tx.to))
        const fromStranger = await sim(STRANGER, tx.to, tx.data)
        const exec = await simulateSafeExec(SAFE, tx.to, tx.data, tx.nonce, true)
        if (!fromSafe.ok || fromStranger.ok || !exec.ok) throw new Error(`${file}: Safe-side simulation failed (fromSafe ${JSON.stringify(fromSafe)}, stranger ok=${fromStranger.ok}, exec ${JSON.stringify(exec)})`)
        safeTransactions.push({ file: `vinusafe/${file}.json`, fileKeccak: fileKeccak(tx), nonce: tx.nonce, safeTxHash: exec.safeTxHash, to: tx.to, functionName: tx.functionName, data: tx.data, simulated: { innerCallFromSafe: fromSafe, innerCallFromUnrelatedAddressReverts: !fromStranger.ok, approveAndExecute: exec } })
    }

    // Real cost of a Safe transaction on this Safe: gasUsed of its past approveHash / execTransaction txs.
    const safeEvents = { approveHash: ethers.utils.id('ApproveHash(bytes32,address)'), executionSuccess: ethers.utils.id('ExecutionSuccess(bytes32,uint256)') }
    const safeCreated = snapshot.safeInfrastructure.safesFromProxyFactory.find((x: any) => x.address === SAFE.address)?.createdBlock ?? 0
    const pastGas: Record<string, number[]> = {}
    for (const [k, topic] of Object.entries(safeEvents)) {
        const logs = await getLogs({ address: SAFE.address, topics: [topic] }, safeCreated, head)
        pastGas[k] = await mapLimit([...new Set(logs.map(l => l.transactionHash))], 6, async h => parseInt((await provider.send('eth_getTransactionReceipt', [h])).gasUsed, 16))
    }
    const range = (xs: number[]) => (xs.length ? { count: xs.length, min: Math.min(...xs), median: [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)], max: Math.max(...xs) } : null)
    const safeTxCost = { approveHash: range(pastGas.approveHash), execTransaction: range(pastGas.executionSuccess) }

    // ---- ordered EOA steps: every VinuSwap contract, done or not, so checks never lose one ----
    const migrated = inventory.filter(o => MIGRATED(o.status))
    const ordered = [...migrated.filter(o => o.status !== 'abandoned').sort((a, b) => ORDER.indexOf(a.address) - ORDER.indexOf(b.address)), ...migrated.filter(o => o.status === 'abandoned')]
    const eoaSteps = ordered.map((o, i) => ({
        step: i + 1, from: ADDR.deployer, to: o.address, value: '0', data: xfer,
        fn: `transferOwnership(${SAFE.address})`, contract: o.name, ownerAtGeneration: o.state, pending: o.state === 'EOA',
        gasEstimate: o.transferOwnership?.gasEstimate ?? null,
        verifyAfter: { call: `owner()`, to: o.address, expect: SAFE.address },
    }))
    const pendingGas = eoaSteps.reduce((a, s) => a + (s.gasEstimate || 0), 0)

    // ---- everything validated: write ----
    for (const f of fs.readdirSync(VINUSAFE_DIR)) if (f.endsWith('.json')) fs.unlinkSync(path.join(VINUSAFE_DIR, f))
    for (const [k, v] of Object.entries(files)) writeJson(`docs/owner-actions/vinusafe/${k}.json`, v)
    writeJson('docs/owner-actions/migration-inventory.json', {
        generatedBy: 'scripts/owner-actions/migration.ts', chainId: 207, block: head,
        gasPriceWei: gasPrice.toString(),
        targetSafe: safe,
        inventory,
        factoriesControlledViaControllers: factoryPools.map(f => ({ ...f, pools: f.pools.filter(p => p.liquidity !== '0' || p.balance0 !== '0' || p.balance1 !== '0') })),
        freshSafeAlternative: { proxyFactory: VINUSAFE.proxyFactory, singleton: VINUSAFE.masterCopy, fallbackHandler: VINUSAFE.fallbackHandler, owners: '5 placeholders', threshold: 3, gasEstimate: createGas, costVC: vc(createGas), calldataShape: 'createProxyWithNonce(singleton, setup(owners, 3, 0x0, 0x, fallbackHandler, 0x0, 0, 0x0), saltNonce)' },
        safeTransactionGasFromHistory: safeTxCost,
        costs: { eoaTransferStepsPending: eoaSteps.filter(s => s.pending).length, pendingEoaGas: pendingGas, pendingEoaCostVC: vc(pendingGas), deployerBalanceVC: Number(ethers.utils.formatEther(await provider.send('eth_getBalance', [ADDR.deployer, 'latest']))) },
    })
    writeJson('docs/owner-actions/safe-tx-batch.json', {
        format: 'Index of the VinuSafe UI (MULTISIG-P, schemaVersion 1) transaction files in docs/owner-actions/vinusafe/. fileKeccak = keccak256 of the file\'s compact JSON. Load one file at a time via "Load a transaction file" and check that the UI shows the listed nonce and safeTxHash.',
        chainId: 207,
        generatedAtBlock: head,
        targetSafe: { address: SAFE.address, threshold: safe.threshold, owners: safe.owners, nonceAtGeneration: safeLive.nonce },
        eoaTransactions: { note: 'Sent by the deployer EOA, not by the Safe. Unsigned; to/data only. Execute pending steps in order; verify owner() == targetSafe after each.', steps: eoaSteps },
        safeTransactions,
        alreadyDone: done,
        neverSend: [
            'renounceOwnership() on any contract',
            'Controller.transferFactoryOwnership(...) — the factories stay owned by their Controllers; the Safe controls them by owning the Controllers',
            'factory.setOwner(...) directly (only the Controller can call it anyway)',
        ],
    })
    console.log(`target ${SAFE.address} ok; ${inventory.length} inventory entries; ${eoaSteps.filter(s => s.pending).length}/${eoaSteps.length} EOA steps pending; ${safeTransactions.length} Safe files from nonce ${safeLive.nonce}; done: ${done.join('; ') || 'nothing'}`)
}

main().catch(e => { console.error(e); process.exit(1) })
