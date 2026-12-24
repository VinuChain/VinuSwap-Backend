// Summarises the fork-proof receipts and call traces into one JSON evidence file.
// Usage: node summarize.js <workdir> <out.json>  (run metadata on stdin; see fork-proof.sh)
'use strict'
const fs = require('fs')
const path = require('path')

const [work, out] = process.argv.slice(2)
const meta = JSON.parse(fs.readFileSync(0, 'utf8'))
const A = meta.addresses
const label = Object.fromEntries(Object.entries(A).map(([k, v]) => [v.toLowerCase(), k]))
const name = (a) => (a ? label[a.toLowerCase()] || a : null)
// Foundry >= 1.11 wraps --json output as {"schema_version":1,"success":true,"data":...}.
const unwrap = (j) => (j && j.schema_version !== undefined && 'data' in j ? j.data : j)
const read = (f) => unwrap(JSON.parse(fs.readFileSync(path.join(work, f), 'utf8')))
const word = (hex, i) => BigInt('0x' + hex.slice(2 + 64 * i, 2 + 64 * (i + 1)))
const topicAddr = (t) => '0x' + t.slice(26)

// Every call in the trace tree, depth first.
function flatten(call, depth = 0, acc = []) {
    acc.push({ ...call, depth })
    for (const c of call.calls || []) flatten(c, depth + 1, acc)
    return acc
}

const CASES = {
    A: 'Plain swap the trader sends from its EOA (no delegation)',
    DELEGATE: 'Trader self-sends a type-4 tx delegating its EOA to the fixture',
    B: 'Trader self-sends a batch (approve + swap) to its own delegated EOA',
    SET_SESSION: 'Trader self-sends setSession(sessionKey, expiry, [WVC, router])',
    C: 'Session key (0 VINU) sends the same batch to the trader\'s delegated EOA',
    D: 'Session key holding 10 T VINU sends the same batch',
    LINK: 'Trader links the session key in the linked-balance view (after the owner points TieredDiscount #2 token at it)',
    F: 'Session key (0 VINU again) sends the same batch after the link',
    REVOKE: 'Trader self-sends a type-4 tx delegating to the zero address (delegation removal)',
    E: 'Session key sends the batch after delegation removal',
}

const cases = {}
for (const [key, what] of Object.entries(CASES)) {
    const r = read(`receipt-${key}.json`)
    const tx = read(`tx-${key}.json`)
    const calls = flatten(read(`trace-${key}.json`))
    const fees = calls
        .filter((c) => (c.input || '').toLowerCase().startsWith(meta.selectors.computeFee) && c.output && c.output !== '0x')
        .map((c) => ({ contract: name(c.to), feeIn: Number(word(c.input.slice(0, 2) + c.input.slice(10), 0)), feeOut: Number(word(c.output, 0)) }))
    const logs = r.logs || []
    const executed = logs
        .filter((l) => l.topics[0] === meta.topics.executed)
        .map((l) => ({ emitter: name(l.address), txOrigin: name(topicAddr(l.topics[1])), caller: name(topicAddr(l.topics[2])) }))
    const vinuToTrader = logs
        .filter((l) => l.address.toLowerCase() === A.vinu.toLowerCase() && l.topics[0] === meta.topics.transfer &&
            topicAddr(l.topics[1]) === A.pool.toLowerCase() && topicAddr(l.topics[2]) === A.trader.toLowerCase())
        .map((l) => BigInt(l.data).toString())
    cases[key] = {
        what,
        txHash: r.transactionHash,
        type: Number(r.type),
        status: Number(r.status),
        from: name(r.from),
        to: name(r.to),
        // The receipt's sender. tx.origin is observed directly only in the Executed event below.
        sender: name(r.from),
        gasUsed: Number(r.gasUsed),
        authorizationList: (tx.authorizationList || []).map((a) => ({ address: name(a.address), nonce: Number(a.nonce), chainId: Number(a.chainId) })),
        computeFee: fees,
        // Emitted by the fixture with tx.origin read inside the delegated frame (cases B, C, D, F).
        executedEvent: executed,
        vinuReceivedByTrader: vinuToTrader,
    }
}

const delegation = '0xef0100' + A.fixture.slice(2).toLowerCase()
const result = {
    ticket: 'https://github.com/VinuChain/VinuSwap-Backend/issues/24',
    generatedBy: 'docs/design/one-click-trading/fork-proof/fork-proof.sh',
    fork: { rpcHost: meta.forkHost, block: meta.forkBlock, chainId: meta.chainId, hardfork: meta.hardfork, anvil: meta.anvil },
    addresses: A,
    setup: {
        poolFee: meta.poolFee,
        discountOverride: 'OverridableFeeManager.setFeeManagerOverride(pool, tieredDiscount2), sent on the fork from the impersonated OFM owner (deployerEoa)',
        traderVinu: meta.traderVinu,
        sessionKeyVinu: '0 in cases C and F, ' + meta.traderVinu + ' in case D',
        caseF: 'TieredDiscount2.updateInfo(linkedBalanceFixture, same tiers), sent on the fork from the impersonated owner (deployerEoa); tiers ' + meta.tierThresholds + ' / ' + meta.tierDiscounts,
        vinuBalanceSlot: meta.vinuBalanceSlot,
    },
    delegation: {
        codeAfterDelegate: meta.codeAfterDelegate,
        isDelegationIndicator: meta.codeAfterDelegate.toLowerCase() === delegation,
        codeAfterRevoke: meta.codeAfterRevoke,
    },
    cases,
}
fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n')
