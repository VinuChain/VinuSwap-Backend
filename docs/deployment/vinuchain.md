# Deploying to VinuChain

Step-by-step guide for deploying VinuSwap to VinuChain.

## Network Configuration

### Add VinuChain to Hardhat

The network is already configured in `hardhat.config.ts`:

```typescript
networks: {
    vinu: {
        url: process.env.VINUSWAP_RPC_URL || 'https://rpc.vinuchain.org',
        // VINUSWAP_OWNER_PRIVATE_KEY, falling back to PRIVATE_KEY (see .env.example)
        accounts: vinuOwnerPrivateKey ? [vinuOwnerPrivateKey] : [],
        chainId: 207 // pinned so a wrong RPC cannot sign for another chain
    }
}
```

### Verify Connection

```bash
npx hardhat console --network vinu

# In console:
> const [deployer] = await ethers.getSigners()
> ethers.utils.formatEther(await deployer.getBalance())
```

## Configure

`deploy_core.ts` reads its settings from `deployment_config.json`. Copy
`deployment_config.example.json` to that name and set:

| Key | Meaning |
|-----|---------|
| `controllers` | Fee payees and their shares. The Controller fixes them at construction |
| `discountToken`, `discounts` | The `TieredDiscount` table. `discountToken` is a key in `tokens`. `discounts` pairs a minimum balance with a fraction (`0.05` is 5%). The example holds the live values |
| `tokens` | Token addresses and decimals. `wvc` must be the existing Wrapped VC contract |
| `defaultTickSpacings` | The fees that `createStandardPool` accepts, with their tick spacing |

New pools charge the full fee by default. Set `VINUSWAP_DEFAULT_DISCOUNT=tiered` to
make the discount table the default instead.

## Deploy

Run the commands in [Deploy Commands](overview.md#deploy-commands). `deploy_core.ts`
deploys the contracts in the order listed in
[Deployment Order](overview.md#deployment-order), reads each setting back after
changing it, and saves the addresses to `deployment_config.json`. The
`NFTDescriptor` address and every transaction hash are only in the run's record,
`deployments/<network>-<timestamp>.json`.

Check these two values before you deploy. Neither can be changed afterwards:

- **Native currency label.** It must be `VC`, and the script sets it. The live
  descriptor was deployed with `VinuSwap Position` instead (see
  [OWNERSHIP.md](../OWNERSHIP.md)).
- **Pool init code hash.** The router, position manager and quoter embed it from
  `PoolAddress.sol`, so it must match the factory they are deployed against. The
  scripts stop if it doesn't. The live factory `0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe`
  uses `0xe8b892178c932bab07f2a26456a3a5e2c79d3301113659dc834ca80e3ea3596e`, which is
  not the hash a local build gives.

## Verification

There is **no** `hardhat verify` target for VinuChain: `hardhat.config.ts` has
no etherscan/customChains entry for chain 207 (tracked in
[#21](https://github.com/VinuChain/VinuSwap-Backend/issues/21)). To verify a
contract, submit its standard-JSON input to the explorer instead, as described in
[Verifying a new contract](../owner-actions/verification.md#verifying-a-new-contract). Which contracts
are source-verified on the explorer, fully or partially, is tracked in
[`docs/owner-actions/verification.md`](../owner-actions/verification.md).
Provenance is recorded in
[`docs/deployments/vinuchain-207.json`](../deployments/vinuchain-207.json)
(deploy tx, block, deployer nonce, runtime code keccak). Inspect contracts on
the explorer at `https://vinuexplorer.org/address/<address>` and compare
`eth_getCode` against the artifact's `deployedBytecode` (metadata stripped).

## Post-Deployment

After deployment, proceed to:

1. [Pool Creation](pool-creation.md) - Create initial pools
2. [Configuration](configuration.md) - Configure protocol settings
