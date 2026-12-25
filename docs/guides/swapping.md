# Executing Swaps

This guide covers implementing token swaps through VinuSwap.

## Overview

VinuSwap supports four swap types:

| Type | Description |
|------|-------------|
| `exactInputSingle` | Swap exact input for minimum output (single pool) |
| `exactInput` | Swap exact input for minimum output (multi-hop) |
| `exactOutputSingle` | Swap maximum input for exact output (single pool) |
| `exactOutput` | Swap maximum input for exact output (multi-hop) |

## Prerequisites

```javascript
const { ethers } = require('ethers');

// Contract addresses
const SWAP_ROUTER = '0x48f450475a8b501A7480C1Fd02935a7327F713Ad';
const QUOTER = '0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C';
const WVC = '0xEd8c5530a0A086a12f57275728128a60DFf04230';   // Wrapped VC (native token)
const USDT = '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41';  // USDT on VinuChain

// ABIs
const routerABI = require('./abi/SwapRouter.json');
const quoterABI = require('./abi/VinuSwapQuoter.json');
const erc20ABI = require('./abi/ERC20.json');

// Connect to provider
const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
const signer = new ethers.Wallet(PRIVATE_KEY, provider);

// Contract instances
const router = new ethers.Contract(SWAP_ROUTER, routerABI, signer);
const quoter = new ethers.Contract(QUOTER, quoterABI, provider);
```

## Single Swaps

### Exact Input Single

Swap a known amount of input tokens for a minimum amount of output tokens.

```javascript
async function swapExactInputSingle(
    tokenIn,
    tokenOut,
    fee,
    amountIn,
    slippagePercent = 0.5
) {
    // 1. Get quote (IQuoterV2 uses struct parameters)
    const [quotedAmountOut] = await quoter.callStatic.quoteExactInputSingle({
        tokenIn,
        tokenOut,
        amountIn,
        fee,
        sqrtPriceLimitX96: 0
    });

    // 2. Calculate minimum output with slippage
    const slippageBps = Math.round(slippagePercent * 100);
    const amountOutMinimum = quotedAmountOut.mul(10000 - slippageBps).div(10000);

    // 3. Approve router (if not already)
    const token = new ethers.Contract(tokenIn, erc20ABI, signer);
    const allowance = await token.allowance(signer.address, router.address);
    if (allowance.lt(amountIn)) {
        await (await token.approve(router.address, ethers.constants.MaxUint256)).wait();
    }

    // 4. Execute swap
    const params = {
        tokenIn,
        tokenOut,
        fee,
        recipient: signer.address,
        deadline: Math.floor(Date.now() / 1000) + 1800,  // 30 minutes
        amountIn,
        amountOutMinimum,
        sqrtPriceLimitX96: 0
    };

    const tx = await router.exactInputSingle(params);
    const receipt = await tx.wait();

    return receipt;
}

// Usage: Swap 1 WVC for USDT
const amountIn = ethers.utils.parseEther('1');
await swapExactInputSingle(WVC, USDT, 3000, amountIn);
```

### Exact Output Single

Swap a maximum amount of input tokens for a known amount of output tokens.

```javascript
async function swapExactOutputSingle(
    tokenIn,
    tokenOut,
    fee,
    amountOut,
    slippagePercent = 0.5
) {
    // 1. Get quote for required input (IQuoterV2 uses struct parameters)
    const [quotedAmountIn] = await quoter.callStatic.quoteExactOutputSingle({
        tokenIn,
        tokenOut,
        amount: amountOut,
        fee,
        sqrtPriceLimitX96: 0
    });

    // 2. Calculate maximum input with slippage
    const slippageBps = Math.round(slippagePercent * 100);
    const amountInMaximum = quotedAmountIn.mul(10000 + slippageBps).div(10000);

    // 3. Approve router
    const token = new ethers.Contract(tokenIn, erc20ABI, signer);
    await (await token.approve(router.address, amountInMaximum)).wait();

    // 4. Execute swap
    const params = {
        tokenIn,
        tokenOut,
        fee,
        recipient: signer.address,
        deadline: Math.floor(Date.now() / 1000) + 1800,
        amountOut,
        amountInMaximum,
        sqrtPriceLimitX96: 0
    };

    const tx = await router.exactOutputSingle(params);
    const receipt = await tx.wait();

    return receipt;
}

// Usage: Get exactly 2000 USDT
const amountOut = ethers.utils.parseUnits('2000', 6);
await swapExactOutputSingle(WVC, USDT, 3000, amountOut);
```

The router pulls only the ERC-20 input it needs, so there is nothing to refund. Only VC sent with the call needs `refundETH` (see [Swapping with Native Token](#swapping-with-native-token-vc)).

## Multi-Hop Swaps

### Path Encoding

Multi-hop swaps use an encoded path. The examples below use `encodePath` from the [Path library page](../reference/libraries/path.md#javascript-implementation):

```javascript
// Example: WVC → USDT → TOKEN_C
const path = encodePath(
    [WVC, USDT, TOKEN_C],
    [3000, 500]  // WVC/USDT 0.3%, USDT/TOKEN_C 0.05%
);
```

### Exact Input Multi-Hop

```javascript
// MIN_SQRT_RATIO + 1 and MAX_SQRT_RATIO - 1: a pool stops here when it runs out of liquidity
const PRICE_ENDS = ['4295128740', '1461446703485210103287273052203988822378723970341'];
const ranOut = (prices) => prices.some((price) => PRICE_ENDS.includes(price.toString()));

async function swapExactInput(
    tokens,
    fees,
    amountIn,
    slippagePercent = 0.5
) {
    const path = encodePath(tokens, fees);

    // 1. Get quote
    const [quotedAmountOut, prices] = await quoter.callStatic.quoteExactInput(
        path,
        amountIn
    );

    // Without this check, tokens a later pool cannot take stay in the router,
    // where anyone can withdraw them. amountOutMinimum does not prevent it.
    if (ranOut(prices)) throw new Error('A pool on this route cannot take the full amount');

    // 2. Calculate minimum output
    const slippageBps = Math.round(slippagePercent * 100);
    const amountOutMinimum = quotedAmountOut.mul(10000 - slippageBps).div(10000);

    // 3. Approve router for input token
    const tokenIn = new ethers.Contract(tokens[0], erc20ABI, signer);
    await (await tokenIn.approve(router.address, amountIn)).wait();

    // 4. Execute swap
    const params = {
        path,
        recipient: signer.address,
        deadline: Math.floor(Date.now() / 1000) + 1800,
        amountIn,
        amountOutMinimum
    };

    const tx = await router.exactInput(params);
    return await tx.wait();
}

// Usage: Swap WVC → USDT → TOKEN_C
await swapExactInput(
    [WVC, USDT, TOKEN_C],
    [3000, 500],
    ethers.utils.parseEther('1')
);
```

### Exact Output Multi-Hop

**Note:** For exact output, the path is encoded in **reverse order**.

```javascript
async function swapExactOutput(
    tokens,     // In order: input → ... → output
    fees,
    amountOut,
    slippagePercent = 0.5
) {
    // Reverse path for exact output
    const reversedTokens = [...tokens].reverse();
    const reversedFees = [...fees].reverse();
    const path = encodePath(reversedTokens, reversedFees);

    // 1. Get quote
    const [quotedAmountIn] = await quoter.callStatic.quoteExactOutput(
        path,
        amountOut
    );

    // 2. Calculate maximum input
    const slippageBps = Math.round(slippagePercent * 100);
    const amountInMaximum = quotedAmountIn.mul(10000 + slippageBps).div(10000);

    // 3. Approve router
    const tokenIn = new ethers.Contract(tokens[0], erc20ABI, signer);
    await (await tokenIn.approve(router.address, amountInMaximum)).wait();

    // 4. Execute swap
    const params = {
        path,
        recipient: signer.address,
        deadline: Math.floor(Date.now() / 1000) + 1800,
        amountOut,
        amountInMaximum
    };

    const tx = await router.exactOutput(params);
    return await tx.wait();
}
```

## Swapping with Native Token (VC)

### VC → Token

Use the WVC address as `tokenIn`, send the VC as `value`, and add `refundETH` to the same `multicall`. VC left in the router can be taken by anyone. See [Swap VC for Tokens](../reference/periphery/swap-router.md#swap-vc-for-tokens).

### Token → VC

Swap to WVC with the zero address as recipient, which keeps the WVC in the router, and unwrap it with `unwrapWETH9` in the same `multicall`. See [Swap Tokens for VC](../reference/periphery/swap-router.md#swap-tokens-for-vc).

## Using Permit for Gasless Approvals

If the token supports ERC-20 Permit (EIP-2612):

```javascript
async function swapWithPermit(tokenIn, tokenOut, fee, amountIn, slippagePercent = 0.5) {
    const token = new ethers.Contract(tokenIn, [
        'function name() view returns (string)',
        'function nonces(address owner) view returns (uint256)'
    ], provider);

    // Quote, then calculate minimum output with slippage
    const [quotedAmountOut] = await quoter.callStatic.quoteExactInputSingle({
        tokenIn,
        tokenOut,
        amountIn,
        fee,
        sqrtPriceLimitX96: 0
    });
    const slippageBps = Math.round(slippagePercent * 100);
    const amountOutMinimum = quotedAmountOut.mul(10000 - slippageBps).div(10000);

    // Sign permit
    const deadline = Math.floor(Date.now() / 1000) + 1800;
    const nonce = await token.nonces(signer.address);

    const domain = {
        name: await token.name(),
        version: '1',  // must match the token's EIP-712 domain
        chainId: await signer.getChainId(),
        verifyingContract: token.address
    };

    const types = {
        Permit: [
            { name: 'owner', type: 'address' },
            { name: 'spender', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' }
        ]
    };

    const value = {
        owner: signer.address,
        spender: router.address,
        value: amountIn,
        nonce,
        deadline
    };

    const signature = await signer._signTypedData(domain, types, value);
    const { v, r, s } = ethers.utils.splitSignature(signature);

    // Multicall: permit + swap. selfPermitIfNecessary skips the permit if someone
    // already submitted it; selfPermit would revert the whole call.
    const calls = [
        router.interface.encodeFunctionData('selfPermitIfNecessary', [
            tokenIn, amountIn, deadline, v, r, s
        ]),
        router.interface.encodeFunctionData('exactInputSingle', [{
            tokenIn,
            tokenOut,
            fee,
            recipient: signer.address,
            deadline,
            amountIn,
            amountOutMinimum,
            sqrtPriceLimitX96: 0
        }])
    ];

    const tx = await router.multicall(calls);
    return await tx.wait();
}
```

## Finding the Best Route

See [Find Best Route](quoting.md#find-best-route) in the quoter guide.

## Error Handling

```javascript
async function safeSwap(params) {
    try {
        const tx = await router.exactInputSingle(params);
        return await tx.wait();
    } catch (error) {
        if (error.message.includes('Too little received')) {
            throw new Error('Slippage tolerance exceeded', { cause: error });
        }
        if (error.message.includes('Transaction too old')) {
            throw new Error('Transaction deadline exceeded', { cause: error });
        }
        if (error.message.includes('STF')) {
            throw new Error('Insufficient token balance or allowance', { cause: error });
        }
        throw error;
    }
}
```

## Next Steps

- [Providing Liquidity](providing-liquidity.md)
- [Using the Quoter](quoting.md)
- [SwapRouter Reference](../reference/periphery/swap-router.md)
