# SDK Overview

The VinuSwap SDK provides a TypeScript interface for interacting with VinuSwap contracts.

## Features

- **Pool Interaction** - Query pool state and execute swaps
- **Position Management** - Create, modify, and close liquidity positions
- **Quote Generation** - Get expected swap amounts
- **Price Utilities** - Convert between price ratios and `sqrtPriceX96`

## Location

This reference SDK is located in the `sdk/` directory. It is a reference
implementation; the npm package the frontend runs is `vinuswap-sdk` from a
separate repository — see [Installation](installation.md) for the behavioural
differences.

```
sdk/
├── core.ts        # Main VinuSwap class
├── utils.ts       # Price and math utilities
└── abi/
    └── ERC20.json # Token ABI
```

## Quick Start

```typescript
import VinuSwap from './sdk/core';

// Create SDK instance
const vinuSwap = await VinuSwap.create(
    tokenA,             // Token A address
    tokenB,             // Token B address
    poolAddress,        // Pool contract address
    quoterAddress,      // Quoter contract address
    routerAddress,      // Router contract address
    positionManagerAddress,  // Position manager address
    provider            // ethers provider
);

// Connect signer for transactions
const connected = vinuSwap.connect(signer);

// Execute swap (the router must already be approved to spend tokenIn)
const tx = await connected.swapExactInput(
    tokenIn,
    tokenOut,
    amountIn,
    minAmountOut,
    recipient,
    deadline
);
```

## Dependencies

- **ethers.js** - Ethereum interaction
- **@uniswap/v3-sdk** - Price calculations and math
- **@uniswap/sdk-core** - Token, price and percentage types
- **jsbi** - Big integers for the Uniswap SDK
- **bignumber.js** - Decimal maths for price encoding

## Type Safety

The SDK is written in TypeScript. Methods that send a transaction return `Promise<ethers.ContractTransaction>` as soon as it is submitted, so call `.wait()` before relying on its effects. Swap quotes return `Promise<string>`; liquidity quotes return `Promise<[BigNumber, BigNumber]>`. See the [VinuSwap class reference](vinuswap-class.md) for every method.

## Next Steps

- [Installation](installation.md)
- [VinuSwap Class](vinuswap-class.md)
- [Utilities](utilities.md)
- [Examples](examples.md)
