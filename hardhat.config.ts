const fs = require("fs")
require("@nomiclabs/hardhat-ethers")
require('solidity-docgen');
import { HardhatUserConfig, subtask } from "hardhat/config";
import { TASK_COMPILE_SOLIDITY_COMPILE_JOBS } from "hardhat/builtin-tasks/task-names";
import "@nomiclabs/hardhat-ethers"
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { tracerRequested } = require("./scripts/tracer-request")
// hardhat-tracer (with its provider start guarded, #72) loads only when the command asks for tracing (--trace, -v
// flags, its tasks: see scripts/tracer-request.js). Loaded, its VM hooks slow every test 2.6-2.9x even when switched
// off (#121), so `npm test` and the CI shards run without it.
if (tracerRequested(process.argv.slice(2))) require("./scripts/hardhat-tracer-guarded")
import "@nomicfoundation/hardhat-toolbox"

import "hardhat-contract-sizer"

// When loaded, hardhat-tracer re-reads every artifact after each compilation job, without waiting for the read. Hardhat compiles
// jobs in parallel (the limit-order build adds one 0.8.26 job per source override), so that read can catch another
// job's artifact half-written and leave the tracer's decoder rejected. Park the decoder while the jobs compile and
// refresh it once, after every artifact is on disk.
subtask(TASK_COMPILE_SOLIDITY_COMPILE_JOBS).setAction(async (args, hre: any, runSuper) => {
    const decoder = hre.tracer?.decoder
    if (!decoder) {
        return runSuper(args)
    }
    hre.tracer.decoder = undefined
    try {
        return await runSuper(args)
    } finally {
        hre.tracer.decoder = decoder
        await decoder.updateArtifacts(hre.artifacts)
        // The decoder only names contracts in traces: a failed refresh must not mask the compile result.
        await decoder.ready.catch((e: Error) => console.warn(`[hardhat-tracer] decoder refresh failed: ${e.message}`))
    }
})

function loadLocalEnv(path: string = ".env") {
    if (!fs.existsSync(path)) {
        return
    }

    for (const line of fs.readFileSync(path, "utf8").split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith("#")) {
            continue
        }

        const separator = trimmed.indexOf("=")
        if (separator === -1) {
            continue
        }

        const key = trimmed.slice(0, separator).trim()
        let value = trimmed.slice(separator + 1).trim()
        if (!key || process.env[key] !== undefined) {
            continue
        }

        if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1)
        }

        process.env[key] = value
    }
}

function normalizePrivateKey(value?: string) {
    if (!value) {
        return undefined
    }

    const trimmed = value.trim()
    if (!trimmed) {
        return undefined
    }

    return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`
}

loadLocalEnv()

// Limit-order settlement (spec docs/limit-orders/limit-order-settlement.md §5.1): Solidity 0.8.26 targeting
// shanghai, because chain 207 rejects BLOBBASEFEE and so must not be targeted as cancun. Only the files under
// contracts/limit-orders and the OpenZeppelin 5.x sources they import (npm alias @openzeppelin/contracts-v5) use
// it, through per-file overrides. It is deliberately not in the compilers list, where Hardhat would move every
// open-pragma source (such as ISwapRouter at >=0.7.5) off its 0.7.6 build.
const LIMIT_ORDER_COMPILER = {
    version: "0.8.26",
    settings: {
        evmVersion: "shanghai",
        optimizer: { enabled: true, runs: 200 },
    },
}

function solidityOverrides(dir: string, sourceName: string): Record<string, typeof LIMIT_ORDER_COMPILER> {
    const overrides: Record<string, typeof LIMIT_ORDER_COMPILER> = {}
    if (!fs.existsSync(dir)) {
        return overrides
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            Object.assign(overrides, solidityOverrides(`${dir}/${entry.name}`, `${sourceName}/${entry.name}`))
        } else if (entry.name.endsWith(".sol")) {
            overrides[`${sourceName}/${entry.name}`] = LIMIT_ORDER_COMPILER
        }
    }
    return overrides
}

function limitOrderOverrides(): Record<string, typeof LIMIT_ORDER_COMPILER> {
    return {
        // Anchored to this file, so the overrides are the same whatever directory Hardhat is run from.
        ...solidityOverrides(`${__dirname}/contracts/limit-orders`, "contracts/limit-orders"),
        ...solidityOverrides(`${__dirname}/node_modules/@openzeppelin/contracts-v5`, "@openzeppelin/contracts-v5"),
    }
}

const vinuOwnerPrivateKey = normalizePrivateKey(
    process.env.VINUSWAP_OWNER_PRIVATE_KEY || process.env.PRIVATE_KEY
)

export default{
    defaultNetwork: "hardhat",
    solidity: {
        compilers: [
            {
                version: "0.7.6",
                sourcesDir: '@uniswap/v3-core/contracts',
                settings: {
                    optimizer: {
                    enabled: true,
                    runs: 200,
                    details: { yul: false },
                    },
                }
            },
            {
                version: "0.4.18",
                sourcesDir: '@uniswap/v3-core/contracts',
                settings: {
                    optimizer: {
                    enabled: true,
                    runs: 200,
                    details: { yul: false },
                    },
                }
            }
        ],
        overrides: {
            "contracts/periphery/NonfungiblePositionManager.sol": {
                version: "0.7.6",
                settings: {
                    optimizer: {
                    enabled: true,
                    runs: 1,
                    details: { yul: false },
                    },
                }
            },
            "contracts/core/VinuSwapFactory.sol": {
                version: "0.7.6",
                settings: {
                    optimizer: {
                    enabled: true,
                    runs: 1,
                    details: { yul: false },
                    },
                }
            },
            "contracts/extra/PoolInitHelper.sol": {
                version: "0.7.6",
                settings: {
                    optimizer: {
                    enabled: true,
                    runs: 1,
                    details: { yul: false },
                    },
                }
            },
            // Same settings as the factory so the probe hashes the exact pool creation code.
            "contracts/test/PoolInitCodeHashProbe.sol": {
                version: "0.7.6",
                settings: {
                    optimizer: {
                    enabled: true,
                    runs: 1,
                    details: { yul: false },
                    },
                }
            },
            ...limitOrderOverrides()
        }
        
    },
    mocha: {
        // On CI (GitHub Actions sets CI=true) a describe.only / it.only fails the run instead of silently skipping
        // every other test; the CI test shards would otherwise pass with most of their tests unrun. Merged over
        // Hardhat's default Mocha options (the 40 s timeout stays).
        forbidOnly: !!process.env.CI,
        // The CI test shards set TEST_SHARD_TIMES: the same spec output, plus a file listing which test files Mocha
        // loaded and how long each took (.github/scripts/shard-reporter.js, read by .github/scripts/test-shards.js).
        ...(process.env.TEST_SHARD_TIMES ? { reporter: require.resolve('./.github/scripts/shard-reporter.js') } : {}),
    },
    contractSizer: {
        // Run with `npx hardhat size-contracts` on demand instead of every compile.
        runOnCompile: false
    },
    networks: {
        hardhat: {
            // allowUnlimitedContractSize is a per-network option; at config root
            // Hardhat ignores it. The in-network size limit is what matters for
            // local test deployments, so it lives here.
            allowUnlimitedContractSize: true,
            // Generating + funding 2000 signers slows hardhat node startup
            // significantly; 80 covers the SDK suite's unique signer helper. Set
            // HARDHAT_ACCOUNTS_COUNT to override for stress tests.
            accounts: {
                count: parseInt(process.env.HARDHAT_ACCOUNTS_COUNT ?? "80", 10)
            }
        },
        vinu: {
            // Pin the chain ID so a wrong or hijacked RPC URL cannot trick ethers
            // into signing transactions for a different chain (audit L-3).
            chainId: 207,
            url: process.env.VINUSWAP_RPC_URL || "https://rpc.vinuchain.org",
            accounts: vinuOwnerPrivateKey ? [vinuOwnerPrivateKey] : []
        }
    }
}
