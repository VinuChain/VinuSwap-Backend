# LimitOrderSettlement coverage report

Measured for ticket #27 with solidity-coverage 0.8.17, last on 2026-12-24 at 16:02 UTC after the round-3 review fixes (the contracts are unchanged since the round-1 fixes). The run passed 70 tests: 126 of 126 branches and 100 of 100 statements in `LimitOrderSettlement.sol`, 12 of 12 branches in `LimitOrderMath.sol`.

| File | Statements | Branches | Functions | Lines |
| --- | ---: | ---: | ---: | ---: |
| `contracts/limit-orders/LimitOrderSettlement.sol` | 100% | 100% | 100% | 100% |
| `contracts/limit-orders/LimitOrderMath.sol` | 100% | 100% | 100% | 100% |
| `contracts/limit-orders/interfaces/ILimitOrderSettlement.sol` | 100% | 100% | 100% | 100% |

## Command

```sh
npx hardhat coverage --config scripts/limit-orders/coverage.config.ts \
  --solcoverjs scripts/limit-orders/solcover.js \
  --testfiles "test/limit-orders/{LimitOrderSettlement.spec,LimitOrderSettlement.threats.spec,LimitOrderSettlement.fuzz.spec}.ts"
```

The command needs two pieces:

- [`scripts/limit-orders/coverage.config.ts`](../../scripts/limit-orders/coverage.config.ts) restores the repository's compiler settings for every source outside `contracts/limit-orders`. Without it, solidity-coverage disables the optimizer everywhere. That changes `VinuSwapPool`'s creation code, so the periphery's hardcoded `POOL_INIT_CODE_HASH` stops matching and every router call fails.
- [`scripts/limit-orders/solcover.js`](../../scripts/limit-orders/solcover.js) instruments only the limit-order contracts. It leaves out the test-only contracts in `contracts/limit-orders/test/`.

## What is not in the instrumented run

Some suites depend on exact gas or exact bytecode, which instrumentation changes. They run in the normal suite instead:

- `payout.spec.ts`: the §5.9 lowest-gas payout cases. The gas-independent WVC-fallback checks are also in `LimitOrderSettlement.spec.ts`, so the fallback branch is covered here.
- `fee-floor.spec.ts`: the §8.1 fee-floor checks at the 1,000,000 gas cap. They compare charged gas with the keeper's cost and need a fill to run out of gas at an exact limit. Coverage is 100% without them, so the instrumented suites already reach every branch these tests reach.
- `LimitOrderSettlement.abi.spec.ts`: the ABI and opcode checks.
- `verify-input.spec.ts`: the standard-JSON reproduction.

The fork suites (`*.fork.spec.ts`, `LO_FORK=1`) run against chain 207 and are reported in the PR.
