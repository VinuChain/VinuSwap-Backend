# Local Environment Setup

This guide walks through setting up a local development environment for VinuSwap.

## Prerequisites

- **Node.js** 20, 22 or 24 (the versions Hardhat supports; CI uses 20)
- **npm** or **yarn**
- **Git**

## Clone the Repository

```bash
git clone https://github.com/VinuChain/VinuSwap-Backend.git
cd VinuSwap-Backend
```

## Install Dependencies

```bash
npm install
```

This installs:
- Hardhat development framework
- Solidity compiler
- TypeScript and type generators
- Testing utilities

## Compile Contracts

```bash
npx hardhat compile
```

This generates:
- Compiled artifacts in `artifacts/`
- TypeChain type definitions in `typechain-types/`

## Run Tests

```bash
npm run test
```

`npm test` runs without [hardhat-tracer](https://github.com/zemse/hardhat-tracer): `hardhat.config.ts` loads the plugin only when the command asks for tracing, because once loaded its hooks make the full suite take 2.6-2.9x as long, even switched off (#121). The flags that load it are `--trace`, `--fulltrace` (or `--full-trace`), `--trace-error`, `--fulltrace-error` (or `--full-trace-error`), `--v` to `--vvvv`, `--gascost`, `--opcodes`, `--print` and `--disabletracer`, plus the plugin's own tasks (`trace`, `tracecall`, `decode`, `decodelog`, `tracedecode`). The list is in `scripts/tracer-request.js`. A misspelled flag loads nothing, and Hardhat rejects it.

Run specific tests, with call traces:

```bash
node scripts/run_hardhat_with_ts_node_files.js test test/core/UniswapV3Factory.spec.ts --trace
```

`npm test -- test/core/UniswapV3Factory.spec.ts --trace` does the same: npm passes the flag on, so the plugin loads and the run is traced. Without a trace flag, `npm test` and the CI shards run without the plugin; the shards check that it wasn't loaded. `npx hardhat node` also starts without it; add `--trace` or `--fulltrace` (or `--vvv`, `--vvvv`) to trace every transaction, `eth_call` and gas estimate, or `--trace-error` (or `--v`, `--vv`) to trace only the ones that fail. Any flag above loads the plugin, but `--gascost`, `--opcodes`, `--print` and `--disabletracer` alone set no verbosity, so they print nothing. To switch tracing on from inside a spec (`hre.tracer.enabled = true`), pass `--trace --disabletracer`: the plugin loads with verbosity 3 but starts off. `--disabletracer` alone leaves verbosity at 0, and the spec's traces never print.

## Start Local Network

```bash
npx hardhat node
```

This starts a local Hardhat node with:
- 80 test accounts (override with HARDHAT_ACCOUNTS_COUNT)
- Block time: instant
- Chain ID: 31337

## Deploy to Local Network

In a new terminal:

```bash
npx hardhat run scripts/deploy.ts --network localhost
```

## Project Structure

```
VinuSwap-Backend/
├── contracts/          # core, periphery, limit-orders, and helpers in extra and test
├── scripts/            # deployment, owner-action and limit-order scripts
├── sdk/                # TypeScript SDK
├── test/               # contract, SDK and script tests
├── docs/
└── hardhat.config.ts
```

`scripts/deploy.ts` is a local rehearsal. For VinuChain, see the [Deployment Guide](../deployment/overview.md).

## Hardhat Configuration

See [`hardhat.config.ts`](../../hardhat.config.ts). The `runs: 1` overrides for the factory and `PoolInitHelper` affect the pool init code hash, so do not change them. The `vinu` network pins chain ID 207, so a wrong RPC URL cannot get transactions signed for another chain.

## Environment Variables

Create a `.env` file:

```bash
# VinuChain RPC endpoint
VINUSWAP_RPC_URL=https://rpc.vinuchain.org

# Deployer/owner private key for --network vinu (PRIVATE_KEY is accepted as a fallback)
VINUSWAP_OWNER_PRIVATE_KEY=
```

A template with every variable `hardhat.config.ts` reads is at `.env.example`
(`cp .env.example .env`). There is no explorer verification key: `hardhat.config.ts`
has no verifier configured for chain 207. Contracts are verified on the explorer
directly; see [Verifying a new contract](../owner-actions/verification.md#verifying-a-new-contract).

## TypeScript SDK Setup

The SDK is in the `sdk/` directory:

```typescript
import VinuSwap from './sdk/core';

// Create SDK instance
const vinuSwap = await VinuSwap.create(
    tokenA,
    tokenB,
    poolAddress,
    quoterAddress,
    routerAddress,
    positionManagerAddress,
    provider
);

// Connect signer for transactions
const connected = vinuSwap.connect(signer);
```

## Development Workflow

### 1. Make Contract Changes

Edit contracts in `contracts/` directory.

### 2. Compile

```bash
npx hardhat compile
```

### 3. Run Affected Tests

```bash
node scripts/run_hardhat_with_ts_node_files.js test test/path/to/test.spec.ts --trace
```

Five specs don't use Hardhat, so you can run them without its start-up and compile. For example, after changing addresses or deployment records:

```bash
npm run test:node -- test/deployment-records.spec.ts
```

The others are `test/limit-orders/rpc-proxy.spec.ts`, `test/limit-orders/strict-rpc.spec.ts`, `test/owner-actions/holder.spec.ts` and `test/owner-actions/states.spec.ts`. Any other spec is refused. `npm test` still runs all of them, and other specs check other files under `docs/`, so run the full suite before you push.

### 4. Run Full Test Suite

```bash
npm run test
```

The tests don't check types. To do that:

```bash
npm run typecheck:quick   # while editing: reuses the last run's results
npx tsc --noEmit -p .     # before you push: the full check CI runs
```

The quick check can miss an error, for example after you remove the only import of a file that extends another module's types. It can also keep reporting one you have fixed. Trust the full check.

### 5. Deploy to Local Network

```bash
npx hardhat node
npx hardhat run scripts/deploy.ts --network localhost
```

## Useful Commands

| Command | Description |
|---------|-------------|
| `npx hardhat compile` | Compile contracts |
| `npm run test` | Run all tests |
| `npm run test:node -- <spec>` | Run one of the five specs that don't use Hardhat, without starting it |
| `npx hardhat node` | Start local node |
| `npx hardhat clean` | Clear artifacts |
| `npx hardhat size-contracts` | Check contract sizes |
| `npm run typecheck:quick` | Quick typecheck while editing. Run the full one before you push |

## Common Issues

### Compilation Errors

If you see "Contract code size exceeds limit":

1. Check `hardhat.config.ts` for optimizer settings
2. Ensure `runs` is set to 1 for large contracts
3. Consider splitting functionality

### Test Timeouts

Increase Mocha timeout in `hardhat.config.ts`:

```typescript
mocha: {
    timeout: 100000
}
```

### TypeChain Issues

Regenerate types:

```bash
npx hardhat clean
npx hardhat compile
```

## Next Steps

- [Executing Swaps](swapping.md) - Implement token swaps
- [Providing Liquidity](providing-liquidity.md) - Create positions
- [Deployment Guide](../deployment/overview.md) - Deploy to VinuChain
