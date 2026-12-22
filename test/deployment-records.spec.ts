// Every address in the published deployment records and docs must be a valid EIP-55
// checksum, so a consumer that runs `getAddress` (ethers, viem) on a copied value never
// throws. See VinuChain/VinuSwap-Backend#37 (BTC@VinuChain was mis-cased).
import fs from 'fs'
import path from 'path'
import { expect } from 'chai'
import { utils } from 'ethers'

const ROOT = path.resolve(__dirname, '..')
const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g

function files(dir: string, ext: string[]): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return files(full, ext)
        return ext.includes(path.extname(entry.name)) ? [full] : []
    })
}

describe('deployment records', () => {
    const records = files(path.join(ROOT, 'docs'), ['.json', '.md'])

    it('lists the deployment records', () => {
        expect(records.map((f) => path.relative(ROOT, f).replace(/\\/g, '/'))).to.include(
            'docs/deployments/vinuchain-207.json'
        )
    })

    it('uses only EIP-55 checksummed or all-lowercase addresses', () => {
        const bad: string[] = []
        for (const file of records) {
            const text = fs.readFileSync(file, 'utf8')
            for (const address of text.match(ADDRESS) || []) {
                const lower = address.slice(2) === address.slice(2).toLowerCase()
                if (!lower && utils.getAddress(address.toLowerCase()) !== address) {
                    bad.push(`${path.relative(ROOT, file)}: ${address} (expected ${utils.getAddress(address.toLowerCase())})`)
                }
            }
        }
        expect(bad).to.deep.equal([])
    })

    it('checksums every address in docs/deployments exactly', () => {
        const bad: string[] = []
        for (const file of files(path.join(ROOT, 'docs', 'deployments'), ['.json'])) {
            for (const address of fs.readFileSync(file, 'utf8').match(ADDRESS) || []) {
                if (utils.getAddress(address.toLowerCase()) !== address) bad.push(`${path.relative(ROOT, file)}: ${address}`)
            }
        }
        expect(bad).to.deep.equal([])
    })
})
