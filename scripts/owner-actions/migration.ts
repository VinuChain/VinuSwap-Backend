// Ownership migration (deployer EOA -> VinuSafe): live inventory, read-only
// simulations and the transaction files. Nothing is signed or sent.
//
//   npx ts-node --transpile-only scripts/owner-actions/migration.ts
//
// Env (all optional):
//   TARGET_SAFE, EXPECT_OWNERS, EXPECT_THRESHOLD  another Safe than the approved one (see safe-constants.ts)
//   PILOT_POOLS=<addr>[,<addr>]                   a subset of the approved pilot pools
//   PILOT_INTENT=start|stop                       start (default): canary if not yet executed, ON for every
//                                                 pilot pool still off, then OFF files for later; stop: only
//                                                 OFF for the pools that are on, from the live Safe nonce
//
// The canary counts as done only when the target Safe executed it: an ExecutionSuccess log
// whose safeTxHash is the canary's (table B, or the table-A no-op) at some earlier nonce.
// Writes docs/owner-actions/migration-inventory.json, docs/owner-actions/safe-tx-batch.json
// and one VinuSafe-UI transaction file per pending Safe transaction under
// docs/owner-actions/vinusafe/ (replacing only the files it owns). Every read and simulation
// finishes, and must pass, before anything is written.
import { ethers } from 'ethers'
import * as fs from 'fs'
import * as path from 'path'
import { ABI, ADDR, assertChain, call, codeHash, getLogs, iface, mapLimit, must, pad32, provider, simulate, writeJson } from './lib'
import { PILOT_DISCOUNT, PILOT_POOLS, TIERS_A, TIERS_B, Tier, whichTable, ZERO } from './pilot-constants'
import { CANARY, GENERATED_SAFE_FILE, MIGRATED, MIGRATION_ORDER, ROLE } from './plan-constants'
import { executedSafeTxHashes, safeTxHashLocal, simulateSafeExec, targetSafe, verifySafe, VINUSAFE } from './safe-constants'

const snapshot = require('../../docs/owner-actions/state-snapshot.json')

const SAFE = targetSafe()
const INTENT = process.env.PILOT_INTENT || 'start'
if (INTENT !== 'start' && INTENT !== 'stop') throw new Error('PILOT_INTENT must be start or stop')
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

const estimate = async (from: string, to: string, data: string) => parseInt(await provider.send('eth_estimateGas', [{ from, to, data }]), 16)
const ownerIs = (who: string, to: string) => ({ [to]: { stateDiff: { [pad32('0x0')]: pad32(who) } } })
const sim = async (from: string, to: string, data: string, ov: any = {}) => {
    const r = await simulate(from, to, data, ov)
    return r.ok ? { ok: true } : { ok: false, error: r.error }
}

// keccak256 of the file's canonical (compact) JSON, so line-ending conversion on checkout doesn't matter
const fileKeccak = (tx: any) => ethers.utils.keccak256(ethers.utils.toUtf8Bytes(JSON.stringify(tx)))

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
            // PUSH4 operands in the runtime: a selector the contract dispatches OR one it calls out to
            // (the Controller calls factory.setOwner), so presence alone is not an external function
            selectorBytesPresent: Object.fromEntries(Object.entries(SELECTORS).map(([k, s]) => [k, sels.has(s)])),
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
    const ofm = ABI.ofm
    const tdNow = await tieredTable(PILOT_DISCOUNT)
    const tableNow = whichTable(tdNow.thresholds, tdNow.discounts)
    if (!tableNow) throw new Error('TieredDiscount #2 holds neither pinned table A nor B: investigate before generating')
    const overrideNow: Record<string, string> = {}
    const liquidityNow: Record<string, string> = {}
    for (const p of PILOT_POOLS) {
        overrideNow[p] = await must(ADDR.ofm, ofm, 'feeManagerOverride', [p])
        if (![ZERO, PILOT_DISCOUNT].includes(overrideNow[p])) throw new Error(`pool ${p} has an unexpected override ${overrideNow[p]}`)
        liquidityNow[p] = (await must(p, ABI.pool, 'liquidity')).toString()
    }
    // The canary is done only if the target Safe executed it (B, or the A no-op) at an earlier nonce.
    const safeCreated = snapshot.safeInfrastructure.safesFromProxyFactory.find((x: any) => x.address === SAFE.address)?.createdBlock ?? 0
    const executed = await executedSafeTxHashes(SAFE.address, safeCreated, head)
    let canary: any = { done: false }
    for (let k = 0; k < safeLive.nonce && !canary.done; k++) for (const table of ['B', 'A'] as const) {
        const h = safeTxHashLocal(SAFE.address, CANARY.to, CANARY[table], k).toLowerCase()
        const hit = executed.find(e => e.safeTxHash === h)
        if (hit) { canary = { done: true, table, nonce: k, safeTxHash: h, txHash: hit.txHash, block: hit.block }; break }
    }
    if (tableNow === 'B' && !(canary.done && canary.table === 'B')) throw new Error('TieredDiscount #2 holds table B but the target Safe never executed the table-B canary: someone else changed it; investigate before generating')
    if (canary.done && canary.table !== tableNow) throw new Error(`the Safe executed the table-${canary.table} canary but TieredDiscount #2 now holds table ${tableNow}: investigate before generating`)
    const tiersArg = (t: Tier[]) => [
        { name: '_token', type: 'address', value: ADDR.VINU },
        { name: '_thresholds', type: 'uint256[]', value: JSON.stringify(t.map(x => x.threshold)) },
        { name: '_discounts', type: 'uint16[]', value: JSON.stringify(t.map(x => x.discountBps)) },
    ]
    const setOverride = (p: string, fm: string) => ofm.encodeFunctionData('setFeeManagerOverride', [p, fm])
    const overrideArgs = (p: string, fm: string) => [{ name: 'pool', type: 'address', value: p }, { name: 'newFeeManager', type: 'address', value: fm }]
    let n = safeLive.nonce
    const files: Record<string, any> = {}
    const done: string[] = []
    // the pilot state after each file, so the packet can print the exact check for that point
    let table: string = tableNow
    const on: Record<string, boolean> = Object.fromEntries(PILOT_POOLS.map(p => [p, overrideNow[p] === PILOT_DISCOUNT]))
    const stateAfter: Record<string, { table: string; on: Record<string, boolean> }> = {}
    const snap = (k: string) => (stateAfter[k] = { table, on: { ...on } })
    if (canary.done) done.push(`canary: table ${canary.table} executed by the Safe at nonce ${canary.nonce} (tx ${canary.txHash})`)
    if (INTENT === 'start') {
        if (!canary.done) {
            files['01-canary-td2-updateInfo-tiersB'] = safeTxFile('01_canary_TD2_updateInfo_tiersB', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_B), CANARY.B, n)
            files['01alt-canary-td2-updateInfo-tiersA-noop'] = safeTxFile('01alt_canary_TD2_updateInfo_tiersA_noop', PILOT_DISCOUNT, 'updateInfo(address,uint256[],uint16[])', tiersArg(TIERS_A), CANARY.A, n)
            stateAfter['01alt-canary-td2-updateInfo-tiersA-noop'] = { table: 'A', on: { ...on } }
            table = 'B'
            snap('01-canary-td2-updateInfo-tiersB')
            n++
        }
        PILOT_POOLS.forEach((p, i) => {
            if (on[p]) return void done.push(`pilot ON for ${p}`)
            if (liquidityNow[p] === '0') throw new Error(`pilot pool ${p} has no liquidity: the owner must pick another pool (APPROVED_PILOT_POOLS) before starting`)
            const k = `0${2 + i}-pilot-on-${p.slice(2, 8).toLowerCase()}`
            files[k] = safeTxFile(`0${2 + i}_pilot_ON_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)', overrideArgs(p, PILOT_DISCOUNT), setOverride(p, PILOT_DISCOUNT), n++)
            on[p] = true
            snap(k)
        })
    }
    // OFF per pool: in start, prepared for later (nonces after every start action); in stop, only the pools that are on
    PILOT_POOLS.forEach((p, i) => {
        if (!on[p]) return void (INTENT === 'stop' && done.push(`pilot already OFF for ${p}`))
        const k = `9${i}-pilot-off-${p.slice(2, 8).toLowerCase()}`
        files[k] = safeTxFile(`9${i}_pilot_OFF_${p.slice(0, 8)}`, ADDR.ofm, 'setFeeManagerOverride(address,address)', overrideArgs(p, ZERO), setOverride(p, ZERO), n++)
        on[p] = false
        snap(k)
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
        safeTransactions.push({ file: `vinusafe/${file}.json`, fileKeccak: fileKeccak(tx), nonce: tx.nonce, safeTxHash: exec.safeTxHash, to: tx.to, functionName: tx.functionName, data: tx.data, stateAfter: stateAfter[file], simulated: { innerCallFromSafe: fromSafe, innerCallFromUnrelatedAddressReverts: !fromStranger.ok, approveAndExecute: exec } })
    }

    // Real cost of a Safe transaction on this Safe: gasUsed of its past approveHash / execTransaction txs.
    const safeEvents = { approveHash: ethers.utils.id('ApproveHash(bytes32,address)'), executionSuccess: ethers.utils.id('ExecutionSuccess(bytes32,uint256)') }
    const pastGas: Record<string, number[]> = {}
    for (const [k, topic] of Object.entries(safeEvents)) {
        const logs = await getLogs({ address: SAFE.address, topics: [topic] }, safeCreated, head)
        pastGas[k] = await mapLimit([...new Set(logs.map(l => l.transactionHash))], 6, async h => parseInt((await provider.send('eth_getTransactionReceipt', [h])).gasUsed, 16))
    }
    const range = (xs: number[]) => (xs.length ? { count: xs.length, min: Math.min(...xs), median: [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)], max: Math.max(...xs) } : null)
    const safeTxCost = { approveHash: range(pastGas.approveHash), execTransaction: range(pastGas.executionSuccess) }

    // ---- ordered EOA steps: every VinuSwap contract, done or not, so checks never lose one ----
    const migrated = inventory.filter(o => MIGRATED(o.status))
    if (migrated.length !== MIGRATION_ORDER.length || migrated.some(o => !MIGRATION_ORDER.includes(o.address))) throw new Error('migrated inventory differs from MIGRATION_ORDER')
    const ordered = MIGRATION_ORDER.map(a => migrated.find(o => o.address === a))
    const eoaSteps = ordered.map((o, i) => ({
        step: i + 1, from: ADDR.deployer, to: o.address, value: '0', data: xfer,
        fn: `transferOwnership(${SAFE.address})`, contract: o.name, ownerAtGeneration: o.state, pending: o.state === 'EOA',
        gasEstimate: o.transferOwnership?.gasEstimate ?? null,
        verifyAfter: { call: `owner()`, to: o.address, expect: SAFE.address },
    }))
    const pendingGas = eoaSteps.reduce((a, s) => a + (s.gasEstimate || 0), 0)

    const deployerBalanceVC = Number(ethers.utils.formatEther(await provider.send('eth_getBalance', [ADDR.deployer, 'latest'])))
    const ownershipState = { safe: eoaSteps.filter(s => s.ownerAtGeneration === 'SAFE').length, eoa: eoaSteps.filter(s => s.ownerAtGeneration === 'EOA').length }

    // ---- every read done and validated: write (only the files this generator owns) ----
    for (const f of fs.readdirSync(VINUSAFE_DIR)) if (GENERATED_SAFE_FILE.test(f)) fs.unlinkSync(path.join(VINUSAFE_DIR, f))
    for (const [k, v] of Object.entries(files)) writeJson(`docs/owner-actions/vinusafe/${k}.json`, v)
    writeJson('docs/owner-actions/migration-inventory.json', {
        generatedBy: 'scripts/owner-actions/migration.ts', chainId: 207, block: head,
        gasPriceWei: gasPrice.toString(),
        targetSafe: safe,
        inventory,
        factoriesControlledViaControllers: factoryPools.map(f => ({ ...f, pools: f.pools.filter(p => p.liquidity !== '0' || p.balance0 !== '0' || p.balance1 !== '0') })),
        freshSafeAlternative: { proxyFactory: VINUSAFE.proxyFactory, singleton: VINUSAFE.masterCopy, fallbackHandler: VINUSAFE.fallbackHandler, owners: '5 placeholders', threshold: 3, gasEstimate: createGas, costVC: vc(createGas), calldataShape: 'createProxyWithNonce(singleton, setup(owners, 3, 0x0, 0x, fallbackHandler, 0x0, 0, 0x0), saltNonce)' },
        safeTransactionGasFromHistory: safeTxCost,
        costs: { eoaTransferStepsPending: eoaSteps.filter(s => s.pending).length, pendingEoaGas: pendingGas, pendingEoaCostVC: vc(pendingGas), deployerBalanceVC },
    })
    writeJson('docs/owner-actions/safe-tx-batch.json', {
        format: 'Index of the VinuSafe UI (MULTISIG-P, schemaVersion 1) transaction files in docs/owner-actions/vinusafe/: each entry references one file by path and fileKeccak (keccak256 of the file\'s compact JSON) and repeats its to/data/functionName; the files themselves are the source. Load one file at a time via "Load a transaction file" and check that the UI shows the listed nonce and safeTxHash.',
        chainId: 207,
        generatedAtBlock: head,
        targetSafe: { address: SAFE.address, threshold: safe.threshold, owners: safe.owners, nonceAtGeneration: safeLive.nonce },
        eoaTransactions: { note: 'Sent by the deployer EOA, not by the Safe. Unsigned; to/data only. Execute pending steps in order; verify owner() == targetSafe after each.', steps: eoaSteps },
        safeTransactions,
        state: { intent: INTENT, pilotPools: PILOT_POOLS, pilotPoolsIsSubset: !!process.env.PILOT_POOLS, ownership: ownershipState, tieredDiscount2Table: tableNow, canary, pilotOn: Object.fromEntries(PILOT_POOLS.map(p => [p, overrideNow[p] === PILOT_DISCOUNT])), poolLiquidity: liquidityNow },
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
