// Read-only survey of VinuSwap owner state on VinuChain (chain 207).
//
//   npx ts-node --transpile-only scripts/owner-actions/survey.ts
//
// Writes docs/owner-actions/state-snapshot.json. Uses only read methods
// (see lib.ts READ_METHODS); there is no signer and no key handling.
import { ethers } from 'ethers'
import { ABI, ADDR, assertChain, blockAtTimestamp, call, codeHash, getLogs, mapLimit, must, pad32, provider, RPC_URL, writeJson } from './lib'

const SWAP_WINDOW_DAYS = Number(process.env.SWAP_WINDOW_DAYS || 90)

const SAFE = {
    masterCopy: '0x4C8E030234284C3A857cFA413b0D793aB8844429',
    proxyFactory: '0xeAa0C090eE953b9F2fb803dd1A98D72cd8cf5Bed',
    multiSend: '0x19D5aede763160EAe01614f8fb71ed77Ea9Dbc99',
    multiSendCallOnly: '0x9641920514969CC7F5A26c5419b0Da0809320f74',
    fallbackHandler: '0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850',
    signMessageLib: '0x71697fA34Aa51A8E57b6d603b0f4802bcD93cDF6',
    createCall: '0x9B6dC2ecAD218fEEF2DBBdA081120Dce361D2645',
    simulateTxAccessor: '0xe4E7A239c3Eff81e35cB7f5782D90405F6107b1D',
}

const CANONICAL = {
    safeSingletonFactory: '0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7',
    arachnidDeterministicDeployer: '0x4e59b44847b379578588920cA78FbF26c0B4956C',
    'v1.4.1 Safe': '0x41675C099F32341bf84BFc5382aF534df5C7461a',
    'v1.4.1 SafeL2': '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762',
    'v1.4.1 SafeProxyFactory': '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67',
    'v1.4.1 CompatibilityFallbackHandler': '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99',
    'v1.4.1 MultiSend': '0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526',
    'v1.4.1 MultiSendCallOnly': '0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
    'v1.4.1 SignMessageLib': '0xd53cd0aB83D845Ac265BE939c57F53AD838012c9',
    'v1.4.1 CreateCall': '0x9b35Af71d77eaf8d7e40252370304687390A1A52',
    'v1.4.1 SimulateTxAccessor': '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199',
    'v1.3.0 GnosisSafe': '0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552',
    'v1.3.0 GnosisSafeL2': '0x3E5c63644E683549055b9Be8653de26E0B4CD36E',
    'v1.3.0 ProxyFactory': '0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2',
}

// Safe storage slots (v1.4.1): guard and fallback handler live at fixed keccak slots.
const GUARD_SLOT = ethers.utils.id('guard_manager.guard.address')
const FALLBACK_SLOT = ethers.utils.id('fallback_manager.handler.address')
const SENTINEL = '0x0000000000000000000000000000000000000001'

const slotAddr = async (a: string, slot: string) =>
    ethers.utils.getAddress(ethers.utils.hexDataSlice(await provider.send('eth_getStorageAt', [a, slot, 'latest']), 12))

async function readSafe(address: string) {
    const code = await codeHash(address)
    if (code.size === 0) return { address, code: 'none' }
    return {
        address,
        runtimeCodeSize: code.size,
        runtimeCodeKeccak: code.keccak,
        masterCopy: await must(address, ABI.safe, 'masterCopy'),
        version: await must(address, ABI.safe, 'VERSION'),
        owners: await must(address, ABI.safe, 'getOwners'),
        threshold: (await must(address, ABI.safe, 'getThreshold')).toString(),
        nonce: (await must(address, ABI.safe, 'nonce')).toString(),
        modules: (await must(address, ABI.safe, 'getModulesPaginated', [SENTINEL, 10]))[0],
        guard: await slotAddr(address, GUARD_SLOT),
        fallbackHandler: await slotAddr(address, FALLBACK_SLOT),
    }
}

async function tieredTable(address: string) {
    const thresholds: string[] = []
    const discounts: number[] = []
    for (let i = 0; i < 64; i++) {
        const t = await call(address, ABI.tiered, 'thresholds', [i]) // reverts past the end of the array
        if (t === null) break
        thresholds.push(t.toString())
        discounts.push(Number(await must(address, ABI.tiered, 'discounts', [i])))
    }
    const c = await codeHash(address)
    return {
        address,
        owner: await must(address, ABI.tiered, 'owner'),
        token: await must(address, ABI.tiered, 'token'),
        DENOMINATOR: (await must(address, ABI.tiered, 'DENOMINATOR')).toString(),
        tiers: thresholds.map((t, i) => ({ index: i, thresholdWei: t, thresholdTokens: ethers.utils.formatUnits(t, 18), discountBps: discounts[i] })),
        runtimeCodeSize: c.size,
        runtimeCodeKeccak: c.keccak,
    }
}

// One in-flight promise per token, so concurrent readPool calls never see a half-filled entry.
// Token metadata and balances are valuation only: a permissionlessly created pool's token may not answer
// decimals()/balanceOf(), so a missing value is null and that pool's valuation is marked unavailable.
const metaCache = new Map<string, Promise<{ decimals: number | null; symbol: string }>>()
function tokenMeta(t: string) {
    if (!metaCache.has(t)) metaCache.set(t, (async () => { const d = await call(t, ABI.erc20, 'decimals'); return { decimals: d === null ? null : Number(d), symbol: String((await call(t, ABI.erc20, 'symbol')) ?? '?') } })())
    return metaCache.get(t)!
}

async function readPool(pool: string) {
    const [token0, token1, fee, tickSpacing, feeManager, factory, liquidity, slot0] = await Promise.all([
        must(pool, ABI.pool, 'token0'), must(pool, ABI.pool, 'token1'), must(pool, ABI.pool, 'fee'),
        must(pool, ABI.pool, 'tickSpacing'), must(pool, ABI.pool, 'feeManager'), must(pool, ABI.pool, 'factory'),
        must(pool, ABI.pool, 'liquidity'), must(pool, ABI.pool, 'slot0'),
    ])
    const m0 = await tokenMeta(token0)
    const m1 = await tokenMeta(token1)
    const bal0 = await call(token0, ABI.erc20, 'balanceOf', [pool])
    const bal1 = await call(token1, ABI.erc20, 'balanceOf', [pool])
    return {
        address: pool, token0, token1, symbol0: m0.symbol, symbol1: m1.symbol, decimals0: m0.decimals, decimals1: m1.decimals,
        pair: `${m0.symbol}/${m1.symbol}`, fee: Number(fee), tickSpacing: Number(tickSpacing), feeManager, factory,
        liquidity: liquidity.toString(), sqrtPriceX96: slot0.sqrtPriceX96.toString(), tick: Number(slot0.tick),
        feeProtocol: Number(slot0.feeProtocol),
        balance0: bal0?.toString() ?? null, balance1: bal1?.toString() ?? null,
        feeManagerOverride: await must(ADDR.ofm, ABI.ofm, 'feeManagerOverride', [pool]),
    }
}

/** One row per (pool, tx.origin): swap count, VC volume, nominal LP fee, block range, router and size buckets. */
function aggregate(swaps: { pool: string; origin: string; txTo: string | null; valued: boolean; amountInVC: number; nominalFeeVC: number; block: number }[]) {
    const m = new Map<string, any>()
    for (const s of swaps) {
        const k = `${s.pool}:${s.origin}`
        const r = m.get(k) || { pool: s.pool, origin: s.origin, swaps: 0, unvaluedSwaps: 0, amountInVC: 0, nominalFeeVC: 0, firstBlock: s.block, lastBlock: s.block, txTo: {} as Record<string, number>, sizeBucketsVC: { '<1': 0, '1-10': 0, '10-100': 0, '100-1k': 0, '>=1k': 0 } as Record<string, number> }
        r.swaps++
        if (!s.valued) { r.unvaluedSwaps++; r.firstBlock = Math.min(r.firstBlock, s.block); r.lastBlock = Math.max(r.lastBlock, s.block); r.txTo[s.txTo ?? 'create'] = (r.txTo[s.txTo ?? 'create'] || 0) + 1; m.set(k, r); continue } // no VC amount: no size bucket, no VC sum
        r.sizeBucketsVC[s.amountInVC < 1 ? '<1' : s.amountInVC < 10 ? '1-10' : s.amountInVC < 100 ? '10-100' : s.amountInVC < 1000 ? '100-1k' : '>=1k']++
        r.amountInVC += s.amountInVC
        r.nominalFeeVC += s.nominalFeeVC
        r.firstBlock = Math.min(r.firstBlock, s.block)
        r.lastBlock = Math.max(r.lastBlock, s.block)
        r.txTo[s.txTo ?? 'create'] = (r.txTo[s.txTo ?? 'create'] || 0) + 1
        m.set(k, r)
    }
    return [...m.values()].sort((a, b) => a.pool.localeCompare(b.pool) || b.swaps - a.swaps)
}

/** Human units of token1 per 1 token0, from sqrtPriceX96. */
function token1PerToken0(p: any) {
    const sp = Number(p.sqrtPriceX96) / 2 ** 96
    const raw = sp * sp // token1 per token0 (raw units)
    return raw * 10 ** (p.decimals0 - p.decimals1) // human token1 per 1 token0
}

async function main() {
    await assertChain()
    const head = parseInt(await provider.send('eth_blockNumber', []), 16)
    const headBlock = await provider.send('eth_getBlockByNumber', [ethers.utils.hexValue(head), false])
    const headTs = parseInt(headBlock.timestamp, 16)
    // The swap window starts at the first block at or after head time - N days (binary search on
    // live timestamps; block time varies, so a block count derived from an average would drift).
    const fromBlock = await blockAtTimestamp(headTs - SWAP_WINDOW_DAYS * 86400, head)
    const fromTs = parseInt((await provider.send('eth_getBlockByNumber', [ethers.utils.hexValue(fromBlock), false])).timestamp, 16)
    const blockTime = (headTs - fromTs) / (head - fromBlock)
    console.log('head', head, new Date(parseInt(headBlock.timestamp, 16) * 1000).toISOString(), 'block time', blockTime.toFixed(2))

    // ---------- Safe infrastructure ----------
    const canonical: any = {}
    for (const [k, a] of Object.entries(CANONICAL)) canonical[k] = { address: a, codeSize: (await codeHash(a)).size }
    const vinuSafe: any = {}
    for (const [k, a] of Object.entries(SAFE)) {
        const c = await codeHash(a)
        vinuSafe[k] = { address: a, runtimeCodeSize: c.size, runtimeCodeKeccak: c.keccak }
    }
    vinuSafe.masterCopy.VERSION = await must(SAFE.masterCopy, ABI.safe, 'VERSION')
    // ProxyCreation(SafeProxy indexed proxy, address singleton) in v1.4.1
    const proxyCreationTopic = ethers.utils.id('ProxyCreation(address,address)')
    const proxyLogs = await getLogs({ address: SAFE.proxyFactory, topics: [proxyCreationTopic] }, 0, head)
    const safes = []
    for (const l of proxyLogs) {
        const proxy = ethers.utils.getAddress(ethers.utils.hexDataSlice(l.topics[1], 12))
        safes.push({ ...(await readSafe(proxy)), createdBlock: parseInt(l.blockNumber as any, 16), createdTx: l.transactionHash })
    }
    for (const s of safes as any[]) {
        if (s.owners) s.ownerCodeSizes = await Promise.all(s.owners.map(async (o: string) => (await codeHash(o)).size))
    }

    // ---------- Ownership ----------
    const owned: Record<string, string> = {
        Controller: ADDR.controller, OverridableFeeManager: ADDR.ofm,
        'TieredDiscount (legacy-pool fee manager)': ADDR.tieredLegacy, 'TieredDiscount (unreferenced)': ADDR.tieredUnreferenced,
        'Legacy Controller': ADDR.legacyController, VinuSwapFactory: ADDR.factory,
        'Legacy VinuSwapFactory 1': ADDR.legacyFactory1, 'Legacy VinuSwapFactory 2': ADDR.legacyFactory2,
    }
    const owners: any = {}
    for (const [k, a] of Object.entries(owned)) {
        const c = await codeHash(a)
        owners[k] = { address: a, owner: await must(a, ABI.ownable, 'owner'), runtimeCodeKeccak: c.keccak, runtimeCodeSize: c.size }
    }
    const payees = async (ctrl: string) => {
        const out = []
        for (let i = 0; i < 16; i++) {
            const a = await call(ctrl, ABI.controller, 'accounts', [i]) // reverts past the end of the array
            if (a === null) break
            out.push({ account: a, shares: (await must(ctrl, ABI.controller, 'shares', [a])).toString() })
        }
        return { payees: out, totalShares: (await must(ctrl, ABI.controller, 'totalShares')).toString() }
    }
    const controllerPayees = { current: await payees(ADDR.controller), legacy: await payees(ADDR.legacyController) }

    // Every contract the deployer EOA created (CREATE address per nonce), with owner() if any.
    const deployerNonce = parseInt(await provider.send('eth_getTransactionCount', [ADDR.deployer, 'latest']), 16)
    const created = (await mapLimit([...Array(deployerNonce).keys()], 8, async n => {
        const a = ethers.utils.getContractAddress({ from: ADDR.deployer, nonce: n })
        const c = await codeHash(a)
        if (c.size === 0) return null
        return { nonce: n, address: a, runtimeCodeSize: c.size, owner: await call(a, ABI.ownable, 'owner') }
    })).filter(Boolean)

    // OwnershipTransferred / OwnerChanged logs naming the EOA on either side, chain-wide.
    const eoaTopic = pad32(ADDR.deployer)
    const ownershipLogs = [
        ...(await getLogs({ topics: [ABI.ownershipTransferred, null, eoaTopic] }, 0, head)),
        ...(await getLogs({ topics: [ABI.ownershipTransferred, eoaTopic] }, 0, head)),
        ...(await getLogs({ topics: [ABI.ownerChanged, null, eoaTopic] }, 0, head)),
        ...(await getLogs({ topics: [ABI.ownerChanged, eoaTopic] }, 0, head)),
    ].map(l => ({
        contract: ethers.utils.getAddress(l.address),
        event: l.topics[0] === ABI.ownershipTransferred ? 'OwnershipTransferred' : 'OwnerChanged',
        from: ethers.utils.getAddress(ethers.utils.hexDataSlice(l.topics[1], 12)),
        to: ethers.utils.getAddress(ethers.utils.hexDataSlice(l.topics[2], 12)),
        block: parseInt(l.blockNumber as any, 16), tx: l.transactionHash,
    }))
    const ownedNow: any[] = []
    for (const c of [...new Set(ownershipLogs.map(l => l.contract))]) {
        ownedNow.push({ contract: c, owner: await call(c, ABI.ownable, 'owner') })
    }

    // ---------- Fee managers ----------
    const ofm = {
        address: ADDR.ofm,
        owner: await must(ADDR.ofm, ABI.ofm, 'owner'),
        defaultFeeManager: await must(ADDR.ofm, ABI.ofm, 'defaultFeeManager'),
        storageSlot2: await provider.send('eth_getStorageAt', [ADDR.ofm, '0x2', 'latest']),
        runtimeCodeKeccak: (await codeHash(ADDR.ofm)).keccak,
        controllerDefaultFeeManager: await must(ADDR.controller, ABI.controller, 'defaultFeeManager', [ADDR.factory]),
    }
    const noDiscount = { address: ADDR.noDiscount, runtimeCodeKeccak: (await codeHash(ADDR.noDiscount)).keccak }
    const tiered = { legacy: await tieredTable(ADDR.tieredLegacy), unreferenced: await tieredTable(ADDR.tieredUnreferenced) }

    // ---------- Pools ----------
    const poolCreatedTopic = ABI.controller.getEventTopic('PoolCreated')
    const pcLogs = await getLogs({ address: ADDR.controller, topics: [poolCreatedTopic] }, 3198207, head)
    const poolAddrs = pcLogs.map(l => ethers.utils.getAddress(ABI.controller.parseLog(l).args.pool))
    const pools = await mapLimit(poolAddrs, 6, readPool)
    const legacyPoolAddrs = [
        '0xa97FA6E9A764306107F2103a2024Cfe660c5dA33', '0xfD763943f628e125CEE3D8d85DC0fc7098355d16',
        '0x8d713bC2d35327B536A8B2CCec9392e57C0D04B4', '0xd50ee26F62B1825d14e22e23747939D96746434c',
        '0x3AefC7Ff49ad0CB62A71BFF3DA8444BA1eA7b9EA', '0x3424b0dd7715C8db92414DB0c5A9E5FA0D51cCb5',
    ]
    const legacyPools = await mapLimit(legacyPoolAddrs, 6, readPool)

    // Prices in VC: for each token, the WVC pair (current or legacy factory) holding the most WVC.
    // These are spot prices at the head block, applied to every swap in the window.
    const priceVC: Record<string, number> = { [ADDR.WVC]: 1 }
    for (const p of [...pools, ...legacyPools]) {
        if (!p.sqrtPriceX96 || p.sqrtPriceX96 === '0') continue
        const other = p.token0 === ADDR.WVC ? p.token1 : p.token1 === ADDR.WVC ? p.token0 : null
        if (!other) continue
        if (p.decimals0 === null || p.decimals1 === null || p.balance0 === null || p.balance1 === null) continue // unvalued pool
        const wvcBal = BigInt(p.token0 === ADDR.WVC ? p.balance0 : p.balance1)
        // a pool with no liquidity or no WVC sets no price (pool creation is permissionless: anyone could set one)
        if (p.liquidity === '0' || wvcBal === 0n) continue
        const prev = (priceVC as any)['__bal_' + other] ?? -1n
        if (wvcBal <= prev) continue
        ;(priceVC as any)['__bal_' + other] = wvcBal
        const px = token1PerToken0(p)
        priceVC[other] = p.token0 === ADDR.WVC ? 1 / px : px
    }
    for (const k of Object.keys(priceVC)) if (k.startsWith('__bal_')) delete (priceVC as any)[k]
    const vcUsd: number | null = priceVC[ADDR.USDT] ? 1 / priceVC[ADDR.USDT] : null // null, never Infinity, when USDT is unpriced
    const tvl = (p: any) => {
        if (p.decimals0 === null || p.decimals1 === null || p.balance0 === null || p.balance1 === null) return { tvlVC: null, tvlUSD: null, priced: false, valuationUnavailable: true }
        const v0 = (priceVC[p.token0] ?? 0) * Number(ethers.utils.formatUnits(p.balance0 || '0', p.decimals0))
        const v1 = (priceVC[p.token1] ?? 0) * Number(ethers.utils.formatUnits(p.balance1 || '0', p.decimals1))
        return { tvlVC: v0 + v1, tvlUSD: vcUsd === null ? null : (v0 + v1) * vcUsd, priced: priceVC[p.token0] !== undefined && priceVC[p.token1] !== undefined }
    }
    for (const p of [...pools, ...legacyPools] as any[]) Object.assign(p, tvl(p))

    // ---------- Swaps (recent window) ----------
    const swapTopic = ABI.pool.getEventTopic('Swap')
    const allPoolAddrs = [...pools, ...legacyPools].map(p => p.address)
    const swapLogs = await getLogs({ address: allPoolAddrs, topics: [swapTopic] }, fromBlock, head)
    console.log('swaps in window', swapLogs.length)
    const txs = [...new Set(swapLogs.map(l => l.transactionHash))]
    const txInfo = new Map<string, { from: string; to: string }>()
    await mapLimit(txs, 8, async h => {
        const t = await provider.send('eth_getTransactionByHash', [h])
        txInfo.set(h, { from: ethers.utils.getAddress(t.from), to: t.to ? ethers.utils.getAddress(t.to) : null })
    })
    const origins = [...new Set([...txInfo.values()].map(t => t.from))]
    const originInfo = new Map<string, { vinu: string; codeSize: number }>()
    await mapLimit(origins, 8, async o => {
        originInfo.set(o, {
            vinu: (await must(ADDR.VINU, ABI.erc20, 'balanceOf', [o])).toString(),
            codeSize: (await codeHash(o)).size,
        })
    })
    const poolByAddr = new Map([...pools, ...legacyPools].map(p => [p.address, p]))
    const swaps = swapLogs.map(l => {
        const p: any = poolByAddr.get(ethers.utils.getAddress(l.address))
        const ev = ABI.pool.parseLog(l).args
        const a0 = BigInt(ev.amount0.toString())
        const a1 = BigInt(ev.amount1.toString())
        const zeroForOne = a0 > 0n
        const amountIn = zeroForOne ? a0 : a1
        const tokenIn = zeroForOne ? p.token0 : p.token1
        const decIn = zeroForOne ? p.decimals0 : p.decimals1
        const t = txInfo.get(l.transactionHash)!
        // unvalued (input token without decimals or a VC price): excluded from the VC sums and counted, never 0 VC
        const valued = decIn !== null && priceVC[tokenIn] !== undefined
        const inHuman = valued ? Number(ethers.utils.formatUnits(amountIn.toString(), decIn)) : 0
        return {
            pool: p.address, block: parseInt(l.blockNumber as any, 16), tx: l.transactionHash,
            origin: t.from, txTo: t.to, sender: ethers.utils.getAddress(ev.sender),
            tokenIn, amountIn: amountIn.toString(),
            valued,
            amountInVC: valued ? priceVC[tokenIn] * inHuman : 0,
            // gross input includes the fee; fee share of gross input = fee/1e6 (exact for nominal fee). This is the
            // whole swap fee: it is all LP revenue only while the pool's feeProtocol is 0 (recorded per pool;
            // pilot.ts withholds its LP figures for a pool with a protocol fee)
            nominalFeeVC: valued ? priceVC[tokenIn] * inHuman * p.fee / 1e6 : 0,
        }
    })

    writeJson('docs/owner-actions/state-snapshot.json', {
        generatedBy: 'scripts/owner-actions/survey.ts',
        rpc: RPC_URL, chainId: 207,
        head: { block: head, timestamp: parseInt(headBlock.timestamp, 16), date: new Date(parseInt(headBlock.timestamp, 16) * 1000).toISOString(), avgBlockTimeSec: blockTime },
        safeInfrastructure: { canonicalAddressesCodeSize: canonical, vinuSafe, safesFromProxyFactory: safes },
        ownership: { contracts: owners, controllerPayees, deployerNonce, contractsCreatedByDeployer: created, ownershipEventsNamingDeployer: ownershipLogs, currentOwnerOfThoseContracts: ownedNow },
        feeManagers: { overridableFeeManager: ofm, noDiscount, tieredDiscount: tiered },
        prices: { priceInVC: priceVC, vcUsd },
        pools: { current: pools, legacy: legacyPools },
        swapWindow: { days: SWAP_WINDOW_DAYS, fromBlock, fromTimestamp: fromTs, toBlock: head, swapCount: swaps.length, txCount: txs.length, originCount: origins.length },
        origins: Object.fromEntries(originInfo),
        // Swaps aggregated per (pool, tx.origin): the discount depends only on the origin's balance,
        // so these totals are all the impact estimate needs. Re-run to get the raw Swap logs.
        swapsByPoolOrigin: aggregate(swaps),
    })
}

main().catch(e => { console.error(e); process.exit(1) })
