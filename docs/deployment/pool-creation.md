# Pool Creation

Guide for creating and initializing VinuSwap pools after contract deployment.

## Creating Pools

Pools are created through the Controller (which owns the Factory).

### Via Controller

```typescript
async function createPool(
    controller: Contract,
    factoryAddress: string,
    tokenA: string,
    tokenB: string,
    fee: number,
    tickSpacing: number,
    feeManager: string,
    sqrtPriceX96: BigNumber
) {
    const tx = await controller.createPool(
        factoryAddress,
        tokenA,
        tokenB,
        fee,
        tickSpacing,
        feeManager,
        sqrtPriceX96
    );

    const receipt = await tx.wait();
    const event = receipt.events.find((e: any) => e.event === 'PoolCreated');
    const poolAddress = event.args.pool;

    console.log('Pool created:', poolAddress);
    return poolAddress;
}
```

`createPool` is **owner-only** and initialises the pool inline (a second
`initialize` call reverts `AI`). Anyone may instead call the permissionless
`Controller.createStandardPool(factory, tokenA, tokenB, fee, sqrtPriceX96)`,
which uses the owner-set `defaultFeeManager(factory)` and
`defaultTickSpacing(factory, fee)`; fees whose default tick spacing is 0 revert
`Tick spacing not set`. Calling `factory.createPool` or `pool.initialize`
directly from an EOA reverts because the factory owner is the Controller.

### Live `createStandardPool` defaults (VinuChain 207)

The factory takes any `tickSpacing` in `1..16383`; there is no fee → tick
spacing table in the contracts. Read `pool.tickSpacing()` for an existing pool.

| Fee | `defaultTickSpacing` | `createStandardPool` |
|-----|----------------------|----------------------|
| 500 (0.05%) | 10 | enabled |
| 3000 (0.3%) | 60 | enabled |
| 10000 (1%) | 200 | enabled |
| 100 / 2500 / 5000 | 0 | **disabled** (owner `createPool` only) |

### Pool Creation Script

[`scripts/main_scripts/deploy_next_pool.ts`](../../scripts/main_scripts/deploy_next_pool.ts)
creates the first `swapPools` entry of `deployment_config.json` that has no
`address`:

```bash
npx hardhat run scripts/main_scripts/deploy_next_pool.ts --network vinu
```

It computes the initial price from CoinGecko, asks you to type `deploy`, simulates
and sends `Controller.createPool`, sets the protocol fee if `protocolFeeFraction`
is not 0, and writes the pool address back to the config. It needs:

- `deployment_config.json`, copied from
  [`deployment_config.example.json`](../../deployment_config.example.json), with
  `commonContracts.controller` and `commonContracts.factory` filled in. The
  `volatility` of a pool (`low` / `medium` / `high`) selects tick spacing
  10 / 60 / 200.
- `COINGECKO_DEMO_API_KEY` in the environment.
- The Controller owner as signer, and `VINUSWAP_CONFIRM` set to the Controller
  address. Without it the script simulates and refuses to send.
- For the live Controller only, `VINUSWAP_ALLOW_BYTECODE_MISMATCH` set to its
  address, because the deployed bytecode predates the current source.

[OWNERSHIP.md](../OWNERSHIP.md#rehearsal) lists every variable the script reads.

## Initializing Pools

### Price Encoding

A pool's price is token1 per token0 in raw units, where token0 is the lower
address. `encodePrice` in `sdk/utils.ts` (see
[Utilities](../sdk/utilities.md#encodeprice)) converts such a ratio to
`sqrtPriceX96`. It does not sort tokens or adjust for decimals, so do both first:

```typescript
import { encodePrice, FixedMathBN } from '../sdk/utils';

// USDT (6 decimals) sorts below WVC (18 decimals), so token0 = USDT, token1 = WVC.
// 1 WVC = 0.5 USDT means 2 WVC per USDT: the price is 2, not 0.5.
const wvcPerUsdt = new FixedMathBN(2);
const rawPrice = wvcPerUsdt.multipliedBy(new FixedMathBN(10).pow(18 - 6)); // decimals1 - decimals0

const sqrtPriceX96 = encodePrice(rawPrice.toString());
```

The price cannot be set again after creation, so check it before sending.
`deploy_next_pool.ts` does the same sorting and decimals adjustment.

### Initialization happens inside `createPool`

Both `Controller.createPool` and `createStandardPool` take `sqrtPriceX96` and
initialise the pool in the same transaction. `Controller.initialize(pool,
sqrtPriceX96)` exists only for a pool that was somehow created uninitialised;
calling it on an initialised pool reverts `AI`. `pool.initialize` is
`onlyFactoryOwner`, so only the Controller can call it.

## Setting Protocol Fees

Protocol fees determine what portion of swap fees go to the protocol.

### Fee Protocol Values

| Value | Protocol Share | LP Share |
|-------|----------------|----------|
| 4 | 25% | 75% |
| 5 | 20% | 80% |
| 6 | 16.7% | 83.3% |
| 7 | 14.3% | 85.7% |
| 8 | 12.5% | 87.5% |
| 9 | 11.1% | 88.9% |
| 10 | 10% | 90% |
| 0 | 0% (disabled) | 100% |

### Set via Controller

```typescript
async function setProtocolFee(
    controller: Contract,
    poolAddress: string,
    feeProtocol: number
) {
    // Same fee for both tokens
    await controller.setFeeProtocol(poolAddress, feeProtocol, feeProtocol);
}

// Set 20% protocol fee
await setProtocolFee(controller, poolAddress, 5);
```

## Verifying Pool Creation

```typescript
import { decodePrice, FixedMathBN } from '../sdk/utils';

const ERC20 = 'contracts/periphery/interfaces/IERC20Metadata.sol:IERC20Metadata';

async function verifyPool(
    factory: Contract,
    tokenA: string,
    tokenB: string,
    fee: number
) {
    const poolAddress = await factory.getPool(tokenA, tokenB, fee);

    if (poolAddress === ethers.constants.AddressZero) {
        console.log('Pool does not exist');
        return null;
    }

    const pool = await ethers.getContractAt('VinuSwapPool', poolAddress);
    const [slot0, liquidity, token0, token1] = await Promise.all([
        pool.slot0(),
        pool.liquidity(),
        pool.token0(),
        pool.token1()
    ]);
    const decimals0 = await (await ethers.getContractAt(ERC20, token0)).decimals();
    const decimals1 = await (await ethers.getContractAt(ERC20, token1)).decimals();

    // token1 per token0, in whole tokens
    const price = new FixedMathBN(decodePrice(slot0.sqrtPriceX96))
        .multipliedBy(new FixedMathBN(10).pow(decimals0 - decimals1));

    console.log('Pool:', poolAddress);
    console.log('  Token0:', token0);
    console.log('  Token1:', token1);
    console.log('  Price:', price.toPrecision(6));
    console.log('  Current tick:', slot0.tick);
    console.log('  Liquidity:', liquidity.toString());

    return pool;
}
```

## Adding Initial Liquidity

Check the price first. Anyone can create a pool through `createStandardPool` at any
price, and anyone can move the price of a pool without liquidity for the cost of gas.
Liquidity added at a wrong price loses value to the first trader who corrects it.

Pass the price you intend, from [Price Encoding](#price-encoding). The function stops if
the pool has another one. `token0` must be the lower address:

```typescript
async function addInitialLiquidity(
    positionManager: Contract,
    pool: {
        token0: string,
        token1: string,
        fee: number,
        amount0: BigNumber,
        amount1: BigNumber,
        sqrtPriceX96: BigNumber  // the price you intend
    }
) {
    const deadline = Math.floor(Date.now() / 1000) + 3600;

    // Full range for initial liquidity; tick spacing is per pool, not per fee
    const factory = await ethers.getContractAt('VinuSwapFactory', await positionManager.factory());
    const poolAddress = await factory.getPool(pool.token0, pool.token1, pool.fee);
    const poolContract = await ethers.getContractAt('VinuSwapPool', poolAddress);
    const tickSpacing = await poolContract.tickSpacing();
    const tickLower = Math.ceil(-887272 / tickSpacing) * tickSpacing;
    const tickUpper = Math.floor(887272 / tickSpacing) * tickSpacing;

    // Approve tokens
    const ERC20 = 'contracts/periphery/interfaces/IERC20Metadata.sol:IERC20Metadata';
    const token0 = await ethers.getContractAt(ERC20, pool.token0);
    const token1 = await ethers.getContractAt(ERC20, pool.token1);

    await (await token0.approve(positionManager.address, pool.amount0)).wait();
    await (await token1.approve(positionManager.address, pool.amount1)).wait();

    const params = {
        token0: pool.token0,
        token1: pool.token1,
        fee: pool.fee,
        tickLower,
        tickUpper,
        amount0Desired: pool.amount0,
        amount1Desired: pool.amount1,
        amount0Min: 0,
        amount1Min: 0,
        recipient: await positionManager.signer.getAddress(),
        deadline
    };

    // Read the price and simulate the mint in the same block, so the minimums below
    // are taken at the price that was checked.
    const blockTag = await ethers.provider.getBlockNumber();
    const { sqrtPriceX96 } = await poolContract.slot0({ blockTag });
    if (!sqrtPriceX96.eq(pool.sqrtPriceX96)) {
        throw new Error(`Pool price is ${sqrtPriceX96}, expected ${pool.sqrtPriceX96}`);
    }

    // The zero minimums above are only for this simulation. The transaction accepts
    // at most the simulated amounts and at least 0.5% less, so it stops if someone
    // moves the price in between.
    const preview = await positionManager.callStatic.mint(params, { blockTag });
    const tx = await positionManager.mint({
        ...params,
        amount0Desired: preview.amount0,
        amount1Desired: preview.amount1,
        amount0Min: preview.amount0.mul(995).div(1000),
        amount1Min: preview.amount1.mul(995).div(1000)
    });

    const receipt = await tx.wait();
    console.log('Initial liquidity added');

    return receipt;
}
```

## Next Steps

- [Configuration](configuration.md) - Configure deployed contracts
- [SDK Examples](../sdk/examples.md) - Start using the SDK
