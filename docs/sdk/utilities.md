# Utilities

Helper functions for price calculations and conversions.

**Source:** `sdk/utils.ts`

## Price Encoding

### encodePrice

Converts a decimal price ratio to sqrtPriceX96 format.

```typescript
function encodePrice(ratio: string): BigNumber
```

**Parameters:**
- `ratio` - Decimal price ratio as a string: raw token1 units per raw token0 unit, not adjusted for token decimals

**Returns:**
- `BigNumber` - sqrtPriceX96 format

**Example:**

```typescript
import { encodePrice } from './sdk/utils';

// USDT (token0, 6 decimals) / WVC (token1, 18 decimals) at 2 WVC per USDT:
// 2 * 10^(18 - 6)
const sqrtPriceX96 = encodePrice('2000000000000');
```

**Note:** The ratio parameter is a string to preserve precision for very large or very small numbers.

---

### decodePrice

Converts sqrtPriceX96 to a decimal price ratio.

```typescript
function decodePrice(price: BigNumber): string
```

**Parameters:**
- `price` - Price in sqrtPriceX96 (Q64.96) format

**Returns:**
- `string` - Decimal price ratio (raw token1 units per raw token0 unit) as a string

**Example:**

```typescript
import { decodePrice } from './sdk/utils';

const price = decodePrice(sqrtPriceX96);
console.log('Price:', price); // about 2e12 for the encodePrice example above
```

**Note:** Returns a string to preserve precision.

---

## Custom Tick Spacing

### withCustomTickSpacing

Temporarily overrides the Uniswap SDK's tick spacing for a fee tier while executing a function.

```typescript
async function withCustomTickSpacing<T>(
    fee: number,
    tickSpacing: number,
    f: (() => Promise<T>) | (() => T)
): Promise<T>
```

**Parameters:**
- `fee` - Fee tier (e.g., 500, 3000, 10000)
- `tickSpacing` - Custom tick spacing to use
- `f` - Function to execute with the custom tick spacing

**Returns:**
- `Promise<T>` - Result of the function execution

**Example:**

```typescript
import { withCustomTickSpacing } from './sdk/utils';
import { Position } from '@uniswap/v3-sdk';

// A pool with fee 25 and tick spacing 2, which the Uniswap SDK does not know
const position = await withCustomTickSpacing(25, 2, () => {
    return Position.fromAmounts({
        pool,
        tickLower: -60,
        tickUpper: 60,
        amount0: amount0.toString(),
        amount1: amount1.toString(),
        useFullPrecision: true
    });
});
```

Calls for the same fee run one at a time. Inside `f`, don't await or return `withCustomTickSpacing` for that fee, or these `VinuSwap` methods on a pool with that fee: `mint`, `quoteMint`, `positionAmount0`, `positionAmount1`, `positionPriceBounds`, `quoteIncreaseLiquidity` and `quoteDecreaseLiquidity`. Each call would wait for the other forever.

**Use Case:**

VinuSwap allows custom tick spacing per pool, unlike Uniswap V3 which has fixed tick spacing per fee tier. This utility lets you use the Uniswap SDK with VinuSwap's custom configurations.

---

## FixedMathBN

A bignumber.js instance configured for high-precision decimal math.

```typescript
const FixedMathBN = bn.clone({ DECIMAL_PLACES: 40, EXPONENTIAL_AT: 999999 });
```

**Configuration:**
- `DECIMAL_PLACES: 40` - 40 decimal places of precision
- `EXPONENTIAL_AT: 999999` - Prevents scientific notation for large numbers

**Example:**

```typescript
import { FixedMathBN } from './sdk/utils';

console.log(new FixedMathBN(1).dividedBy(3).toString()); // 40 decimal places
```

---

## Usage Examples

### Working with Uniswap SDK

```typescript
import { BigNumber } from 'ethers';
import { withCustomTickSpacing } from './sdk/utils';
import { Pool, Position, TickMath, nearestUsableTick } from '@uniswap/v3-sdk';
import { Token } from '@uniswap/sdk-core';
import JSBI from 'jsbi';

async function createPosition(
    token0: Token,
    token1: Token,
    fee: number,
    tickSpacing: number,
    sqrtPriceX96: BigNumber,
    tickLower: number,
    tickUpper: number,
    amount0: BigNumber,
    amount1: BigNumber
) {
    return withCustomTickSpacing(fee, tickSpacing, () => {
        // Create pool instance
        const pool = new Pool(
            token0,
            token1,
            fee,
            sqrtPriceX96.toString(),
            '0', // liquidity (not needed for position creation)
            TickMath.getTickAtSqrtRatio(JSBI.BigInt(sqrtPriceX96.toString()))
        );

        // Snap ticks to valid values
        const tickLowerUsable = nearestUsableTick(tickLower, tickSpacing);
        const tickUpperUsable = nearestUsableTick(tickUpper, tickSpacing);

        // Create position
        return Position.fromAmounts({
            pool,
            tickLower: tickLowerUsable,
            tickUpper: tickUpperUsable,
            amount0: amount0.toString(),
            amount1: amount1.toString(),
            useFullPrecision: true
        });
    });
}
```

### Price Calculations with FixedMathBN

```typescript
import { FixedMathBN } from './sdk/utils';
import { BigNumber } from 'ethers';

// Convert sqrtPriceX96 to human-readable price manually
function sqrtPriceX96ToPrice(
    sqrtPriceX96: BigNumber,
    decimals0: number,
    decimals1: number
): string {
    const Q96 = new FixedMathBN(2).pow(96);
    const sqrtPrice = new FixedMathBN(sqrtPriceX96.toString());

    // price = (sqrtPrice / 2^96)^2
    const price = sqrtPrice.dividedBy(Q96).pow(2);

    // Adjust for decimal differences
    const decimalAdjustment = new FixedMathBN(10).pow(decimals0 - decimals1);
    const adjustedPrice = price.multipliedBy(decimalAdjustment);

    return adjustedPrice.toString();
}

// Example: USDT (token0, 6 decimals) / WVC (token1, 18 decimals)
const humanPrice = sqrtPriceX96ToPrice(sqrtPriceX96, 6, 18);
console.log('Price:', humanPrice, 'WVC per USDT');
```

## Relationship to Uniswap SDK

The VinuSwap SDK utilities are designed to work alongside the Uniswap V3 SDK. For additional functionality like:

- Tick math (`nearestUsableTick`, `priceToClosestTick`, etc.)
- Path encoding for multi-hop swaps
- Liquidity calculations
- Position management

Use the `@uniswap/v3-sdk` package directly. Code that builds a
`Position`, computes its slippage amounts, simulates swaps on a `Pool` or builds a `Pool`
from a tick list needs `withCustomTickSpacing`; functions that take the tick spacing as
an argument, such as `nearestUsableTick`, do not.

## Related

- [VinuSwap Class](vinuswap-class.md)
- [Installation](installation.md)
- [Examples](examples.md)
- [@uniswap/v3-sdk Documentation](https://docs.uniswap.org/sdk/v3/overview)
