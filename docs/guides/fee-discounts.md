# Fee Discounts

VinuSwap includes a dynamic fee system that can provide discounts based on token holdings.

## Overview

Pools do not hardcode discount rules. Each pool has a `feeManager` address, and
that manager decides the effective fee used during each swap. VinuSwap ships
three fee-manager patterns:

- `NoDiscount`: returns the pool base fee unchanged.
- `TieredDiscount`: checks a discount token balance and returns a reduced fee.
- `OverridableFeeManager`: forwards to a default fee manager unless a specific
  pool override is configured.

> **Live default on VinuChain (block 14680456, 2026-08-27):** every current-factory
> pool points at `OverridableFeeManager`
> (`0xA15770c5692646667c195446996e1fE9D210374c`), whose `defaultFeeManager()` is a
> **`NoDiscount`** deployment at `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be`, with
> no per-pool overrides. **Discounts are therefore inactive on all current pools.**
> `TieredDiscount` (`0x58818859dD0179498c530f549270F40fEB48579E`, tiers
> 100B/500B/1T/5T/10T VINU → 5/10/25/50/75%) is deployed but only routed by the
> six legacy pools. Running `configure:discount-defaults`
> (`set_default_discount_fee_manager.ts`) would activate it everywhere; that
> changes live economics and needs explicit confirmation. Always resolve the
> live manager as shown below rather than assuming either state.

The exact tiers are deployment configuration, not protocol constants. A live UI
should resolve the pool's effective fee manager before showing a discount.

## How It Works

1. User initiates a swap
2. Pool calls `feeManager.computeFee(baseFee)`
3. If the effective manager is `TieredDiscount`, it checks `tx.origin`'s token balance
4. Returns discounted fee based on tier
5. Swap executes with reduced fee

```
Base Fee: 0.30%
Configured Tier: balance >= deployment threshold, discount = 300 bps

Effective Fee = 0.30% * (1 - 0.03) = 0.291%
```

## Checking Your Discount

The examples use the provider, signer and token addresses from the [Executing Swaps setup](swapping.md#prerequisites). Before reading tiers, resolve the pool's effective manager:

```javascript
// Checks the bytecode for the function selector. Unlike a failed call, this
// cannot confuse an RPC error with a missing function.
async function hasFunction(address, signature) {
    const selector = ethers.utils.id(signature).slice(2, 10);
    return (await provider.getCode(address)).includes(selector);
}

// poolFeeManager is the pool's feeManager()
async function getEffectiveFeeManager(poolAddress, poolFeeManager) {
    if (!(await hasFunction(poolFeeManager, 'feeManagerOverride(address)'))) {
        return poolFeeManager;
    }

    const feeManager = new ethers.Contract(poolFeeManager, [
        'function feeManagerOverride(address) view returns (address)',
        'function defaultFeeManager() view returns (address)'
    ], provider);
    const override = await feeManager.feeManagerOverride(poolAddress);

    return override === ethers.constants.AddressZero
        ? await feeManager.defaultFeeManager()
        : override;
}
```

If the effective manager does not expose `token()`, `thresholds(uint256)`, and
`discounts(uint256)`, the pool should be displayed as having no active tiered
discount.

### Get Current Discount Tier

```javascript
async function readDiscountTiers(discountContract) {
    const tiers = [];

    // TieredDiscount has no getter for the number of tiers: it is in storage slot 2
    const tierCount = Number(await provider.getStorageAt(discountContract.address, 2));
    for (let i = 0; i < tierCount; i++) {
        tiers.push({
            threshold: await discountContract.thresholds(i),
            discountBps: await discountContract.discounts(i)
        });
    }

    return tiers;
}

async function getMyDiscount(discountContract, signerAddress) {
    const discountTokenAddress = await discountContract.token();
    const discountToken = new ethers.Contract(
        discountTokenAddress,
        ['function balanceOf(address) view returns (uint256)'],
        provider
    );
    const myBalance = await discountToken.balanceOf(signerAddress);
    const tiers = await readDiscountTiers(discountContract);

    // Find applicable tier
    let myDiscount = 0;
    for (const tier of tiers) {
        if (myBalance.gte(tier.threshold)) {
            myDiscount = tier.discountBps;
        } else {
            break;
        }
    }

    return {
        balance: myBalance,
        discountBps: myDiscount,
        discountPercent: myDiscount / 100,
        tiers
    };
}

// Usage: the pool's effective manager must be a TieredDiscount
const discountContract = new ethers.Contract(
    await getEffectiveFeeManager(poolAddress, poolFeeManager),
    [
        'function token() view returns (address)',
        'function thresholds(uint256) view returns (uint256)',
        'function discounts(uint256) view returns (uint16)'
    ],
    provider
);
const { discountPercent } = await getMyDiscount(discountContract, signer.address);
console.log(`Your fee discount: ${discountPercent}%`);
```

### Calculate Effective Fee

```javascript
function calculateEffectiveFee(baseFee, discountBps) {
    // baseFee in hundredths of bips (3000 = 0.3%)
    // discountBps in basis points (300 = 3%)
    return Math.floor(baseFee * (10000 - discountBps) / 10000);  // the contract rounds down
}

// Example
const baseFee = 3000;  // 0.3%
const discount = 300;   // 3%
const effectiveFee = calculateEffectiveFee(baseFee, discount);
// effectiveFee = 2910 (0.291%)
```

## Estimating Savings

### Per-Swap Savings

```javascript
function estimateSwapSavings(poolFee, amountIn, discountBps) {
    // Calculate fee amounts
    const baseFeeAmount = amountIn.mul(poolFee).div(1000000);
    const discountedFeeAmount = baseFeeAmount.mul(10000 - discountBps).div(10000);
    const savings = baseFeeAmount.sub(discountedFeeAmount);

    return {
        baseFee: baseFeeAmount,
        discountedFee: discountedFeeAmount,
        savings,
        savingsPercent: discountBps / 100
    };
}
```

### Annual Savings Projection

```javascript
function projectAnnualSavings(
    avgSwapSize,
    swapsPerMonth,
    baseFeePercent,
    discountPercent
) {
    const monthlyVolume = avgSwapSize * swapsPerMonth;
    const annualVolume = monthlyVolume * 12;

    const baseFees = annualVolume * (baseFeePercent / 100);
    const discountedFees = baseFees * (1 - discountPercent / 100);
    const annualSavings = baseFees - discountedFees;

    return {
        annualVolume,
        baseFees,
        discountedFees,
        annualSavings
    };
}

// Example: $10,000 swaps, 20x/month, 0.3% fee, 3% discount
const projection = projectAnnualSavings(10000, 20, 0.3, 3);
// annualSavings = $216 per year
```

## Acquiring Discount Tokens

### Buy on VinuSwap

Use `swapExactOutputSingle` from [Executing Swaps](swapping.md#exact-output-single). It quotes the input, caps it with a slippage limit and approves the router:

```javascript
// The live discount token is VINU, and its WVC pool has the 1% fee
await swapExactOutputSingle(WVC, DISCOUNT_TOKEN, 10000, amountToBuy);
```

### Calculate Breakeven

```javascript
function calculateBreakeven(
    tokenPrice,
    tokensNeeded,
    annualSavings
) {
    const investment = tokenPrice * tokensNeeded;
    const breakEvenMonths = investment / (annualSavings / 12);

    return {
        investment,
        annualSavings,
        breakEvenMonths,
        breakEvenYears: breakEvenMonths / 12
    };
}

// Example using a threshold read from the live discount contract
const tier = (await readDiscountTiers(discountContract))[0];
const discountToken = new ethers.Contract(
    await discountContract.token(),
    ['function decimals() view returns (uint8)'],
    provider
);
const tokenDecimals = await discountToken.decimals();
const { annualSavings } = projectAnnualSavings(10000, 20, 0.3, tier.discountBps / 100);
const breakeven = calculateBreakeven(
    0.00000001,  // example token price in USD
    Number(ethers.utils.formatUnits(tier.threshold, tokenDecimals)),
    annualSavings
);
console.log(`Break-even: ${breakeven.breakEvenYears.toFixed(1)} years`);
```

## Pool-Specific Discounts

`OverridableFeeManager` can route each pool to a different manager, so check the pool's effective one:

```javascript
async function poolHasDiscounts(pool) {
    const feeManager = await getEffectiveFeeManager(pool.address, await pool.feeManager());

    // TieredDiscount exposes its tiers; NoDiscount does not
    return hasFunction(feeManager, 'thresholds(uint256)');
}
```

## Smart Wallet Caveat

`TieredDiscount.computeFee()` uses `tx.origin`, while `computeFeeFor()` accepts
an arbitrary address for quoting or UI display. This means contract wallets,
aggregators, relayers, and account-abstraction flows may not receive the same
discount a UI predicts for the connected account unless the transaction origin
actually holds the discount token.

## Discount Tiers Visualization

Render the current on-chain configuration instead of assuming fixed thresholds:

```javascript
async function getDiscountTierRows(discountContract) {
    const tiers = await readDiscountTiers(discountContract);

    return tiers.map((tier) => ({
        threshold: tier.threshold.toString(),
        discountPercent: tier.discountBps / 100
    }));
}
```

## Best Practices

### 1. Check Before Trading

Always check your discount tier before large trades:

```javascript
async function swapWithDiscountInfo(tokenIn, tokenOut, fee, amountIn, discountContract) {
    // Get discount info
    const { discountPercent } = await getMyDiscount(discountContract, signer.address);

    console.log(`Your discount: ${discountPercent}%`);

    // Calculate effective fee
    const effectiveFee = fee * (100 - discountPercent) / 100;
    console.log(`Effective fee: ${effectiveFee / 10000}%`);

    // Proceed with swap
    // ...
}
```

### 2. Maintain Balance

Remember that discounts are checked at swap time:

```javascript
// Warning system for low balance
async function checkDiscountStatus(discountContract) {
    const { balance, discountBps, tiers } = await getMyDiscount(discountContract, signer.address);

    console.log(`Current discount: ${discountBps / 100}%`);

    // Check if close to dropping a tier.
    for (let i = tiers.length - 1; i >= 0; i--) {
        if (balance.gte(tiers[i].threshold)) {
            const buffer = balance.sub(tiers[i].threshold);
            const bufferPercent = buffer.mul(100).div(tiers[i].threshold);

            if (bufferPercent.lt(10)) {
                console.warn(
                    `Warning: You're within 10% of dropping to a lower discount tier!`
                );
            }
            break;
        }
    }
}
```

## Related

- [TieredDiscount Reference](../reference/fees/tiered-discount.md)
- [Fee Management Overview](../reference/fees/overview.md)
- [Executing Swaps](swapping.md)
