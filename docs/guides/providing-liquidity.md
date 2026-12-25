# Providing Liquidity

This guide covers creating and managing liquidity positions on VinuSwap.

## Overview

VinuSwap uses **concentrated liquidity**, where LPs provide liquidity within specific price ranges represented as NFTs.

## Prerequisites

```javascript
const { ethers } = require('ethers');

const positionManagerABI = require('./abi/NonfungiblePositionManager.json');
const poolABI = require('./abi/VinuSwapPool.json');

const FACTORY = '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe';
const POSITION_MANAGER = '0xF699ec0764741f66F81068665eFFAeefA3c6037a';
const WVC = '0xEd8c5530a0A086a12f57275728128a60DFf04230';   // Wrapped VC (native token)
const USDT = '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41';  // USDT on VinuChain

const positionManager = new ethers.Contract(
    POSITION_MANAGER,
    positionManagerABI,
    signer
);
const factory = new ethers.Contract(
    FACTORY,
    ['function getPool(address, address, uint24) view returns (address)'],
    provider
);

const MAX_UINT128 = ethers.BigNumber.from(2).pow(128).sub(1);

async function getPoolContract(token0, token1, fee) {
    return new ethers.Contract(await factory.getPool(token0, token1, fee), poolABI, provider);
}

async function approveToken(token, amount) {
    const contract = new ethers.Contract(token, erc20ABI, signer);
    await (await contract.approve(positionManager.address, amount)).wait();
}

// Lowest acceptable amount for a slippage tolerance in percent
function withSlippage(amount, slippagePercent = 0.5) {
    return amount.mul(10000 - Math.round(slippagePercent * 100)).div(10000);
}
```

Each example below that adds liquidity simulates the call, then sends the simulated amounts as the desired amounts, with minimums slightly below them. Both are needed: with a larger desired amount, a price move toward that token takes more of it and still passes the minimums. The tolerance applies to the amounts: the narrower the range, the smaller the price move that stops the call.

This does not help if the price is already wrong. Anyone can move the price of a pool without liquidity for the cost of gas, so pass `expectedSqrtPriceX96` when you add the first liquidity.

`provider`, `signer` and `erc20ABI` are defined in the [Executing Swaps setup](swapping.md#prerequisites). If you paste both setups into one file, leave out the second `ethers`, `WVC` and `USDT` lines.

## Creating Positions

### Choose Your Price Range

A tick is the base-1.0001 logarithm of the price of token0 in token1, in the tokens' smallest units. In the USDT/WVC pool USDT (6 decimals) is token0 and WVC (18 decimals) is token1, so the price is WVC per USDT:

```javascript
// price: whole token1 per whole token0
function priceToTick(price, decimals0, decimals1) {
    return Math.floor(Math.log(price * 10 ** (decimals1 - decimals0)) / Math.log(1.0001));
}

function tickToPrice(tick, decimals0, decimals1) {
    return 1.0001 ** tick / 10 ** (decimals1 - decimals0);
}

// Round tick to valid tick spacing
function nearestUsableTick(tick, tickSpacing) {
    return Math.round(tick / tickSpacing) * tickSpacing;
}

// Example: provide liquidity while 1 WVC costs 0.40 to 0.60 USDT.
// The pool price is the inverse, so the higher WVC price gives the lower tick.
const tickSpacing = 60;  // live 0.3% pools
const tickLower = nearestUsableTick(priceToTick(1 / 0.6, 6, 18), tickSpacing);  // 281460
const tickUpper = nearestUsableTick(priceToTick(1 / 0.4, 6, 18), tickSpacing);  // 285480
```

### Mint Position

```javascript
async function createPosition(
    token0,
    token1,
    fee,
    tickLower,
    tickUpper,
    amount0Desired,
    amount1Desired,
    slippagePercent = 0.5,
    expectedSqrtPriceX96 = null  // set it for the first liquidity in a pool
) {
    // Ensure tokens are sorted. The ticks always refer to the sorted order.
    if (token0.toLowerCase() > token1.toLowerCase()) {
        [token0, token1] = [token1, token0];
        [amount0Desired, amount1Desired] = [amount1Desired, amount0Desired];
    }

    await approveToken(token0, amount0Desired);
    await approveToken(token1, amount1Desired);

    const params = {
        token0,
        token1,
        fee,
        tickLower,
        tickUpper,
        amount0Desired,
        amount1Desired,
        amount0Min: 0,  // only for the preview
        amount1Min: 0,
        recipient: signer.address,
        deadline: Math.floor(Date.now() / 1000) + 1800
    };

    // The pool rarely takes both desired amounts in full, so take the minimums
    // from a simulated mint. Check the price in the same block.
    const blockTag = await provider.getBlockNumber();
    if (expectedSqrtPriceX96) {
        const pool = await getPoolContract(token0, token1, fee);
        const { sqrtPriceX96 } = await pool.slot0({ blockTag });
        if (!sqrtPriceX96.eq(expectedSqrtPriceX96)) {
            throw new Error(`Pool price is ${sqrtPriceX96}, expected ${expectedSqrtPriceX96}`);
        }
    }
    const preview = await positionManager.callStatic.mint(params, { blockTag });
    const tx = await positionManager.mint({
        ...params,
        amount0Desired: preview.amount0,  // take no more than the preview, whatever the price does
        amount1Desired: preview.amount1,
        amount0Min: withSlippage(preview.amount0, slippagePercent),
        amount1Min: withSlippage(preview.amount1, slippagePercent)
    });
    const receipt = await tx.wait();

    // Parse events to get token ID
    const event = receipt.events.find(e => e.event === 'IncreaseLiquidity');
    const tokenId = event.args.tokenId;

    return { receipt, tokenId };
}

// Usage
const { tokenId } = await createPosition(
    USDT,
    WVC,
    3000,  // 0.3% fee
    tickLower,
    tickUpper,
    ethers.utils.parseUnits('100', 6),  // 100 USDT
    ethers.utils.parseEther('200')      // 200 WVC
);
```

### Create Position with VC

To pay the WVC side with VC, send it as `value` and call `mint` and `refundETH` in one `multicall`. `mint` usually uses less than the full amount, and VC left in the position manager can be taken by anyone. See [Create Position with VC](../reference/periphery/position-manager.md#create-position-with-vc).

## Managing Positions

### View Position Details

```javascript
const position = await positionManager.positions(tokenId);
```

VinuSwap's `positions()` returns 11 values ending in `lockedUntil`; there are
**no** `tokensOwed0/1` fields (reading them yields `undefined`). Use the
separate getters:

```javascript
// Stored (already accounted) uncollected amounts — view
const [owed0, owed1] = await positionManager.tokensOwed(tokenId);

// Stored + fees accrued since the last poke — NON-view; eth_call it only.
// Reverts 'NP' when the NFPM's pool position for this range has 0 liquidity
// (e.g. after a full decreaseLiquidity), so fall back to tokensOwed().
const [quoted0, quoted1] = await positionManager.callStatic
    .quoteTokensOwed(tokenId)
    .catch(() => positionManager.tokensOwed(tokenId));
```

### Increase Liquidity

```javascript
async function increaseLiquidity(tokenId, amount0, amount1) {
    const position = await positionManager.positions(tokenId);
    await approveToken(position.token0, amount0);
    await approveToken(position.token1, amount1);

    const params = {
        tokenId,
        amount0Desired: amount0,
        amount1Desired: amount1,
        amount0Min: 0,  // only for the preview
        amount1Min: 0,
        deadline: Math.floor(Date.now() / 1000) + 1800
    };

    const preview = await positionManager.callStatic.increaseLiquidity(params);
    const tx = await positionManager.increaseLiquidity({
        ...params,
        amount0Desired: preview.amount0,  // take no more than the preview, whatever the price does
        amount1Desired: preview.amount1,
        amount0Min: withSlippage(preview.amount0),
        amount1Min: withSlippage(preview.amount1)
    });
    return await tx.wait();
}
```

### Decrease Liquidity

```javascript
// decreaseLiquidity params with minimums from a simulated call.
// Reverts 'Locked' while the position is locked.
async function getDecreaseParams(tokenId, liquidity) {
    const params = {
        tokenId,
        liquidity,
        amount0Min: 0,  // only for the preview
        amount1Min: 0,
        deadline: Math.floor(Date.now() / 1000) + 1800
    };

    const preview = await positionManager.callStatic.decreaseLiquidity(params);
    return {
        ...params,
        amount0Min: withSlippage(preview.amount0),
        amount1Min: withSlippage(preview.amount1)
    };
}

// Tokens are not transferred yet: call collect() afterwards
async function decreaseLiquidity(tokenId, liquidity) {
    const params = await getDecreaseParams(tokenId, liquidity);
    const tx = await positionManager.decreaseLiquidity(params);
    return await tx.wait();
}

// Remove all liquidity
async function removeAllLiquidity(tokenId) {
    const position = await positionManager.positions(tokenId);
    return decreaseLiquidity(tokenId, position.liquidity);
}
```

## Collecting Fees

### Collect Accumulated Fees

```javascript
async function collectFees(tokenId, recipient) {
    const params = {
        tokenId,
        recipient: recipient || signer.address,
        amount0Max: MAX_UINT128,
        amount1Max: MAX_UINT128
    };

    const tx = await positionManager.collect(params);
    const receipt = await tx.wait();

    // Parse collected amounts from event
    const event = receipt.events.find(e => e.event === 'Collect');

    return {
        amount0: event.args.amount0,
        amount1: event.args.amount1
    };
}
```

### Collect to VC

If your position includes WVC and you want VC:

```javascript
async function collectToVC(tokenId) {
    const position = await positionManager.positions(tokenId);
    const hasWVC = position.token0 === WVC || position.token1 === WVC;

    if (!hasWVC) {
        throw new Error('Position does not include WVC');
    }

    // The zero address keeps the tokens in the position manager for the next two calls
    const collectParams = {
        tokenId,
        recipient: ethers.constants.AddressZero,
        amount0Max: MAX_UINT128,
        amount1Max: MAX_UINT128
    };

    // Collected amounts do not depend on the price, so zero minimums are safe here
    const calls = [
        positionManager.interface.encodeFunctionData('collect', [collectParams]),
        positionManager.interface.encodeFunctionData('unwrapWETH9', [0, signer.address]),
        positionManager.interface.encodeFunctionData('sweepToken', [
            position.token0 === WVC ? position.token1 : position.token0,
            0,
            signer.address
        ])
    ];

    const tx = await positionManager.multicall(calls);
    return await tx.wait();
}
```

## Closing Positions

Remove the liquidity, collect everything and burn the NFT in one transaction. For the same steps as separate transactions, see [Remove All Liquidity](../reference/periphery/position-manager.md#remove-all-liquidity).

```javascript
async function closePosition(tokenId) {
    const { liquidity } = await positionManager.positions(tokenId);
    const calls = [];

    // Decrease liquidity
    if (liquidity.gt(0)) {
        calls.push(
            positionManager.interface.encodeFunctionData('decreaseLiquidity', [
                await getDecreaseParams(tokenId, liquidity)
            ])
        );
    }

    // Collect
    calls.push(
        positionManager.interface.encodeFunctionData('collect', [{
            tokenId,
            recipient: signer.address,
            amount0Max: MAX_UINT128,
            amount1Max: MAX_UINT128
        }])
    );

    // Burn
    calls.push(
        positionManager.interface.encodeFunctionData('burn', [tokenId])
    );

    const tx = await positionManager.multicall(calls);
    return await tx.wait();
}
```

## Position Value Calculation

### Calculate Token Amounts

```javascript
const { Token } = require('@uniswap/sdk-core');
const { Pool, Position } = require('@uniswap/v3-sdk');

// Amounts are in the tokens' smallest units and exclude uncollected fees
async function getPositionAmounts(tokenId, decimals0, decimals1) {
    const { token0, token1, fee, tickLower, tickUpper, liquidity } =
        await positionManager.positions(tokenId);
    const poolContract = await getPoolContract(token0, token1, fee);
    const [slot0, poolLiquidity] = await Promise.all([
        poolContract.slot0(),
        poolContract.liquidity()
    ]);

    const pool = new Pool(
        new Token(207, token0, decimals0),
        new Token(207, token1, decimals1),
        fee,
        slot0.sqrtPriceX96.toString(),
        poolLiquidity.toString(),
        slot0.tick
    );
    const position = new Position({
        pool,
        liquidity: liquidity.toString(),
        tickLower,
        tickUpper
    });

    return {
        amount0: position.amount0.quotient.toString(),
        amount1: position.amount1.quotient.toString()
    };
}
```

`@uniswap/v3-sdk` looks up the tick spacing by fee, so this works for the standard fees (500/10, 3000/60, 10000/200). For other pools use `positionAmount0` and `positionAmount1` from the [VinuSwap SDK](../sdk/vinuswap-class.md).

## Range Strategies

### Full Range Position

```javascript
const MIN_TICK = -887272;
const MAX_TICK = 887272;

// Tick spacing is a per-pool immutable chosen at creation, not a function of
// the fee (VinuSwap has no fee -> tickSpacing table). Read it from the pool.
async function getTickSpacing(token0, token1, fee) {
    const pool = await getPoolContract(token0, token1, fee);
    return pool.tickSpacing();
}

async function createFullRangePosition(token0, token1, fee, amount0, amount1, expectedSqrtPriceX96 = null) {
    const tickSpacing = await getTickSpacing(token0, token1, fee);
    const tickLower = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing;
    const tickUpper = Math.floor(MAX_TICK / tickSpacing) * tickSpacing;

    return createPosition(
        token0, token1, fee, tickLower, tickUpper, amount0, amount1, 0.5, expectedSqrtPriceX96
    );
}
```

### Narrow Range Position

```javascript
async function createNarrowPosition(
    token0,
    token1,
    fee,
    rangePercent,  // e.g., 5 for ±5%
    amount0,
    amount1,
    slippagePercent = 0.5
) {
    const pool = await getPoolContract(token0, token1, fee);
    const tickSpacing = await pool.tickSpacing();
    const { tick: currentTick } = await pool.slot0();

    const ticksFromCurrent = Math.ceil(
        Math.log(1 + rangePercent / 100) / Math.log(1.0001)
    );

    const tickLower = nearestUsableTick(currentTick - ticksFromCurrent, tickSpacing);
    const tickUpper = nearestUsableTick(currentTick + ticksFromCurrent, tickSpacing);

    return createPosition(
        token0, token1, fee, tickLower, tickUpper, amount0, amount1, slippagePercent
    );
}
```

## Error Handling

```javascript
async function safeCreatePosition(params) {
    try {
        return await createPosition(...params);
    } catch (error) {
        if (error.message.includes('Price slippage check')) {
            throw new Error('Price moved, increase slippage tolerance', { cause: error });
        }
        if (error.message.includes('TLU')) {
            throw new Error('tickLower must be less than tickUpper', { cause: error });
        }
        throw error;
    }
}
```

## Next Steps

- [Position Locking](position-locking.md)
- [Fee Discounts](fee-discounts.md)
- [NonfungiblePositionManager Reference](../reference/periphery/position-manager.md)
