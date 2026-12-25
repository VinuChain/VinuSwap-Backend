# LiquidityAmounts Library

Functions for converting between token amounts and liquidity.

**Source:** `contracts/periphery/libraries/LiquidityAmounts.sol`

## Functions

### getLiquidityForAmount0

```solidity
function getLiquidityForAmount0(
    uint160 sqrtRatioAX96,
    uint160 sqrtRatioBX96,
    uint256 amount0
) internal pure returns (uint128 liquidity)
```

Computes liquidity for a given amount of token0.

### getLiquidityForAmount1

```solidity
function getLiquidityForAmount1(
    uint160 sqrtRatioAX96,
    uint160 sqrtRatioBX96,
    uint256 amount1
) internal pure returns (uint128 liquidity)
```

Computes liquidity for a given amount of token1.

### getLiquidityForAmounts

```solidity
function getLiquidityForAmounts(
    uint160 sqrtRatioX96,
    uint160 sqrtRatioAX96,
    uint160 sqrtRatioBX96,
    uint256 amount0,
    uint256 amount1
) internal pure returns (uint128 liquidity)
```

Computes the maximum liquidity for given token amounts based on current price.

**Parameters:**
- `sqrtRatioX96` - Current pool price
- `sqrtRatioAX96` - Lower bound sqrt price
- `sqrtRatioBX96` - Upper bound sqrt price
- `amount0` - Desired token0 amount
- `amount1` - Desired token1 amount

### getAmount0ForLiquidity

```solidity
function getAmount0ForLiquidity(
    uint160 sqrtRatioAX96,
    uint160 sqrtRatioBX96,
    uint128 liquidity
) internal pure returns (uint256 amount0)
```

Computes token0 amount for a given liquidity.

### getAmount1ForLiquidity

```solidity
function getAmount1ForLiquidity(
    uint160 sqrtRatioAX96,
    uint160 sqrtRatioBX96,
    uint128 liquidity
) internal pure returns (uint256 amount1)
```

Computes token1 amount for a given liquidity.

### getAmountsForLiquidity

```solidity
function getAmountsForLiquidity(
    uint160 sqrtRatioX96,
    uint160 sqrtRatioAX96,
    uint160 sqrtRatioBX96,
    uint128 liquidity
) internal pure returns (uint256 amount0, uint256 amount1)
```

Computes token amounts for given liquidity based on current price.

## JavaScript

`@uniswap/v3-sdk` has the same math. `maxLiquidityForAmounts` is the counterpart of `getLiquidityForAmounts`; it takes and returns `JSBI` values, not ethers `BigNumber`. Pass `false` as the last argument to round the way this library does.

```javascript
const JSBI = require('jsbi');
const { TickMath, maxLiquidityForAmounts } = require('@uniswap/v3-sdk');

const { sqrtPriceX96 } = await pool.slot0();

const liquidity = maxLiquidityForAmounts(
    JSBI.BigInt(sqrtPriceX96.toString()),
    TickMath.getSqrtRatioAtTick(tickLower),
    TickMath.getSqrtRatioAtTick(tickUpper),
    ethers.utils.parseUnits('100', 6).toString(),  // token0: 100 USDT
    ethers.utils.parseEther('200').toString(),     // token1: 200 WVC
    false
);

console.log('Liquidity:', liquidity.toString());
```

For the reverse direction, build a `Position` from the same SDK and read `amount0` and `amount1`. See [Working with Uniswap SDK](../../sdk/utilities.md#working-with-uniswap-sdk).

## Related

- [NonfungiblePositionManager](../periphery/position-manager.md)
- [VinuSwapPool](../core/pool.md)
