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
// an address belongs is checked rather than descended into. The one exception is a described
// address such as `owner: { address, type, owns }`, which is descended so `owner.address` is checked.
const isDescribedAddress = (value: unknown) =>
    !!value && typeof value === 'object' && !Array.isArray(value) && 'address' in value
function leaves(value: unknown, at = ''): [string, unknown][] {
    if (at && isAddressKey(at) && !isDescribedAddress(value)) return [[at, value]]
    if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, `${at}[${i}]`))
    if (value && typeof value === 'object') {
        return Object.entries(value).flatMap(([k, v]) => leaves(v, at ? `${at}.${k}` : k))
    }
    return [[at, value]]
}

// Every string value in a JSON document, decoded (so `0\u0078...` is seen as `0x...`).
function strings(value: unknown): string[] {
    if (typeof value === 'string') return [value]
    if (value && typeof value === 'object') return Object.values(value).flatMap(strings)
    return []
}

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
    // An entry's explorer link is exactly `<record explorer>/address/<its address>`.
    for (const [at, entry] of objects(record)) {
        if (!('explorer' in entry)) continue
        const expected = `${record.explorer}/address/${entry.address}`
        if (entry.explorer !== expected) bad.push(`${at}.explorer: ${JSON.stringify(entry.explorer)} (expected ${expected})`)
    }
    // Addresses embedded in longer strings (explorer URLs, notes) must be exact too, both as
    // written and as decoded (a JSON escape such as `0\u0078` cannot hide one).
    const embedded = new Set([...(text.match(ADDRESS) || []), ...strings(record).flatMap((v) => v.match(ADDRESS) || [])])
    for (const address of embedded) {
        if (!isChecksummed(address)) bad.push(`embedded ${address}`)
    }
    return bad
}

/** Mis-cased addresses in docs text: each must be a checksum or all-lowercase. */
export function docTextProblems(text: string): string[] {
    return (text.match(ADDRESS) || [])
        .filter((a) => a.slice(2) !== a.slice(2).toLowerCase() && checksum(a) !== a)
        .map((a) => `${a} (expected ${checksum(a)})`)
}

/** Address-length near misses in docs text. */
export function nearMisses(text: string): string[] {
    return (text.match(NEAR_MISS) || []).filter((v) => v.length !== 42 || !v.startsWith('0x'))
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

    it('uses only EIP-55 checksummed or all-lowercase addresses in docs/', () => {
        const bad = docs.flatMap((f) => docTextProblems(fs.readFileSync(f, 'utf8')).map((p) => `${rel(f)}: ${p}`))
        expect(bad).to.deep.equal([])
    })

    it('has no address-length near misses in docs/', () => {
        const bad = docs.flatMap((f) => nearMisses(fs.readFileSync(f, 'utf8')).map((p) => `${rel(f)}: ${p}`))
        expect(bad).to.deep.equal([])
    })
})

// Fixed cases, so a change to the checks that would let these through fails the suite
// even when the real docs happen to be clean.
describe('deployment record checks (fixtures)', () => {
    const record = (address: unknown, explorer = `https://vinuexplorer.org/address/${BTC}`) =>
        JSON.stringify({
            explorer: 'https://vinuexplorer.org',
            deployer: BTC,
            deployTx: '0x' + 'ab'.repeat(32),
            tokens: [{ symbol: 'BTC', address }],
            contracts: [{ address: BTC, explorer }],
        })

    it('accepts a clean record', () => {
        expect(recordProblems(record(BTC))).to.deep.equal([])
        expect(recordProblems(record({ address: BTC, type: 'EOA (code size 0)', owns: ['Controller'] }))).to.deep.equal([])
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
        ]
        for (const value of cases) expect(recordProblems(record(value)), String(value)).to.have.length.greaterThan(0)
    })

    it('rejects a lowercase or mis-cased address embedded in a longer string', () => {
        expect(recordProblems(record(BTC, `https://vinuexplorer.org/address/${BTC.toLowerCase()}`))).to.not.deep.equal([])
        expect(recordProblems(record(BTC, `https://vinuexplorer.org/address/${BTC_OLD}`))).to.not.deep.equal([])
        // The same lowercase address hidden behind a JSON escape (Codex): only the decoded
        // value shows it, so the embedded check must read decoded strings.
        const escaped = JSON.stringify({ note: `see ${BTC.toLowerCase()}` }).replace('0x', '0\\u0078')
        expect(escaped).to.not.match(ADDRESS)
        expect(recordProblems(escaped)).to.deep.equal([`embedded ${BTC.toLowerCase()}`])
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
    })

    it('flags mis-cased addresses in docs text, allowing all-lowercase and longer identifiers', () => {
        expect(docTextProblems(`BTC is \`${BTC_OLD}\`.`)).to.have.length(1)
        expect(docTextProblems(`BTC is \`${BTC}\` or ${BTC.toLowerCase()}.`)).to.deep.equal([])
        expect(docTextProblems(`slug${BTC_OLD} and ${BTC_OLD}xyz`)).to.deep.equal([])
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
