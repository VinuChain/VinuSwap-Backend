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

// Every string in a JSON document, with its path (e.g. `tokens[4].address`).
function strings(value: unknown, at = ''): [string, string][] {
    if (typeof value === 'string') return [[at, value]]
    if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, `${at}[${i}]`))
    if (value && typeof value === 'object') {
        return Object.entries(value).flatMap(([k, v]) => strings(v, at ? `${at}.${k}` : k))
    }
    return []
}

describe('deployment records', () => {
    const docs = files(path.join(ROOT, 'docs'), ['.json', '.md'])
    const records = files(path.join(ROOT, 'docs', 'deployments'), ['.json'])

    it('lists the deployment records', () => {
        expect(records.map(rel)).to.include('docs/deployments/vinuchain-207.json')
    })

    it('makes every 0x value in docs/deployments an exact checksummed address or a 32-byte hash', () => {
        const bad: string[] = []
        for (const file of records) {
            for (const [at, value] of strings(JSON.parse(fs.readFileSync(file, 'utf8')))) {
                if (!/^0x/i.test(value) && !isAddressKey(at)) continue
                if (HASH.test(value)) continue
                let expected: string | undefined
                try {
                    expected = utils.getAddress(value)
                } catch (e) {
                    expected = undefined
                }
                // getAddress accepts all-lowercase; the records must be checksummed exactly.
                if (expected === undefined || expected !== value || !value.startsWith('0x')) {
                    bad.push(`${rel(file)} ${at}: ${value}`)
                }
            }
        }
        expect(bad).to.deep.equal([])
    })

    it('uses only EIP-55 checksummed or all-lowercase addresses in docs/', () => {
        const bad: string[] = []
        for (const file of docs) {
            for (const address of fs.readFileSync(file, 'utf8').match(ADDRESS) || []) {
                const lower = address.slice(2) === address.slice(2).toLowerCase()
                if (!lower && checksum(address) !== address) {
                    bad.push(`${rel(file)}: ${address} (expected ${checksum(address)})`)
                }
            }
        }
        expect(bad).to.deep.equal([])
    })

    it('has no address-length near misses in docs/', () => {
        const bad: string[] = []
        for (const file of docs) {
            for (const value of fs.readFileSync(file, 'utf8').match(NEAR_MISS) || []) {
                if (value.length !== 42 || !value.startsWith('0x')) bad.push(`${rel(file)}: ${value}`)
            }
        }
        expect(bad).to.deep.equal([])
    })
})
