# SDK Examples

Complete examples for common VinuSwap operations.

## Basic Setup

```typescript
import { ethers, BigNumber } from 'ethers';
import VinuSwap from './sdk/core';
import { encodePrice, FixedMathBN } from './sdk/utils';

// Configuration
const config = {
    rpcUrl: 'https://rpc.vinuchain.org',
    factory: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
    quoter: '0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C',
    router: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
    positionManager: '0xF699ec0764741f66F81068665eFFAeefA3c6037a',
    wvc: '0xEd8c5530a0A086a12f57275728128a60DFf04230',      // Wrapped VC (native token)
    usdt: '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41',     // USDT on VinuChain
    pool: '0x...'       // Pool address (depends on token pair)
};

const MAX_UINT128 = BigNumber.from(2).pow(128).sub(1);

// Setup
const provider = new ethers.providers.JsonRpcProvider(config.rpcUrl);
const signer = new ethers.Wallet(process.env.PRIVATE_KEY!, provider);

async function getSDK() {
    const sdk = await VinuSwap.create(
        config.wvc,
        config.usdt,
        config.pool,
        config.quoter,
        config.router,
        config.positionManager,
        provider
    );
    return sdk.connect(signer);
}
```

The prices and ranges below are illustrative. Read `sdk.price()` before you choose a
limit or a range: a price limit on the wrong side of the current price reverts with
`SPL`, and a range that excludes it takes only one of the two tokens.

## Swap Examples

The router pulls the input token, so each example approves it first. WVC is token1.

### Simple Swap

```typescript
async function simpleSwap() {
    const sdk = await getSDK();

    // Swap 0.1 WVC for USDT
    const amountIn = ethers.utils.parseEther('0.1');

    // Get quote first
    const amountOut = BigNumber.from(
        await sdk.quoteExactInput(config.wvc, config.usdt, amountIn)
    );
    console.log('Expected:', ethers.utils.formatUnits(amountOut, 6), 'USDT');

    // Calculate minimum with 0.5% slippage
    const minOut = amountOut.mul(9950).div(10000);

    await (await sdk.token1Contract.approve(config.router, amountIn)).wait();

    // Execute swap
    const tx = await sdk.swapExactInput(
        config.wvc,
        config.usdt,
        amountIn,
        minOut,
        await signer.getAddress(),
        new Date(Date.now() + 1800_000)
    );
    const receipt = await tx.wait();
    console.log('Swap executed:', receipt.transactionHash);
}
```

### Swap with Price Limit

```typescript
async function swapWithPriceLimit() {
    const sdk = await getSDK();

    const amountIn = ethers.utils.parseEther('1');

    // Stop once 1 WVC buys less than 0.45 USDT, before the pool fee. The pool price is raw WVC (token1,
    // 18 decimals) per raw USDT (token0, 6 decimals) and rises as WVC is sold, so
    // the limit is 1 / 0.45 WVC per USDT and must be above the current price.
    const sqrtPriceLimitX96 = encodePrice(
        new FixedMathBN(1).dividedBy('0.45').multipliedBy(1e12).toString()
    );

    await (await sdk.token1Contract.approve(config.router, amountIn)).wait();
    const tx = await sdk.router.exactInputSingle({
        tokenIn: config.wvc,
        tokenOut: config.usdt,
        fee: sdk.fee,
        recipient: await signer.getAddress(),
        deadline: Math.floor(Date.now() / 1000) + 1800,
        amountIn,
        amountOutMinimum: 0, // the limit bounds the price; the swap may fill only part of amountIn
        sqrtPriceLimitX96
    });

    await tx.wait();
    console.log('Swap executed with price limit');
}
```

### Multi-Hop Swap

```typescript
async function multiHopSwap() {
    const sdk = await getSDK();
    const TOKEN_C = '0x...';  // Third token in the path

    // Swap WVC → USDT → TOKEN_C
    const path = ethers.utils.solidityPack(
        ['address', 'uint24', 'address', 'uint24', 'address'],
        [config.wvc, 3000, config.usdt, 500, TOKEN_C] // tokens and the fee of the pool between them
    );

    const amountIn = ethers.utils.parseEther('0.5');

    // Get quote
    const [amountOut, prices] = await sdk.quoter.callStatic.quoteExactInput(
        path,
        amountIn
    );

    // A pool that runs out of liquidity stops at one of these prices. If a later
    // pool does, the tokens it cannot take stay in the router, where anyone can
    // withdraw them. amountOutMinimum does not prevent it.
    const priceEnds = ['4295128740', '1461446703485210103287273052203988822378723970341'];
    if (prices.some((price) => priceEnds.includes(price.toString()))) {
        throw new Error('A pool on this route cannot take the full amount');
    }

    await (await sdk.token1Contract.approve(config.router, amountIn)).wait();

    // Execute multi-hop swap
    const tx = await sdk.router.exactInput({
        path,
        recipient: await signer.getAddress(),
        deadline: Math.floor(Date.now() / 1000) + 1800,
        amountIn,
        amountOutMinimum: amountOut.mul(99).div(100)
    });

    await tx.wait();
    console.log('Multi-hop swap completed');
}
```

## Liquidity Examples

### Create Position

```typescript
async function createPosition() {
    const sdk = await getSDK();

    // Amounts to add
    const amount0 = ethers.utils.parseUnits('1000', 6);  // 1000 USDT
    const amount1 = ethers.utils.parseEther('2000');     // 2000 WVC

    // Approve tokens
    await (await sdk.token0Contract.approve(config.positionManager, amount0)).wait();
    await (await sdk.token1Contract.approve(config.positionManager, amount1)).wait();

    // The range is given as raw token1/token0 ratios, not ticks. A price in WVC
    // (18 decimals) per USDT (6 decimals) is multiplied by 10^(18 - 6).
    const tx = await sdk.mint(
        1.9e12,  // 1.9 WVC per USDT
        2.1e12,  // 2.1 WVC per USDT
        amount0,
        amount1,
        0.005,   // 0.5% slippage — must be a finite number in [0, 1]
        await signer.getAddress(),
        new Date(Date.now() + 1800_000)
    );
    const receipt = await tx.wait();
    console.log('Position created, tx:', receipt.transactionHash);
    // tokenId / liquidity / amounts are emitted in the receipt's events
}
```

### Add to Existing Position

```typescript
async function addLiquidity(tokenId: ethers.BigNumber) {
    const sdk = await getSDK();

    const additionalAmount0 = ethers.utils.parseUnits('500', 6);
    const additionalAmount1 = ethers.utils.parseEther('1000');

    // Approve
    await (await sdk.token0Contract.approve(config.positionManager, additionalAmount0)).wait();
    await (await sdk.token1Contract.approve(config.positionManager, additionalAmount1)).wait();

    // Add the amounts quoted at the current price, accepting 0.5% less. Sending
    // more than the quote would let a price move take the extra tokens. In a narrow
    // range a tiny price move changes the amounts by 0.5%: accept less if this reverts.
    const [quote0, quote1] = await sdk.quoteIncreaseLiquidity(
        tokenId,
        additionalAmount0,
        additionalAmount1
    );

    // Increase liquidity
    const result = await sdk.increaseLiquidity(
        tokenId,
        quote0,
        quote1,
        quote0.mul(9950).div(10000),
        quote1.mul(9950).div(10000),
        new Date(Date.now() + 1800_000)
    );

    await result.wait();
    console.log('Liquidity increased, tx:', result.hash);
}
```

### Collect Fees

```typescript
async function collectFees(tokenId: ethers.BigNumber) {
    const sdk = await getSDK();
    const recipient = await signer.getAddress();

    const result = await sdk.collect(
        tokenId,
        recipient,
        MAX_UINT128,
        MAX_UINT128
    );

    await result.wait();
    console.log('Collected, tx:', result.hash);
}
```

### Close Position

```typescript
async function closePosition(tokenId: ethers.BigNumber) {
    const sdk = await getSDK();

    const liquidity = await sdk.positionLiquidity(tokenId);

    // 1. Remove all liquidity, accepting 0.5% less than quoted. In a narrow range a
    // tiny price move changes the amounts that much: accept less if this reverts.
    if (liquidity.gt(0)) {
        const [quote0, quote1] = await sdk.quoteDecreaseLiquidity(tokenId, liquidity);
        const decreaseTx = await sdk.decreaseLiquidity(
            tokenId,
            liquidity,
            quote0.mul(9950).div(10000),
            quote1.mul(9950).div(10000),
            new Date(Date.now() + 1800_000)
        );
        await decreaseTx.wait();
    }

    // 2. Collect all tokens
    const collectTx = await sdk.collect(
        tokenId,
        await signer.getAddress(),
        MAX_UINT128,
        MAX_UINT128
    );
    await collectTx.wait();

    // 3. Burn the NFT
    const burnTx = await sdk.burn(tokenId);
    await burnTx.wait();

    console.log('Position closed and burned');
}
```

## Pool Monitoring

### Watch Pool State

```typescript
async function monitorPool() {
    const sdk = await getSDK();

    // Get initial state
    const slot0 = await sdk.pool.slot0();
    const liquidity = await sdk.pool.liquidity();
    console.log('Current tick:', slot0.tick);
    console.log('Current liquidity:', liquidity.toString());

    // Subscribe to swap events
    sdk.pool.on('Swap', (sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick) => {
        console.log('Swap detected!');
        console.log('  New tick:', tick);
        console.log('  Amount0:', amount0.toString());
        console.log('  Amount1:', amount1.toString());
    });

    console.log('Monitoring swaps...');
}
```

### Get Position Value

```typescript
async function getPositionValue(tokenId: ethers.BigNumber) {
    const sdk = await getSDK();

    const [amount0, amount1, price] = await Promise.all([
        sdk.positionAmount0(tokenId),
        sdk.positionAmount1(tokenId),
        sdk.price() // raw token1 units per raw token0 unit
    ]);

    // Total value in raw token1 units
    const totalValue = new FixedMathBN(amount0.toString())
        .multipliedBy(price)
        .plus(amount1.toString())
        .toFixed(0);

    console.log('Position value:');
    console.log('  Token0:', ethers.utils.formatUnits(amount0, 6));
    console.log('  Token1:', ethers.utils.formatEther(amount1));
    console.log('  Total (in token1):', ethers.utils.formatEther(totalValue));
}
```

## Error Handling

```typescript
async function safeOperation() {
    const sdk = await getSDK();

    try {
        await sdk.swapExactInput(...);
    } catch (error: any) {
        // Parse error
        if (error.code === 'INSUFFICIENT_FUNDS') {
            console.error('Not enough VC for gas');
        } else if (error.message.includes('STF')) {
            console.error('Transfer failed - check token balance and allowance');
        } else if (error.message.includes('Too little received')) {
            console.error('Slippage too high - try increasing tolerance');
        } else if (error.message.includes('Transaction too old')) {
            console.error('Transaction expired - try again');
        } else if (error.message.includes('Locked')) {
            console.error('Position is locked');
        } else {
            console.error('Unknown error:', error.message);
        }
    }
}
```

## Full DApp Example

```typescript
class VinuSwapDApp {
    private sdk: VinuSwap | null = null;

    async connect(signer: ethers.Signer) {
        this.sdk = await VinuSwap.create(
            config.wvc,
            config.usdt,
            config.pool,
            config.quoter,
            config.router,
            config.positionManager,
            signer
        );
        return this.getAddress();
    }

    async getAddress() {
        return (this.sdk?.signerOrProvider as ethers.Signer | undefined)?.getAddress();
    }

    async getBalances() {
        if (!this.sdk) throw new Error('Not connected');
        const address = await this.getAddress();

        const [bal0, bal1] = await Promise.all([
            this.sdk.token0Contract.balanceOf(address),
            this.sdk.token1Contract.balanceOf(address)
        ]);

        return { token0: bal0, token1: bal1 };
    }

    async getQuote(amountIn: ethers.BigNumber) {
        if (!this.sdk) throw new Error('Not connected');
        return BigNumber.from(await this.sdk.quoteExactInput(config.wvc, config.usdt, amountIn));
    }

    async swap(amountIn: ethers.BigNumber, slippage: number = 0.5) {
        if (!this.sdk) throw new Error('Not connected');

        const quote = await this.getQuote(amountIn);
        const minOut = quote.mul(10000 - Math.round(slippage * 100)).div(10000);

        await (await this.sdk.token1Contract.approve(config.router, amountIn)).wait();
        return this.sdk.swapExactInput(
            config.wvc,
            config.usdt,
            amountIn,
            minOut,
            (await this.getAddress())!,
            new Date(Date.now() + 1800_000)
        );
    }

    async getPositions() {
        if (!this.sdk) throw new Error('Not connected');
        const address = await this.getAddress();

        const { positionManager } = this.sdk;
        const tokenIds = await this.sdk.positionIdsByOwner(address!);
        return Promise.all(
            tokenIds.map(async (tokenId) => ({
                tokenId,
                ...(await positionManager.positions(tokenId))
            }))
        );
    }
}

// Usage
const dapp = new VinuSwapDApp();
await dapp.connect(signer);
const quote = await dapp.getQuote(ethers.utils.parseEther('1'));
console.log('Quote:', quote);
```
