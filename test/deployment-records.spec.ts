// Every address in the published deployment records and docs must be a valid EIP-55
// checksum, so a consumer that runs `getAddress` (ethers, viem) on a copied value never
// throws. See VinuChain/VinuSwap-Backend#37 (BTC@VinuChain was mis-cased).
import fs from 'fs'
import path from 'path'
import { expect } from 'chai'
import { utils } from 'ethers'

const ROOT = path.resolve(__dirname, '..')
// A 20-byte hex value standing alone: not part of a longer identifier or hex string.
const ADDRESS = /(?<![0-9A-Za-z_])0x[0-9a-fA-F]{40}(?![0-9A-Za-z_])/g
// A hex value one or two digits off an address (a dropped or doubled digit), unless it is
// an intentionally shortened display such as `0xd74dEe1C...` or `0xd74dEe1C…`. A single
// period (the end of a sentence) does not exempt it.
const NEAR_MISS = /(?<![0-9A-Za-z_])0[xX][0-9a-fA-F]{38,42}(?![0-9A-Za-z_]|\.\.|…)/g
const HASH = /^0x[0-9a-fA-F]{64}$/
// Keys whose value is always an address, so a value that lost its `0x` is still checked.
const ADDRESS_KEYS = new Set(['deployer', 'owner', 'controller', 'feemanager', 'defaultfeemanager', 'token', 'account', 'factoryowner'])
const isAddressKey = (at: string) => {
    const key = (at.split('.').pop() || '').replace(/\[\d+\]$/, '').toLowerCase()
    return key.endsWith('address') || ADDRESS_KEYS.has(key)
}

function files(dir: string, ext: string[]): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return files(full, ext)
        return ext.includes(path.extname(entry.name)) ? [full] : []
    })
}

const rel = (file: string) => path.relative(ROOT, file).replace(/\\/g, '/')
const checksum = (address: string) => utils.getAddress(address.toLowerCase())

// Every leaf value (string, number, boolean or null) in a JSON document, with its path
// (e.g. `tokens[4].address`). An address key's value is returned whole, so a container where
// an address belongs is checked rather than descended into. The one exception is the record's
// described owner, `owner: { address, type, owns }` with a string `address`: it is descended so
// `owner.address` is checked. Any other wrapper (`tokens[i].address: { address }`, or
// `owner: { address: { address } }`) fails whole.
const isDescribedOwner = (at: string, value: unknown) =>
    at === 'owner' &&
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { address?: unknown }).address === 'string'
function leaves(value: unknown, at = ''): [string, unknown][] {
    if (at && isAddressKey(at) && !isDescribedOwner(at, value)) return [[at, value]]
    if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, `${at}[${i}]`))
    if (value && typeof value === 'object') {
        return Object.entries(value).flatMap(([k, v]) => leaves(v, at ? `${at}.${k}` : k))
    }
    return [[at, value]]
}

// Every string literal in a JSON text, decoded (so `0\u0078...` is seen as `0x...`): values and object
// keys, including a duplicate key's shadowed value, which never reaches the parsed document.
const JSON_STRING = /"(?:[^"\\\u0000-\u001f]|\\.)*"/g
function jsonStrings(text: string): string[] {
    return (text.match(JSON_STRING) || []).flatMap((literal) => {
        try {
            return [JSON.parse(literal) as string]
        } catch (e) {
            return []
        }
    })
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value)

// Every object below the root, with its path.
function objects(value: unknown, at = ''): [string, Record<string, unknown>][] {
    if (Array.isArray(value)) return value.flatMap((v, i) => objects(v, `${at}[${i}]`))
    if (!value || typeof value !== 'object') return []
    const own: [string, Record<string, unknown>][] = at ? [[at, value as Record<string, unknown>]] : []
    return own.concat(Object.entries(value).flatMap(([k, v]) => objects(v, at ? `${at}.${k}` : k)))
}

// An exact EIP-55 checksummed address with a lowercase `0x` prefix.
function isChecksummed(value: unknown): boolean {
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) return false
    try {
        return utils.getAddress(value) === value
    } catch (e) {
        return false
    }
}

/** Problems in a deployment record (JSON text): every address must be exact. */
export function recordProblems(text: string): string[] {
    const bad: string[] = []
    const record = JSON.parse(text)
    if (!isPlainObject(record)) return ['the record is not a JSON object']
    // Every list of deployed things is a list of objects, each naming its address (`account` for a
    // payee) (Opus, Terra, Codex). The record's own `contracts[]` and `tokens[]` must be non-empty;
    // the others are checked where present. A contract entry's explorer link is checked below.
    const entryList = (at: string, entries: unknown, key: string, required: boolean) => {
        if (entries === undefined && !required) return
        if (!Array.isArray(entries) || (required && entries.length === 0)) {
            bad.push(`${at}: ${JSON.stringify(entries)} (expected a ${required ? 'non-empty ' : ''}list)`)
            return
        }
        entries.forEach((entry, i) => {
            if (!isPlainObject(entry)) bad.push(`${at}[${i}]: ${JSON.stringify(entry)} (expected an object)`)
            else if (!(key in entry)) bad.push(`${at}[${i}]: no ${key}`)
        })
    }
    entryList('contracts', record.contracts, 'address', true)
    entryList('tokens', record.tokens, 'address', true)
    // A container of such lists, where present, must be an object (Opus, Terra).
    const container = (at: string, value: unknown): Record<string, unknown> => {
        if (value === undefined) return {}
        if (isPlainObject(value)) return value
        bad.push(`${at}: ${JSON.stringify(value)} (expected an object)`)
        return {}
    }
    const pools = container('pools', record.pools)
    entryList('pools.withLiquidity', pools.withLiquidity, 'address', false)
    entryList('pools.documentedZeroLiquidity', pools.documentedZeroLiquidity, 'address', false)
    const state = container('controllerState', record.controllerState)
    entryList('controllerState.payees', state.payees, 'account', false)
    if (record.legacy !== undefined) {
        if (!Array.isArray(record.legacy)) bad.push(`legacy: ${JSON.stringify(record.legacy)} (expected a list)`)
        else
            record.legacy.forEach((generation, g) => {
                if (!isPlainObject(generation)) return bad.push(`legacy[${g}]: ${JSON.stringify(generation)} (expected an object)`)
                entryList(`legacy[${g}].contracts`, generation.contracts, 'address', true)
                entryList(`legacy[${g}].pools`, generation.pools, 'address', false)
            })
    }
    for (const [at, value] of leaves(record)) {
        if (isAddressKey(at)) {
            // An address field holds a checksummed address, whatever else it contains
            // (a hash, another prefix, an empty string or null all fail).
            if (!isChecksummed(value)) bad.push(`${at}: ${JSON.stringify(value)}`)
        } else if (typeof value === 'string' && /^0x/i.test(value) && !HASH.test(value) && !isChecksummed(value)) {
            // Any other 0x value is a 32-byte hash or a checksummed address.
            bad.push(`${at}: ${value}`)
        }
    }
    // An entry's explorer link is exactly `<record explorer>/address/<its address>`. Every entry of
    // the record's own `contracts[]` must have one; any other object with an `explorer` link (none of
    // the archived `legacy[].contracts[]` rows has one) is held to the same form.
    for (const [at, entry] of objects(record)) {
        if (!('explorer' in entry) && !/^contracts\[\d+\]$/.test(at)) continue
        const expected = `${record.explorer}/address/${entry.address}`
        if (entry.explorer !== expected) bad.push(`${at}.explorer: ${JSON.stringify(entry.explorer)} (expected ${expected})`)
    }
    // Addresses embedded in longer strings (explorer URLs, notes) must be exact too. JSON holds a 0x
    // value only inside a string literal, so every literal is read decoded: values and keys, a
    // `0\u0078` escape, and a duplicate key's shadowed value that never reaches the parsed record.
    const embedded = new Set(jsonStrings(text).flatMap((v) => v.match(ADDRESS) || []))
    for (const address of embedded) {
        if (!isChecksummed(address)) bad.push(`embedded ${address}`)
    }
    return bad
}

// The text a scan reads: markdown as written; a JSON file as its decoded string literals (the only
// place valid JSON can hold a 0x value), so an escape neither hides a problem nor invents one.
// docProblems rejects invalid JSON first, so nothing can sit outside a literal.
const scanned = (text: string, json: boolean) => (json ? jsonStrings(text) : [text])

/** Addresses in docs text that are not exact EIP-55 checksums (a lowercase form fails unless it is the checksum). */
export function docTextProblems(text: string, json = false): string[] {
    const found = scanned(text, json).flatMap((t) => t.match(ADDRESS) || [])
    return [...new Set(found)]
        .filter((a) => checksum(a) !== a)
        .map((a) => `${a} (expected ${checksum(a)})`)
}

/** Address-length near misses in docs text. */
export function nearMisses(text: string, json = false): string[] {
    const found = scanned(text, json).flatMap((t) => t.match(NEAR_MISS) || [])
    return [...new Set(found)].filter((v) => v.length !== 42 || !v.startsWith('0x'))
}

/**
 * Every docs problem in one file: JSON files (by extension) must parse and are read decoded;
 * markdown is read as written.
 */
export function docProblems(file: string, text: string): string[] {
    const json = path.extname(file) === '.json'
    if (json) {
        try {
            JSON.parse(text)
        } catch {
            return ['invalid JSON']
        }
    }
    return [...docTextProblems(text, json), ...nearMisses(text, json).map((v) => `near miss ${v}`)]
}

const BTC = '0x69120197b77b51d32fFA5eAfe16b3d78115640c6'
const BTC_OLD = '0x69120197b77b51d32fFA5eAfe16b3D78115640c6'
const D39 = BTC.slice(0, -1)

describe('deployment records', () => {
    const docs = files(path.join(ROOT, 'docs'), ['.json', '.md'])
    const records = files(path.join(ROOT, 'docs', 'deployments'), ['.json'])

    it('lists the deployment records', () => {
        expect(records.map(rel)).to.include('docs/deployments/vinuchain-207.json')
    })

    it('makes every address field and every 0x value in docs/deployments exact', () => {
        const bad = records.flatMap((f) => recordProblems(fs.readFileSync(f, 'utf8')).map((p) => `${rel(f)} ${p}`))
        expect(bad).to.deep.equal([])
    })

    it('uses only exact EIP-55 checksummed addresses, with no address-length near misses, in docs/', () => {
        const bad = docs.flatMap((f) => docProblems(f, fs.readFileSync(f, 'utf8')).map((p) => `${rel(f)}: ${p}`))
        expect(bad).to.deep.equal([])
    })
})

// Fixed cases, so a change to the checks that would let these through fails the suite
// even when the real docs happen to be clean.
describe('deployment record checks (fixtures)', () => {
    const record = (address: unknown, explorer = `https://vinuexplorer.org/address/${BTC}`, owner: unknown = BTC) =>
        JSON.stringify({
            explorer: 'https://vinuexplorer.org',
            deployer: BTC,
            owner,
            deployTx: '0x' + 'ab'.repeat(32),
            tokens: [{ symbol: 'BTC', address }],
            contracts: [{ address: BTC, explorer }],
        })
    // A clean record with `extra` fields added or replaced, for checks of one part.
    const CLEAN = JSON.parse(record(BTC))
    const withRecord = (extra: object) => JSON.stringify({ ...CLEAN, ...extra })

    it('accepts a clean record', () => {
        expect(recordProblems(record(BTC))).to.deep.equal([])
        // The described owner, as in the real record.
        const owner = { address: BTC, type: 'EOA (code size 0)', owns: ['Controller'] }
        expect(recordProblems(record(BTC, undefined, owner))).to.deep.equal([])
    })

    it('rejects any other address wrapper, and a described owner with a bad address (Codex, Terra)', () => {
        for (const owner of [{ address: BTC_OLD, type: 'EOA' }, { address: BTC.toLowerCase() }, { address: { address: BTC } }, { type: 'EOA' }, [BTC]]) {
            expect(recordProblems(record(BTC, undefined, owner)), JSON.stringify(owner)).to.not.deep.equal([])
        }
        // The same shape is not allowed under any other address key.
        expect(recordProblems(record({ address: BTC }))).to.deep.equal([`tokens[0].address: ${JSON.stringify({ address: BTC })}`])
    })

    it('rejects a malformed address field, whatever it holds', () => {
        const cases: unknown[] = [
            BTC_OLD, // wrong checksum (#37)
            BTC.toLowerCase(), // valid for getAddress, but not checksummed
            D39, // 39 digits
            BTC + '6', // 41 digits
            BTC.slice(0, -1) + 'g', // non-hex character
            '0X' + BTC.slice(2), // uppercase prefix
            '0y' + BTC.slice(2), // another prefix
            BTC.slice(2), // no prefix
            '0x' + 'ab'.repeat(32), // a hash in an address field
            '',
            null,
            {}, // containers where an address belongs (Terra)
            [],
            { nested: BTC },
            [BTC],
            { address: BTC_OLD, type: 'EOA' }, // a described address is checked too
            { address: [BTC] },
            { address: { address: BTC } }, // a nested container is not a described address (Terra)
        ]
        for (const value of cases) expect(recordProblems(record(value)), String(value)).to.have.length.greaterThan(0)
    })

    it('rejects a lowercase or mis-cased address embedded in a longer string', () => {
        expect(recordProblems(record(BTC, `https://vinuexplorer.org/address/${BTC.toLowerCase()}`))).to.not.deep.equal([])
        expect(recordProblems(record(BTC, `https://vinuexplorer.org/address/${BTC_OLD}`))).to.not.deep.equal([])
        // The same lowercase address hidden behind a JSON escape (Codex): only the decoded
        // value shows it, so the embedded check must read decoded strings.
        const lower = BTC.toLowerCase()
        const escape = (json: string) => json.split(lower).join('0\\u0078' + lower.slice(2))
        const escaped = escape(withRecord({ note: `see ${lower}` }))
        expect(escaped).to.not.include(lower)
        expect(recordProblems(escaped)).to.deep.equal([`embedded ${lower}`])
        // An address used as an object key, plain or escaped (Terra): the literal scan sees both.
        expect(recordProblems(withRecord({ index: { [lower]: 1 } }))).to.deep.equal([`embedded ${lower}`])
        const escapedKey = escape(withRecord({ index: { [lower]: 1 } }))
        expect(escapedKey).to.not.include(lower)
        expect(recordProblems(escapedKey)).to.deep.equal([`embedded ${lower}`])
        // A duplicate key's first value never reaches the parsed record: the literal scan still
        // reads it (Opus), plain or escaped (Terra, Codex).
        const shadowed = withRecord({}).replace('{', `{"note":"see ${lower}","note":"ok",`)
        expect(JSON.parse(shadowed).note).to.equal('ok')
        expect(recordProblems(shadowed)).to.deep.equal([`embedded ${lower}`])
        // The same shadowed value escaped: neither the raw text nor the parsed record shows it.
        const shadowedEscaped = escape(shadowed)
        expect(shadowedEscaped).to.not.include(lower)
        expect(recordProblems(shadowedEscaped)).to.deep.equal([`embedded ${lower}`])
    })

    it("requires each explorer link to be exactly the record explorer plus the entry's address", () => {
        const OTHER = '0x47fF80713b1d66DdA47237AB374F3080E2075528'
        for (const explorer of [
            `https://vinuexplorer.org/address/${BTC.slice(2)}`, // no 0x
            `https://vinuexplorer.org/address/${BTC.slice(0, -1)}g`, // non-hex character
            `https://vinuexplorer.org/address/${OTHER}`, // another contract's (valid) address
            `https://vinuexplorer.org/tx/${BTC}`, // wrong path
            `https://example.org/address/${BTC}`, // wrong explorer
            null,
        ]) {
            expect(recordProblems(record(BTC, explorer as string)), String(explorer)).to.not.deep.equal([])
        }
        // A contracts[] entry without an explorer link fails too (Terra).
        expect(recordProblems(withRecord({ contracts: [{ address: BTC }] }))).to.have.length(1)
        // An archived legacy row needs none, but one it does carry must be exact.
        const legacy = (extra: object) => withRecord({ legacy: [{ contracts: [{ address: BTC, ...extra }] }] })
        expect(recordProblems(legacy({}))).to.deep.equal([])
        expect(recordProblems(legacy({ explorer: `https://vinuexplorer.org/address/${BTC.slice(2)}` }))).to.have.length(1)
    })

    it('requires non-empty contracts[] and tokens[] lists of objects, each with an address (Opus, Terra)', () => {
        const noAddress = withRecord({ contracts: [{ name: 'X', explorer: 'https://vinuexplorer.org/address/' }] })
        expect(recordProblems(noAddress)).to.include('contracts[0]: no address')
        expect(recordProblems(withRecord({ contracts: [{ name: 'X' }] }))).to.include('contracts[0]: no address')
        expect(recordProblems(withRecord({ tokens: [{ symbol: 'BTC' }] }))).to.deep.equal(['tokens[0]: no address'])
        for (const list of ['contracts', 'tokens']) {
            for (const bad of [[null], [BTC], [[BTC]], [], null, {}, undefined]) {
                expect(recordProblems(withRecord({ [list]: bad })), `${list}: ${JSON.stringify(bad)}`).to.not.deep.equal([])
            }
        }
        // A good entry does not excuse a bad one beside it.
        expect(recordProblems(withRecord({ tokens: [{ symbol: 'BTC', address: BTC }, null] }))).to.deep.equal(['tokens[1]: null (expected an object)'])
        expect(recordProblems('[]')).to.not.deep.equal([])
    })

    it('requires an address on every pool, legacy contract and legacy pool, and an account on every payee (Opus)', () => {
        const pool = { address: BTC, fee: 500 }
        expect(recordProblems(withRecord({ pools: { withLiquidity: [pool], documentedZeroLiquidity: [pool] } }))).to.deep.equal([])
        expect(recordProblems(withRecord({ legacy: [{ contracts: [{ address: BTC }], pools: [pool] }] }))).to.deep.equal([])
        expect(recordProblems(withRecord({ controllerState: { payees: [{ account: BTC, shares: 1 }] } }))).to.deep.equal([])
        const cases: [object, string][] = [
            [{ pools: { withLiquidity: [{ fee: 500 }] } }, 'pools.withLiquidity[0]: no address'],
            [{ pools: { documentedZeroLiquidity: [null] } }, 'pools.documentedZeroLiquidity[0]: null (expected an object)'],
            [{ pools: { withLiquidity: {} } }, 'pools.withLiquidity: {} (expected a list)'],
            [{ legacy: [{ contracts: [{ name: 'X' }] }] }, 'legacy[0].contracts[0]: no address'],
            [{ legacy: [{ contracts: [] }] }, 'legacy[0].contracts: [] (expected a non-empty list)'],
            [{ legacy: [{ contracts: [{ address: BTC }], pools: [{ fee: 500 }] }] }, 'legacy[0].pools[0]: no address'],
            [{ legacy: [null] }, 'legacy[0]: null (expected an object)'],
            [{ legacy: {} }, 'legacy: {} (expected a list)'],
            [{ controllerState: { payees: [{ shares: 1 }] } }, 'controllerState.payees[0]: no account'],
        ]
        for (const [extra, problem] of cases) expect(recordProblems(withRecord(extra)), problem).to.deep.equal([problem])
        // Every list rejects null, string and array entries, and a non-list value (Opus).
        const lists: [string, (v: unknown) => object][] = [
            ['pools.withLiquidity', (v) => ({ pools: { withLiquidity: v } })],
            ['pools.documentedZeroLiquidity', (v) => ({ pools: { documentedZeroLiquidity: v } })],
            ['legacy[0].contracts', (v) => ({ legacy: [{ contracts: v }] })],
            ['legacy[0].pools', (v) => ({ legacy: [{ contracts: [{ address: BTC }], pools: v }] })],
            ['controllerState.payees', (v) => ({ controllerState: { payees: v } })],
        ]
        for (const [at, put] of lists) {
            for (const entry of [null, BTC, [BTC]]) {
                const problem = `${at}[0]: ${JSON.stringify(entry)} (expected an object)`
                expect(recordProblems(withRecord(put([entry]))), problem).to.deep.equal([problem])
            }
            for (const value of [{}, 'x', null]) {
                expect(recordProblems(withRecord(put(value))), `${at}: ${JSON.stringify(value)}`).to.not.deep.equal([])
            }
        }
        // A container of lists, where present, must be an object (Opus, Terra).
        for (const [key, value] of [
            ['pools', [{ withLiquidity: [{ fee: 500 }] }]],
            ['pools', 'x'],
            ['pools', null],
            ['controllerState', 'x'],
            ['controllerState', [{ payees: [{ shares: 1 }] }]],
            ['controllerState', null],
        ] as [string, unknown][]) {
            const problem = `${key}: ${JSON.stringify(value)} (expected an object)`
            expect(recordProblems(withRecord({ [key]: value })), problem).to.deep.equal([problem])
        }
    })

    it('flags mis-cased addresses, and lowercase ones whose checksum has uppercase letters, in docs text, ignoring longer identifiers', () => {
        expect(docTextProblems(`BTC is \`${BTC_OLD}\`.`)).to.have.length(1)
        expect(docTextProblems(`BTC is ${BTC.toLowerCase()}.`)).to.deep.equal([`${BTC.toLowerCase()} (expected ${BTC})`])
        // An address whose EIP-55 checksum is all lowercase is exact as written (Codex, Terra).
        expect(docTextProblems('see 0xde709f2102306220921060314715629080e2fb77.')).to.deep.equal([])
        expect(docTextProblems(`BTC is \`${BTC}\`.`)).to.deep.equal([])
        expect(docTextProblems(`slug${BTC_OLD} and ${BTC_OLD}xyz`)).to.deep.equal([])
        // A JSON doc's escaped key is decoded (Terra); markdown is read as written.
        const json = JSON.stringify({ [BTC.toLowerCase()]: 1 }).replace('0x', '0\\u0078')
        expect(docTextProblems(json)).to.deep.equal([])
        expect(docTextProblems(json, true)).to.deep.equal([`${BTC.toLowerCase()} (expected ${BTC})`])
        // A mis-cased address escaped in a shadowed duplicate-key value (Terra).
        const shadowed = `{"x":"0\\u0078${BTC_OLD.slice(2)}","x":"ok"}`
        expect(JSON.parse(shadowed).x).to.equal('ok')
        expect(docTextProblems(shadowed, true)).to.deep.equal([`${BTC_OLD} (expected ${BTC})`])
    })

    it('reads a JSON doc decoded and markdown as written (Terra, Opus, Codex)', () => {
        // An escaped 39-digit value, and one after an escaped newline (raw `\n0x` reads as an identifier).
        const escaped = `{"note":"see 0\\u0078${D39.slice(2)}"}`
        const newline = `{"note":"see\\n${D39}"}`
        expect(docProblems('docs/a.json', escaped)).to.deep.equal([`near miss ${D39}`])
        expect(docProblems('docs/a.json', newline)).to.deep.equal([`near miss ${D39}`])
        // The correct address with its last digit escaped is not a near miss (Codex).
        expect(docProblems('docs/a.json', `{"note":"${BTC.slice(0, -1)}\\u0036"}`)).to.deep.equal([])
        // A mis-cased address escaped in a JSON doc is flagged.
        expect(docProblems('docs/a.json', `{"x":"0\\u0078${BTC_OLD.slice(2)}"}`)).to.deep.equal([`${BTC_OLD} (expected ${BTC})`])
        // Markdown is read as written: an escape there is just text.
        expect(docProblems('docs/a.md', `see 0\\u0078${BTC_OLD.slice(2)}`)).to.deep.equal([])
        expect(docProblems('docs/a.md', `see ${D39}.`)).to.deep.equal([`near miss ${D39}`])
        // Invalid JSON is a problem in itself: an address outside a string literal (unquoted, in a
        // comment, in an unterminated string or in a literal with an invalid escape) would otherwise go
        // unread (Opus, Codex).
        for (const bad of [
            `{"x": ${BTC_OLD}}`,
            `{"x": 1} // ${BTC_OLD}`,
            `{"x": "${BTC_OLD}`,
            // An invalid escape drops the whole literal from the decoded scan (Codex).
            `{"note":"see \\q ${BTC_OLD}"}`,
        ]) {
            expect(docProblems('docs/a.json', bad)).to.deep.equal(['invalid JSON'])
        }
        // The same text in markdown is read as written.
        expect(docProblems('docs/a.md', `{"x": ${BTC_OLD}}`)).to.deep.equal([`${BTC_OLD} (expected ${BTC})`])
    })

    it('flags near misses, including at the end of a sentence, but not shortened displays', () => {
        for (const text of [`${D39}.`, `${D39}!`, `${D39}, next`, `\`${D39}\``, `${BTC}6.`]) {
            expect(nearMisses(text), text).to.have.length(1)
        }
        for (const text of [`${D39}...`, `${D39}…`, `${BTC}.`, '0xd74dEe1C...', `see ${BTC}`]) {
            expect(nearMisses(text), text).to.deep.equal([])
        }
    })
})

// The record's verification note (VinuChain/VinuSwap-Backend#66): it defers to verification.md, and its read date,
// counts and named contracts agree with the committed explorer snapshot. No doc under docs/ may repeat the retired
// claim in its known phrasings: "no [live|deployed] contract(s) is/are/has been/have been [source-]verified", read
// through Markdown emphasis, links and quotes, and through JSON escapes. The pattern is deliberately narrow, so that
// true statements pass: "no legacy contract is verified", and "no contract is verified with [the] `hardhat verify`".
describe('Deployment record verification note', () => {
    const STALE = /\bno (?:live |deployed )?contracts? (?:is|are|has been|have been) (?:source[- ])?verified\b(?! (?:with|by|through|via|using) (?:the )?hardhat verify\b)/i
    const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8')
    const SNAPSHOT = 'docs/owner-actions/verification/explorer-status.json'
    let record: any
    let note: string
    let status: any

    // Read here, not in the describe body: a record that does not parse fails these tests, not the whole mocha run.
    before(() => {
        record = JSON.parse(read('docs/deployments/vinuchain-207.json'))
        note = record.provenanceMethod
        status = JSON.parse(read(SNAPSHOT))
    })

    it('defers to verification.md, which exists', () => {
        expect(note).to.match(/source of truth is docs\/owner-actions\/verification\.md\./)
        expect(fs.existsSync(path.join(ROOT, 'docs/owner-actions/verification.md'))).to.equal(true)
    })

    it('names the explorer API it read', () => {
        expect(note).to.contain('explorer API (https://mainnet.vinuexplorer.org/api/v2/smart-contracts/<address>)')
    })

    it("names the committed snapshot and the snapshot's read date", () => {
        expect(note).to.contain(`smart-contracts/<address>) on ${status.readAt.slice(0, 10)}, recorded in ${SNAPSHOT},`)
    })

    it('gives counts and contracts that match the committed explorer snapshot and the record', () => {
        const m = note.match(/of the (\d+) distinct contracts in this record (\d+) are fully verified \((.*?)\), (\d+) are partially verified \((.*?)\) and (\d+) have no verified source \((.*?) and the other (\d+) legacy contracts\)/)
        expect(m, 'the counts sentence').to.not.equal(null)
        const [, total, full, fullNames, partial, partialNames, none, noneNamed, otherNone] = m!
        const recorded = [...record.contracts, ...record.legacy.flatMap((g: any) => g.contracts)]
        // The record has two TieredDiscounts and names one "unreferenced": the note must say which is which.
        const label = (name: string, address: string) => {
            if (name !== 'TieredDiscount') return ''
            const unreferenced = recorded.some((c: any) => c.address === address && c.name.includes('unreferenced'))
            return unreferenced ? 'the unreferenced ' : 'the referenced '
        }
        // Each contract as the note writes it: its label, its name without the snapshot's "#2" or "(library)", then its short address.
        const inState = (state: string) =>
            status.contracts
                .filter((c: any) => c.explorer === state)
                .map((c: any) => ({ address: c.address, name: c.name.replace(/( #\d+)?( \(.*\))?$/, '') }))
                .map((c: any) => `${label(c.name, c.address)}${c.name} ${c.address.slice(0, 6)}…${c.address.slice(-4)}`)
        // Every item of the note's list, so that one without an address, or an extra one, fails too.
        const listed = (text: string) => text.split(', ')
        expect(listed(fullNames)).to.have.members(inState('full'))
        expect(listed(partialNames)).to.have.members(inState('partial'))
        expect(listed(noneNamed)).to.have.length(1)
        expect(inState('unverified')).to.include.members(listed(noneNamed))
        expect([full, partial, none, otherNone].map(Number)).to.deep.equal([inState('full').length, inState('partial').length, inState('unverified').length, inState('unverified').length - 1])
        expect(Number(full) + Number(partial) + Number(none), 'the three counts add up').to.equal(Number(total))
        expect([...new Set(recorded.map((c: any) => c.address))]).to.have.members(status.contracts.map((c: any) => c.address))
        expect(Number(total)).to.equal(status.contracts.length)
    })

    // What a reader sees: link text without its target, and no quote marks, emphasis or line breaks.
    const plain = (text: string) =>
        text
            .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
            .replace(/[[\]]/g, '')
            .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
            .replace(/[*_`]/g, '')
            .replace(/\s+/g, ' ')
    // A JSON doc is read string by string, decoded.
    const staleClaim = (file: string, text: string): string | undefined =>
        (file.endsWith('.json') ? jsonStrings(text) : [text]).map((t) => plain(t).match(STALE)?.[0]).find(Boolean)

    it('recognises the retired claim in its known phrasings, and passes true statements', () => {
        for (const text of [
            'no contract is **source-verified**',
            'No live contracts have been verified',
            'no contract has been `source verified`',
            'no live contract is\nsource-verified on the explorer',
            'no contract is [source-verified](verification.md)',
            '[no contract][status] is verified',
            'no contract is [source-verified]',
            'No contract is verified by hardhat or on the explorer',
            '> no contract is\n> source-verified',
        ])
            expect(staleClaim('a.md', text), text).to.not.equal(undefined)
        expect(staleClaim('a.json', '{"note":"No contract is\\nsource-verified"}')).to.not.equal(undefined)
        for (const text of ['no legacy contract is verified', 'No contract is verified with `hardhat verify`; use the explorer.', 'No contract is verified with the `hardhat verify` task.'])
            expect(staleClaim('a.md', text), text).to.equal(undefined)
    })

    it('finds the retired claim in no doc under docs/', () => {
        for (const file of files(path.join(ROOT, 'docs'), ['.md', '.json'])) {
            const hit = staleClaim(file, fs.readFileSync(file, 'utf8'))
            expect(hit, `${rel(file)} says "${hit}": verification status lives in docs/owner-actions/verification.md; point there or reword`).to.equal(undefined)
        }
    })
})
