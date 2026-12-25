// Reproduce deployed runtime bytecode from git history, and write the
// solc standard-JSON inputs an explorer needs for verification. Read-only on
// chain (eth_getCode, eth_getTransactionByHash). Nothing is submitted anywhere.
//
//   npx ts-node --transpile-only scripts/owner-actions/reproduce.ts
//
// Needs solc 0.7.6 (the hardhat cache copy is used; override with SOLC=<path>)
// and node_modules matching the lockfile at the candidate commit
// (@openzeppelin/contracts 3.4.2, @uniswap/v3-core 1.0.1, @uniswap/lib 4.0.1-alpha,
// base64-sol 1.1.0 at every commit checked).
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ethers } from 'ethers'
import { assertChain, provider, writeJson } from './lib'

const ROOT = path.resolve(__dirname, '..', '..')
// Hardhat's compiler cache, per platform (override with SOLC=<path to a solc 0.7.6 binary>)
const HARDHAT_CACHE = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'hardhat-nodejs', 'Cache')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches', 'hardhat-nodejs')
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'hardhat-nodejs')
const SOLC_BUILD = process.platform === 'win32' ? ['windows-amd64', 'solc-windows-amd64-v0.7.6+commit.7338295f.exe']
    : process.platform === 'darwin' ? ['macosx-amd64', 'solc-macosx-amd64-v0.7.6+commit.7338295f']
    : ['linux-amd64', 'solc-linux-amd64-v0.7.6+commit.7338295f']
const SOLC = process.env.SOLC || path.join(HARDHAT_CACHE, 'compilers-v2', ...SOLC_BUILD)
const RUNS1 = new Set(['contracts/periphery/NonfungiblePositionManager.sol', 'contracts/core/VinuSwapFactory.sol', 'contracts/extra/PoolInitHelper.sol'])

type Patch = { file: string; from: RegExp; to: string; why: string }
type Target = {
    name: string; address: string; deployTx: string; source: string; contract: string;
    commits: string[]; patches?: Patch[]; libraries?: Record<string, Record<string, string>>
    /** periphery that embeds PoolAddress.POOL_INIT_CODE_HASH: read the value the live code embeds and patch it in */
    autoInitHash?: boolean
}
// A build-environment variant: where npm packages are read from, and an optional
// whole-file transform (e.g. line endings). Tried in order; the first exact match wins.
// `linkedLater` leaves `settings.libraries` out of the input, as a deploy script does when it links the library itself:
// the setting is part of the metadata. It applies only to targets that have libraries.
type Variant = { name: string; deps?: Record<string, string>; transform?: (p: string, c: string) => string; evmVersion?: string; linkedLater?: boolean }
const PKGS = process.env.ALT_PKGS_DIR // directory holding npm-pack'ed alternates, see verification.md
// git stores every contract source with LF. A Windows checkout with core.autocrlf=true gives the compiler CRLF, which changes only the metadata.
const crlf = (p: string, c: string) => (p.startsWith('contracts/') ? c.replace(/\r?\n/g, '\r\n') : c)
const BASE_VARIANTS: Variant[] = [
    { name: 'lockfile node_modules, sources as committed (LF)' },
    { name: 'contracts/ with CRLF line endings', transform: crlf },
    // the tree the December 2024 Quoter and position descriptor were built from
    { name: 'IVinuSwapPool.sol with CRLF line endings, the rest as committed', transform: (p, c) => (p === 'contracts/core/interfaces/IVinuSwapPool.sol' ? crlf(p, c) : c) },
    // solc 0.7.6 defaults to istanbul, which the variants above use
    { name: 'evmVersion petersburg', evmVersion: 'petersburg' },
    { name: 'evmVersion berlin', evmVersion: 'berlin' },
    ...(PKGS ? [
        { name: '@openzeppelin/contracts 3.4.2-solc-0.7', deps: { '@openzeppelin/contracts': path.join(PKGS, 'openzeppelin-contracts-3.4.2-solc-0.7', 'package') } },
        { name: '@openzeppelin/contracts 3.4.1-solc-0.7-2', deps: { '@openzeppelin/contracts': path.join(PKGS, 'openzeppelin-contracts-3.4.1-solc-0.7-2', 'package') } },
        { name: '@openzeppelin/contracts 3.4.0-solc-0.7', deps: { '@openzeppelin/contracts': path.join(PKGS, 'openzeppelin-contracts-3.4.0-solc-0.7', 'package') } },
    ] : []),
]
const VARIANTS: Variant[] = BASE_VARIANTS.flatMap(v => [v, { ...v, name: `${v.name}, library linked after the build`, linkedLater: true }])

const initHashPatch = (hash: string): Patch => ({
    file: 'contracts/periphery/libraries/PoolAddress.sol',
    from: /(POOL_INIT_CODE_HASH = )0x[0-9a-fA-F]{64}/,
    to: `$1${hash}`,
    why: `POOL_INIT_CODE_HASH set to ${hash} (the value the deployed bytecode embeds; never committed)`,
})

// Candidate commits: the last commit touching the contract before its deploy date first.
const CUR = ['cfba163', 'e03ca9b', '468eca2', '4f0d554']
const LEG = ['d6e3f1e', 'bfeac98', 'a3fcb0a']
const TARGETS: Target[] = [
    // current generation, deployed 2024-12-05
    { name: 'Controller', address: '0x47fF80713b1d66DdA47237AB374F3080E2075528', deployTx: '0x0398855d8886b31d9551c50895bd4f23fd752c7ec150311531a1c38f547e3050', source: 'contracts/periphery/Controller.sol', contract: 'Controller', commits: CUR },
    { name: 'VinuSwapFactory', address: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe', deployTx: '0xf44934a80bae43829b26dedacac0dcadbd6763f34c63b86f2c5aef2d78e17d8a', source: 'contracts/core/VinuSwapFactory.sol', contract: 'VinuSwapFactory', commits: CUR },
    { name: 'SwapRouter', address: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad', deployTx: '0x57338d00d75287d0d24129103f0c9cd7be48953a223c9748edb6334950aab21c', source: 'contracts/periphery/SwapRouter.sol', contract: 'SwapRouter', commits: CUR, autoInitHash: true },
    { name: 'NFTDescriptor (library)', address: '0x5F8B62BB7C255196bF58CabD62B7b37B0C1c20d1', deployTx: '0xf6de1055ef73e8ffd2b08c314a35baa8a218f6d61c299693cdd37e655c99852b', source: 'contracts/periphery/libraries/NFTDescriptor.sol', contract: 'NFTDescriptor', commits: CUR },
    { name: 'NonfungibleTokenPositionDescriptor', address: '0xCA04dFDEE5778f6c23a7BdBa46A8D95F5094e4B5', deployTx: '0xe7105d7333794c446ad2b9223611c55dcf15943a081cdf4db6566ca5b4f014c7', source: 'contracts/periphery/NonfungibleTokenPositionDescriptor.sol', contract: 'NonfungibleTokenPositionDescriptor', commits: CUR, autoInitHash: true, libraries: { 'contracts/periphery/libraries/NFTDescriptor.sol': { NFTDescriptor: '0x5F8B62BB7C255196bF58CabD62B7b37B0C1c20d1' } } },
    { name: 'NonfungiblePositionManager', address: '0xF699ec0764741f66F81068665eFFAeefA3c6037a', deployTx: '0xd4548c9738fe0e4edb8f4e2e59f1925fba0abd84b137fbd0fe991a85000e5779', source: 'contracts/periphery/NonfungiblePositionManager.sol', contract: 'NonfungiblePositionManager', commits: CUR, autoInitHash: true },
    { name: 'TieredDiscount #2 (unreferenced)', address: '0xE86FA507cb7E4E16DA7377baf70845D0016F65E3', deployTx: '0x5ef9bc78909b599d237303441bdf88eda82b122f3f15e99186bef75c8a043721', source: 'contracts/periphery/TieredDiscount.sol', contract: 'TieredDiscount', commits: CUR },
    { name: 'NoDiscount', address: '0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be', deployTx: '0x39677e1303eeeeedb950e5221fcebe7c826b975c8a428bf8f63f5ecb58b68eba', source: 'contracts/periphery/NoDiscount.sol', contract: 'NoDiscount', commits: CUR },
    { name: 'OverridableFeeManager', address: '0xA15770c5692646667c195446996e1fE9D210374c', deployTx: '0xad48d12adeb0b8ace1d035eec81a2b0657f8284054ba9303233ec3c3d16b39d8', source: 'contracts/periphery/OverridableFeeManager.sol', contract: 'OverridableFeeManager', commits: CUR },
    { name: 'VinuSwapQuoter', address: '0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C', deployTx: '0x927715595a2ec0d98e17c9bbc129e5154f4d5917afd1a91983c94b785c991983', source: 'contracts/periphery/VinuSwapQuoter.sol', contract: 'VinuSwapQuoter', commits: CUR, autoInitHash: true },
    // legacy generation 1, deployed 2024-06-28
    { name: 'Legacy-1 SwapRouter', address: '0xdd9fE9159221f02FE24d0D325D865220714E19f9', deployTx: '0x28eb419c090d764761ae6c4126728041882b9eb643c36b8629ec7187d5dc554a', source: 'contracts/periphery/SwapRouter.sol', contract: 'SwapRouter', commits: LEG, autoInitHash: true },
    { name: 'Legacy-1 NFTDescriptor (library)', address: '0x017866C5d015a3dA4E997940E6B20c32B66F9eD7', deployTx: '0x2859472a7970dfa72871b66f64d7262a6623ef717460800a8aa942d1d26f7cd0', source: 'contracts/periphery/libraries/NFTDescriptor.sol', contract: 'NFTDescriptor', commits: LEG },
    { name: 'Legacy-1 NonfungibleTokenPositionDescriptor', address: '0x749a4ae26eA2B656321fE299c87f94Fa25703741', deployTx: '0x0c2972c5fd94096b972b3431304785cde088ffd76177f81619499e30593b8a27', source: 'contracts/periphery/NonfungibleTokenPositionDescriptor.sol', contract: 'NonfungibleTokenPositionDescriptor', commits: LEG, autoInitHash: true, libraries: { 'contracts/periphery/libraries/NFTDescriptor.sol': { NFTDescriptor: '0x017866C5d015a3dA4E997940E6B20c32B66F9eD7' } } },
    { name: 'Legacy-1 NonfungiblePositionManager', address: '0xdF6894C78D729A8cFa09574A41f5F0835629B33c', deployTx: '0x73f3b85d9ab4aa8e272b40845ab1fcd19f1c2e97fb666f6b11b332f9503617bf', source: 'contracts/periphery/NonfungiblePositionManager.sol', contract: 'NonfungiblePositionManager', commits: LEG, autoInitHash: true },
    { name: 'Legacy-1 VinuSwapQuoter', address: '0x6767A6c094C66Aab096e4f2E0d6ab9592458eC79', deployTx: '0x1bc6690c124eafc7ce3c8571c0c8ef1dfe936fd171be5423333a20cc7d3da81c', source: 'contracts/periphery/VinuSwapQuoter.sol', contract: 'VinuSwapQuoter', commits: LEG, autoInitHash: true },
    // legacy generation 2, deployed 2024-09-04
    { name: 'Legacy-2 VinuSwapFactory', address: '0x9070A6cf592C2602A5d1DA35fc656577f42454C5', deployTx: '0xa674dbd308445bccde02e00b67968c84945ebe077a8d886057086276f7684747', source: 'contracts/core/VinuSwapFactory.sol', contract: 'VinuSwapFactory', commits: LEG },
    { name: 'Legacy-2 SwapRouter', address: '0xadcc675ed0D1848B0809Ffd30dEb69A7cA758260', deployTx: '0x9539d1c54222a7ba352550ad911842694bd565b90c5b3a4d04110bdab01435b0', source: 'contracts/periphery/SwapRouter.sol', contract: 'SwapRouter', commits: LEG, autoInitHash: true },
    { name: 'Legacy-2 NonfungiblePositionManager', address: '0xa2Bb7D3ccc2E0C8827cf5f5225FB5474d99ADa2A', deployTx: '0x1915a5157598d4ebf5ffc7a6f549e48179537261c9f6fcb654c75e7bc85b04a6', source: 'contracts/periphery/NonfungiblePositionManager.sol', contract: 'NonfungiblePositionManager', commits: LEG, autoInitHash: true },
    { name: 'Legacy-2 VinuSwapQuoter', address: '0x6998580Bf1979Cb4eD881a93678B97717d54cA51', deployTx: '0x01fd66948d8030d4d61ac5753ed6718277fcca775ea2a29e42b69e53fdde94ec', source: 'contracts/periphery/VinuSwapQuoter.sol', contract: 'VinuSwapQuoter', commits: LEG, autoInitHash: true },
    // legacy generation 1 (shared TieredDiscount and the Controller that owns both legacy factories)
    { name: 'TieredDiscount #1 (legacy pools)', address: '0x58818859dD0179498c530f549270F40fEB48579E', deployTx: '0x08c7c1e519173c6da992c1cdcd1bc8be28b2ebace1e8307f28d83435122707fd', source: 'contracts/periphery/TieredDiscount.sol', contract: 'TieredDiscount', commits: LEG },
    { name: 'Legacy Controller', address: '0x4bC45A5db58d4535FaF668F392035407d2a14E76', deployTx: '0x78347d63840f9c33e143a6964c7e13581d5892b665cbcf822fc2ccb6291014b5', source: 'contracts/periphery/Controller.sol', contract: 'Controller', commits: LEG },
    { name: 'Legacy VinuSwapFactory 1', address: '0x822F75e07E54C7168C7b962fC5155c77A91b5939', deployTx: '0x6aedac021b5e6d7ee40fb54252cc11774aee2c7e6394a6860e9306665ad968cd', source: 'contracts/core/VinuSwapFactory.sol', contract: 'VinuSwapFactory', commits: LEG },
]

const git = (args: string[]) => execFileSync('git', args, { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString()
const fullSha = (c: string) => git(['rev-parse', c]).trim()

function loadSources(commit: string, entry: string, patches: Patch[] = [], variant: Variant = VARIANTS[0]) {
    const sources: Record<string, { content: string }> = {}
    const applied: string[] = []
    const read = (p: string) => {
        const t = variant.transform || ((_: string, c: string) => c)
        if (p.startsWith('contracts/')) return t(p, git(['show', `${commit}:${p}`]))
        for (const [pkg, dir] of Object.entries(variant.deps || {})) if (p.startsWith(pkg + '/')) return t(p, fs.readFileSync(path.join(dir, p.slice(pkg.length + 1)), 'utf8'))
        return t(p, fs.readFileSync(path.join(ROOT, 'node_modules', p), 'utf8'))
    }
    const visit = (p: string) => {
        if (sources[p]) return
        let content = read(p)
        for (const patch of patches.filter(x => x.file === p)) {
            const next = content.replace(patch.from, patch.to)
            if (next !== content) applied.push(patch.why)
            content = next
        }
        sources[p] = { content }
        const re = /import\s+(?:[^'";]*?from\s+)?['"]([^'"]+)['"]\s*;/g
        let m: RegExpExecArray | null
        while ((m = re.exec(content))) {
            const imp = m[1]
            visit(imp.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(p), imp)) : imp)
        }
    }
    visit(entry)
    return { sources, applied }
}

const INPUT_DIR = 'cache/owner-actions/verification'

function standardInput(sources: Record<string, { content: string }>, entry: string, libraries?: Target['libraries'], evmVersion?: string) {
    return {
        language: 'Solidity',
        sources,
        settings: {
            optimizer: { enabled: true, runs: RUNS1.has(entry) ? 1 : 200, details: { yul: false } },
            outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences', 'evm.deployedBytecode.linkReferences', 'metadata'] } },
            ...(libraries ? { libraries } : {}),
            ...(evmVersion ? { evmVersion } : {}),
        },
    }
}

// Several commits often give the same input. One target's results are kept, then dropped.
const compiled = new Map<string, any>()
function compile(input: any) {
    const key = JSON.stringify(input)
    const out = compiled.get(key) || JSON.parse(execFileSync(SOLC, ['--standard-json'], { input: key, maxBuffer: 512 * 1024 * 1024 }).toString())
    compiled.set(key, out)
    const errors = (out.errors || []).filter((e: any) => e.severity === 'error')
    if (errors.length) throw new Error(errors.map((e: any) => e.formattedMessage).join('\n'))
    return out
}

function splitMetadata(hex: string) {
    const b = Buffer.from(hex.replace(/^0x/, ''), 'hex')
    const len = b.readUInt16BE(b.length - 2)
    return { code: b.slice(0, b.length - 2 - len), meta: b.slice(b.length - 2 - len) }
}

function compare(onchain: string, compiled: string, immutables: Record<string, { start: number; length: number }[]>) {
    const live = Buffer.from(onchain.slice(2), 'hex')
    const built = Buffer.from(compiled, 'hex')
    // fill immutable slots from the live code (they are constructor-set values)
    const masked = Buffer.from(built)
    // a deployed library starts with PUSH20 <its own address> (call protection), zeroes in the build
    if (built[0] === 0x73 && live[0] === 0x73 && built.slice(1, 21).equals(Buffer.alloc(20))) live.copy(masked, 1, 1, 21)
    const immutableValues: any[] = []
    for (const [id, refs] of Object.entries(immutables || {})) {
        for (const r of refs) {
            live.copy(masked, r.start, r.start, r.start + r.length)
            immutableValues.push({ astId: id, start: r.start, value: '0x' + live.slice(r.start, r.start + r.length).toString('hex') })
        }
    }
    const L = splitMetadata('0x' + live.toString('hex'))
    const B = splitMetadata('0x' + masked.toString('hex'))
    const diffs: [number, number][] = []
    const n = Math.max(L.code.length, B.code.length)
    for (let i = 0; i < n; i++) {
        if (L.code[i] !== B.code[i]) {
            const last = diffs[diffs.length - 1]
            if (last && last[1] === i - 1) last[1] = i
            else diffs.push([i, i])
        }
    }
    const differingBytes = diffs.reduce((a, [s, e]) => a + e - s + 1, 0)
    return {
        sizeLive: live.length, sizeBuilt: built.length,
        executableMatch: L.code.length === B.code.length && differingBytes === 0,
        metadataMatch: L.meta.equals(B.meta),
        differingBytes, diffRanges: diffs.slice(0, 40),
        liveMetadata: '0x' + L.meta.toString('hex'), builtMetadata: '0x' + B.meta.toString('hex'),
        immutableValues,
    }
}

async function main() {
    await assertChain()
    if (!fs.existsSync(SOLC)) throw new Error(`solc 0.7.6 not found at ${SOLC} (set SOLC=)`)
    const results: any[] = []
    for (const t of TARGETS) {
        const live = await provider.send('eth_getCode', [t.address, 'latest'])
        const tx = await provider.send('eth_getTransactionByHash', [t.deployTx])
        let best: any = null
        const attempts: any[] = []
        compiled.clear()
        const combos = VARIANTS.filter(v => !v.linkedLater || t.libraries).flatMap(v => t.commits.map(commit => ({ commit, v })))
        for (const { commit, v } of combos) {
            let patches = t.patches || []
            if (t.autoInitHash) {
                // compile once as committed, locate the committed constant in the runtime, read the live value there
                const committed = (git(['show', `${commit}:contracts/periphery/libraries/PoolAddress.sol`]).match(/POOL_INIT_CODE_HASH = (0x[0-9a-fA-F]{64})/) || [])[1]
                let probe = ''
                try {
                    probe = compile(standardInput(loadSources(commit, t.source, [], v).sources, t.source, v.linkedLater ? undefined : t.libraries, v.evmVersion)).contracts[t.source][t.contract].evm.deployedBytecode.object
                } catch (e: any) {
                    attempts.push({ commit, variant: v.name, error: String(e.message).slice(0, 400) })
                    continue
                }
                const at = committed ? probe.indexOf(committed.slice(2).toLowerCase()) : -1
                if (at >= 0) patches = [...patches, initHashPatch('0x' + live.slice(2 + at, 2 + at + 64))]
            }
            const { sources, applied } = loadSources(commit, t.source, patches, v)
            const input = standardInput(sources, t.source, v.linkedLater ? undefined : t.libraries, v.evmVersion)
            let out
            try {
                out = compile(input)
            } catch (e: any) {
                attempts.push({ commit, variant: v.name, error: String(e.message).slice(0, 400) })
                continue
            }
            const c = out.contracts[t.source][t.contract]
            // a build with `linkedLater` still has placeholders where the library's address goes
            const link = (hex: string) => {
                for (const [, libs] of Object.entries(t.libraries || {})) for (const [, addr] of Object.entries(libs)) hex = hex.replace(/__\$[0-9a-f]{34}\$__/g, addr.slice(2).toLowerCase())
                return hex
            }
            const cmp = compare(live, link(c.evm.deployedBytecode.object), c.evm.deployedBytecode.immutableReferences)
            // constructor args = creation tx input minus compiled creation code
            const creation = link(c.evm.bytecode.object)
            const txInput = (tx.input as string).slice(2)
            // Compare the creation code with every CBOR metadata block masked (contracts that embed other
            // contracts' creation code carry one block per embedded contract, not only at the end).
            const maskMeta = (hex: string, ranges: [number, number][]) => ranges.reduce((h, [a, b]) => h.slice(0, a) + '0'.repeat(b - a) + h.slice(b), hex)
            const metaRanges: [number, number][] = [...creation.matchAll(/a264697066735822[0-9a-f]{68}64736f6c6343[0-9a-f]{6}0033/g)].map(m => [m.index!, m.index! + m[0].length])
            const creationMatchesPrefix = maskMeta(txInput.slice(0, creation.length), metaRanges) === maskMeta(creation, metaRanges)
            const constructorArgs = txInput.length >= creation.length ? '0x' + txInput.slice(creation.length) : null
            const attempt = { commit, commitSha: fullSha(commit), variant: v.name, patchesApplied: applied, ...cmp, creationCodePrefixMatches: creationMatchesPrefix, constructorArgs }
            attempts.push({ commit, variant: v.name, executableMatch: cmp.executableMatch, metadataMatch: cmp.metadataMatch, differingBytes: cmp.differingBytes })
            // two unrelated 32-byte hashes can share a byte by chance, so count differing bytes in steps of 32: a tie keeps the first variant
            const score = (a: any) => (a.executableMatch ? 2 : 0) + (a.metadataMatch ? 1 : 0) - Math.ceil(a.differingBytes / 32) / 1e6
            if (!best || score(attempt) > score(best)) best = { ...attempt, input }
            if (cmp.executableMatch && cmp.metadataMatch) break
        }
        const verdict = !best ? 'no-compile' : best.executableMatch && best.metadataMatch ? 'exact' : best.executableMatch ? 'partial (executable identical, metadata hash differs)' : 'mismatch'
        // Inputs go to the gitignored cache, not docs/: they are verbatim compiler input, and older
        // sources carry a lowercase address in a comment that the docs address guard rejects. They are
        // written only where the executable reproduces (exact or partial); a mismatch input would fail
        // any verifier. results.json pins each input's keccak, so a regenerated file can be checked.
        const file = `${INPUT_DIR}/${t.address}-${t.contract}.standard-input.json`
        const usable = !!best && best.executableMatch
        let standardInputKeccak: string | null = null
        if (usable) {
            writeJson(file, best.input)
            standardInputKeccak = ethers.utils.keccak256(fs.readFileSync(path.join(ROOT, file)))
        } else if (fs.existsSync(path.join(ROOT, file))) fs.unlinkSync(path.join(ROOT, file))
        const { input, ...rest } = best || {}
        results.push({ name: t.name, address: t.address, source: t.source, contract: t.contract, verdict, standardInput: usable ? file : null, standardInputKeccak, compiler: 'v0.7.6+commit.7338295f', ...rest, attempts })
        console.log(t.name.padEnd(38), verdict, best ? `${best.commit} [${best.variant}] diff=${best.differingBytes}` : '')
    }
    writeJson('docs/owner-actions/verification/results.json', { generatedBy: 'scripts/owner-actions/reproduce.ts', solc: 'v0.7.6+commit.7338295f', results })
}

main().catch(e => { console.error(e); process.exit(1) })
