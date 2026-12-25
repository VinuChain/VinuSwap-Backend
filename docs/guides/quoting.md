# Using the Quoter

The VinuSwapQuoter simulates swaps to provide expected amounts without executing on-chain.

## Overview

The quoter helps you:
- Get expected output amounts before swapping
- Calculate required input for exact output swaps
- Estimate gas costs
- Compare routes

## Prerequisites

The examples use the provider, `quoter` and token addresses from the [Executing Swaps setup](swapping.md#prerequisites).

## Basic Quoting

### Quote Exact Input (Single Hop)

```javascript
async function quoteExactInputSingle(tokenIn, tokenOut, fee, amountIn) {
    // IMPORTANT: Use callStatic for view-like behavior
    // IQuoterV2 uses struct parameters
    const [amountOut, sqrtPriceX96After, ticksCrossed, gasEstimate] =
        await quoter.callStatic.quoteExactInputSingle({
            tokenIn,
            tokenOut,
            amountIn,
            fee,
            sqrtPriceLimitX96: 0
        });

    return {
        amountOut,
        sqrtPriceX96After,
        ticksCrossed,
        gasEstimate
    };
}

// Usage
const quote = await quoteExactInputSingle(
    WVC,
    USDT,
    3000,
    ethers.utils.parseEther('1')
);

console.log('Expected output:', ethers.utils.formatUnits(quote.amountOut, 6), 'USDT');
```

### Quote Exact Output (Single Hop)

```javascript
async function quoteExactOutputSingle(tokenIn, tokenOut, fee, amountOut) {
    // IQuoterV2 uses struct parameters
    const [amountIn, sqrtPriceX96After, ticksCrossed, gasEstimate] =
        await quoter.callStatic.quoteExactOutputSingle({
            tokenIn,
            tokenOut,
            amount: amountOut,
            fee,
            sqrtPriceLimitX96: 0
        });

    return {
        amountIn,
        sqrtPriceX96After,
        ticksCrossed,
        gasEstimate
    };
}

// Usage: How much WVC needed for 2000 USDT?
const quote = await quoteExactOutputSingle(
    WVC,
    USDT,
    3000,
    ethers.utils.parseUnits('2000', 6)
);

console.log('Required input:', ethers.utils.formatEther(quote.amountIn), 'WVC');
```

## Multi-Hop Quoting

### Path Encoding

Use `encodePath` from the [Path library page](../reference/libraries/path.md#javascript-implementation):

```javascript
// WVC → USDT → TOKEN_C
const path = encodePath([WVC, USDT, TOKEN_C], [3000, 500]);
```

### Quote Multi-Hop Exact Input

```javascript
async function quoteExactInput(path, amountIn) {
    const [amountOut, sqrtPriceX96AfterList, ticksCrossedList, gasEstimate] =
        await quoter.callStatic.quoteExactInput(path, amountIn);

    return {
        amountOut,
        hops: sqrtPriceX96AfterList.map((price, i) => ({
            sqrtPriceX96After: price,
            ticksCrossed: ticksCrossedList[i]
        })),
        gasEstimate
    };
}
```

### Quote Multi-Hop Exact Output

**Note:** Path is reversed for exact output.

```javascript
async function quoteExactOutput(tokenPath, fees, amountOut) {
    // Reverse for exact output
    const reversedPath = encodePath(
        [...tokenPath].reverse(),
        [...fees].reverse()
    );

    const [amountIn, sqrtPriceX96AfterList, ticksCrossedList, gasEstimate] =
        await quoter.callStatic.quoteExactOutput(reversedPath, amountOut);

    return { amountIn, gasEstimate };
}
```

## Route Comparison

### Find Best Route

```javascript
// MIN_SQRT_RATIO + 1 and MAX_SQRT_RATIO - 1: a pool stops here when it runs out of liquidity
const PRICE_ENDS = ['4295128740', '1461446703485210103287273052203988822378723970341'];
const ranOut = (prices) => prices.some((price) => PRICE_ENDS.includes(price.toString()));

async function findBestRoute(tokenIn, tokenOut, amountIn) {
    const routes = [
        // Direct routes with different fee tiers
        { path: [tokenIn, tokenOut], fees: [500] },   // 0.05%
        { path: [tokenIn, tokenOut], fees: [3000] },  // 0.3%
        { path: [tokenIn, tokenOut], fees: [10000] }, // 1%

        // Two-hop routes
        { path: [tokenIn, WVC, tokenOut], fees: [3000, 3000] },
        { path: [tokenIn, USDT, tokenOut], fees: [500, 500] },
        { path: [tokenIn, WVC, tokenOut], fees: [500, 3000] },
    ];

    const results = [];
    let lastError;

    for (const route of routes) {
        try {
            let amountOut, prices, gasEstimate;

            if (route.path.length === 2) {
                let price;
                [amountOut, price, , gasEstimate] = await quoter.callStatic.quoteExactInputSingle({
                    tokenIn: route.path[0],
                    tokenOut: route.path[1],
                    amountIn,
                    fee: route.fees[0],
                    sqrtPriceLimitX96: 0
                });
                prices = [price];
            } else {
                const path = encodePath(route.path, route.fees);
                [amountOut, prices, , gasEstimate] = await quoter.callStatic.quoteExactInput(
                    path, amountIn
                );
            }

            // Skip a route that cannot take all of amountIn
            if (ranOut(prices)) continue;

            results.push({
                route,
                amountOut,
                gasEstimate
            });
        } catch (e) {
            // No such pool, no liquidity, or an RPC failure
            lastError = e;
        }
    }

    if (results.length === 0) {
        throw new Error('No route found', { cause: lastError });
    }

    // Sort by output amount (descending)
    results.sort((a, b) => b.amountOut.sub(a.amountOut).gt(0) ? 1 : -1);

    return results;
}
```

A pool that runs out of liquidity partway does not make an exact-input quote fail. Without the `ranOut` check, this function could return a route that [cannot take the full amount](../reference/periphery/quoter.md#partial-quotes).

### Compare Gas Costs

```javascript
async function compareRoutesWithGas(tokenIn, tokenOut, amountIn) {
    const routes = await findBestRoute(tokenIn, tokenOut, amountIn);
    const gasPrice = await provider.getGasPrice();

    return routes.map(r => ({
        ...r,
        gasCostWei: r.gasEstimate.mul(gasPrice),
        gasCostVC: ethers.utils.formatEther(r.gasEstimate.mul(gasPrice)),
        // Net output = amountOut - gasCost (if output is VC)
        netOutput: r.amountOut.sub(r.gasEstimate.mul(gasPrice))
    }));
}
```

## Price Impact Calculation

### Calculate Price Impact

Compare the pool price before the swap with `sqrtPriceX96After` from the quote. The result is how far the swap moves the pool price, in percent.

```javascript
const factory = new ethers.Contract(
    '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
    ['function getPool(address, address, uint24) view returns (address)'],
    provider
);

async function getPriceImpact(tokenIn, tokenOut, fee, sqrtPriceX96After) {
    const pool = new ethers.Contract(
        await factory.getPool(tokenIn, tokenOut, fee),
        ['function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint8, bool)'],
        provider
    );
    const { sqrtPriceX96 } = await pool.slot0();

    // price = (sqrtPriceX96 / 2^96)^2, so 2^96 cancels out of the ratio
    const sqrtRatio = Number(sqrtPriceX96After) / Number(sqrtPriceX96);
    return Math.abs(sqrtRatio ** 2 - 1) * 100;
}
```

### Warning Thresholds

```javascript
function getPriceImpactSeverity(impact) {
    if (impact < 0.1) return { level: 'low', color: 'green' };
    if (impact < 1) return { level: 'medium', color: 'yellow' };
    if (impact < 5) return { level: 'high', color: 'orange' };
    return { level: 'severe', color: 'red' };
}
```

## Building a Quote Interface

### Full Quote Function

```javascript
async function getFullQuote(
    tokenIn,
    tokenOut,
    amountIn,
    slippagePercent = 0.5
) {
    // Find best route
    const [best] = await findBestRoute(tokenIn, tokenOut, amountIn);

    // Calculate slippage
    const slippageBps = Math.round(slippagePercent * 100);
    const minAmountOut = best.amountOut.mul(10000 - slippageBps).div(10000);

    // Get gas cost
    const gasPrice = await provider.getGasPrice();
    const gasCostWei = best.gasEstimate.mul(gasPrice);

    return {
        route: best.route,
        amountIn,
        expectedOutput: best.amountOut,
        minimumOutput: minAmountOut,
        slippage: slippagePercent,
        gasEstimate: best.gasEstimate,
        gasCostWei,
        gasCostVC: ethers.utils.formatEther(gasCostWei)
    };
}
```

### React Hook Example

```javascript
function useQuote(tokenIn, tokenOut, amountIn) {
    const [quote, setQuote] = useState(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);

    useEffect(() => {
        if (!tokenIn || !tokenOut || !amountIn || amountIn.isZero()) {
            setQuote(null);
            return;
        }

        const fetchQuote = async () => {
            setLoading(true);
            setError(null);

            try {
                const result = await getFullQuote(tokenIn, tokenOut, amountIn);
                setQuote(result);
            } catch (e) {
                setError(e.message);
            } finally {
                setLoading(false);
            }
        };

        // Debounce
        const timeoutId = setTimeout(fetchQuote, 300);
        return () => clearTimeout(timeoutId);
    }, [tokenIn, tokenOut, amountIn?.toString()]);

    return { quote, loading, error };
}
```

## Error Handling

```javascript
async function safeQuote(tokenIn, tokenOut, fee, amountIn) {
    try {
        const result = await quoter.callStatic.quoteExactInputSingle({
            tokenIn,
            tokenOut,
            amountIn,
            fee,
            sqrtPriceLimitX96: 0
        });
        return { success: true, ...result };
    } catch (error) {
        return { success: false, error: error.message };
    }
}
```

## Caching Quotes

```javascript
class QuoteCache {
    constructor(ttlMs = 10000) {
        this.cache = new Map();
        this.ttl = ttlMs;
    }

    getCacheKey(tokenIn, tokenOut, fee, amountIn) {
        return `${tokenIn}-${tokenOut}-${fee}-${amountIn.toString()}`;
    }

    async getQuote(tokenIn, tokenOut, fee, amountIn) {
        const key = this.getCacheKey(tokenIn, tokenOut, fee, amountIn);

        const cached = this.cache.get(key);
        if (cached && Date.now() - cached.timestamp < this.ttl) {
            return cached.data;
        }

        const [amountOut, priceAfter, ticks, gas] =
            await quoter.callStatic.quoteExactInputSingle({
                tokenIn,
                tokenOut,
                amountIn,
                fee,
                sqrtPriceLimitX96: 0
            });

        const data = { amountOut, priceAfter, ticks, gas };
        this.cache.set(key, { data, timestamp: Date.now() });

        return data;
    }
}
```

## Best Practices

1. **Always use `callStatic`** - Quoter functions are not `view`, so a plain call sends a real transaction
2. **Cache quotes** - Reduce RPC calls for repeated queries
3. **Handle failures gracefully** - Routes may not exist
4. **Consider gas costs** - For small trades, multi-hop may not be worth it
5. **Update quotes before execution** - Prices change rapidly

## Related

- [VinuSwapQuoter Reference](../reference/periphery/quoter.md)
- [Executing Swaps](swapping.md)
