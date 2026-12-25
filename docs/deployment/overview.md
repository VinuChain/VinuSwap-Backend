# Deployment Overview

This section covers deploying VinuSwap contracts to VinuChain and other EVM networks.

## Deployment Order

`scripts/main_scripts/deploy_core.ts` deploys the contracts in this order. WVC must
already exist, because the router, position descriptor, position manager and quoter
take its address.

1. `Controller`, then `VinuSwapFactory`, whose ownership moves to the Controller
2. `SwapRouter`
3. `NFTDescriptor` (library), `NonfungibleTokenPositionDescriptor`, `NonfungiblePositionManager`
4. `NoDiscount`, `TieredDiscount`, `OverridableFeeManager`, which becomes the
   Controller's default fee manager
5. Default tick spacings for `createStandardPool`
6. `VinuSwapQuoter`

`PoolInitHelper`, which only returns the pool init code hash, is optional. The
script does not deploy it.

Pools are created afterwards: see [Pool Creation](pool-creation.md).

## Prerequisites

### Environment Setup

```bash
# Install dependencies
npm install

# Create .env file (template lists every variable hardhat.config.ts reads)
cp .env.example .env
```

### Environment Variables

```bash
# .env — see .env.example at the repository root
VINUSWAP_OWNER_PRIVATE_KEY=   # signer for --network vinu (PRIVATE_KEY is the fallback)
VINUSWAP_RPC_URL=             # defaults to https://rpc.vinuchain.org
```

The admin scripts also read `VINUSWAP_CONFIRM`, `VINUSWAP_DEPLOYMENTS_DIR`,
`VINUSWAP_ALLOW_BYTECODE_MISMATCH`, `VINUSWAP_INIT_CODE_HASH`,
`VINUSWAP_POOL_FEE_MANAGER`, `VINUSWAP_DEFAULT_DISCOUNT` and `COINGECKO_DEMO_API_KEY`.
`set_default_discount_fee_manager.ts` also reads four variables that choose its
target contracts and one that skips the Controller update. All of them are
explained in the
[rehearsal section of OWNERSHIP.md](../OWNERSHIP.md#rehearsal).

There is no explorer verification key: `hardhat.config.ts` has no verifier
configured for chain 207. Contracts are verified on the explorer directly; see
[Verifying a new contract](../owner-actions/verification.md#verifying-a-new-contract).

### Deployer Account

Ensure the deployer account has sufficient native currency (**VC**) for gas:

- **VinuChain**: keep a comfortable VC balance; a full deployment is ten
  contract creations plus configuration transactions
- **Testnet**: add a network with its own `chainId` to `hardhat.config.ts` first; the
  scripts refuse a network without one

## Deploy Commands

The scripts read `deployment_config.json` and write the new addresses back to it.
Without `VINUSWAP_CONFIRM` they simulate the first write, print it and stop with an
error. That is not a dry run of the whole deployment.

```bash
# Create the config, then fill in the payees, discounts, tokens and pools
cp deployment_config.example.json deployment_config.json

# Deploy every contract
VINUSWAP_CONFIRM=yes npx hardhat run scripts/main_scripts/deploy_core.ts --network vinu

# Create the next pool in the config (needs COINGECKO_DEMO_API_KEY)
VINUSWAP_CONFIRM=yes npx hardhat run scripts/main_scripts/deploy_next_pool.ts --network vinu
```

`deploy_quoter.ts` is not part of a new deployment. Use it only to replace the
quoter of a factory that already exists.

## Deployment Checklist

### Pre-Deployment

- [ ] Compile contracts: `npx hardhat compile`
- [ ] Run tests: `npm run test`
- [ ] Verify bytecode sizes: `npx hardhat size-contracts`
- [ ] Fund deployer account
- [ ] Copy `deployment_config.example.json` to `deployment_config.json` and fill in the Controller payees and shares, the discount table, the tokens and the default tick spacings

### Deployment

- [ ] Run `deploy_core.ts` with `VINUSWAP_CONFIRM=yes` (order above) and check each address it records
- [ ] Confirm the Controller owns the Factory

### Post-Deployment

- [ ] Record every address, deploy tx and block in `docs/deployments/vinuchain-207.json` (compare `eth_getCode` to the artifact: `hardhat.config.ts` has no verifier for chain 207). To verify the source on the explorer, see [Verifying a new contract](../owner-actions/verification.md#verifying-a-new-contract)
- [ ] Create initial pools (initialised inline by `createPool` / `createStandardPool`)
- [ ] Set protocol fees
- [ ] Test swap on each pool
- [ ] Test position creation
- [ ] Update frontend with addresses

## Contract Addresses Record

The mainnet record is
[`docs/deployments/vinuchain-207.json`](../deployments/vinuchain-207.json)
(address, deploy block, deploy tx, deployer nonce, runtime code hash, explorer
link, compiler settings, legacy sets). Extend that file after any new
deployment.

## Next Steps

- [Deploying to VinuChain](vinuchain.md) - Step-by-step deployment
- [Pool Creation](pool-creation.md) - Creating and initializing pools
- [Configuration](configuration.md) - Configuring deployed contracts

## Release and Rollback

VinuSwap ships as two independently released layers:

- **Frontend / API (`VinuSwap-Frontend`)** — every push to `main` runs the
  `quality` job (lint, type check, unit/API/model tests); only a green job fires
  the Vercel production deploy hook. **Rollback:** promote the previous
  production deployment in the Vercel dashboard (instant, no build), then revert
  the offending commit on `main` so the next deploy matches. API routes are
  stateless apart from MongoDB analytics collections, which the indexer
  rebuilds idempotently from its stored checkpoints.
- **Contracts (`VinuSwap-Backend`)** — the deployed generation is immutable and
  has no rollback. A source change never alters a live contract; fixing
  deployed behaviour means a new contract generation (see the `Notes for future
  deployments` and `Source vs deployed bytecode` sections of
  [`OWNERSHIP.md`](../OWNERSHIP.md)) with a testnet rehearsal, pool and
  liquidity migration plan, and frontend registry update
  (`npm run registry:sync` in the frontend) before any user-facing switch.
  Configuration-only changes (fee policy, `createStandardPool` defaults,
  protocol-fee split) go through the preflight-guarded scripts in
  `scripts/main_scripts/` and are reversible with the same scripts.

Record every production change (frontend deploy SHA, contract configuration
transaction) against the live-state table in `OWNERSHIP.md` and the
deployment record in [`deployments/vinuchain-207.json`](../deployments/vinuchain-207.json).
