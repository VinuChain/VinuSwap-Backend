# SwapRouter

The SwapRouter contract provides functions to execute swaps through VinuSwap pools.

**Source:** `contracts/periphery/SwapRouter.sol`

## Overview

The SwapRouter is a stateless contract that:
- Routes swaps through single or multiple pools
- Handles exact input and exact output swaps
- Manages VC ↔ WVC conversions
- Provides deadline and slippage protection

## Inheritance

```
SwapRouter
├── ISwapRouter
├── PeripheryImmutableState
├── PeripheryValidation
├── PeripheryPaymentsWithFee
├── Multicall
└── SelfPermit
```

## Functions

The swap functions are state-changing, so ethers returns a TransactionResponse, not the amount. Use `callStatic` to preview the amount (it needs the same approval as the swap). The executed amounts are in the pool's `Swap` event.

### exactInputSingle

```solidity
function exactInputSingle(ExactInputSingleParams calldata params)
    external
    payable
    override
    checkDeadline(params.deadline)
    returns (uint256 amountOut)
```

Swaps a fixed amount of one token for a maximum possible amount of another.

**Parameters:**

```solidity
struct ExactInputSingleParams {
    address tokenIn;
    address tokenOut;
    uint24 fee;
    address recipient;
    uint256 deadline;
    uint256 amountIn;
    uint256 amountOutMinimum;
    uint160 sqrtPriceLimitX96;
}
```

| Field | Description |
|-------|-------------|
| `tokenIn` | Address of input token |
| `tokenOut` | Address of output token |
| `fee` | Pool fee tier |
| `recipient` | Output token recipient |
| `deadline` | Transaction deadline |
| `amountIn` | Exact amount to swap |
| `amountOutMinimum` | Minimum acceptable output |
| `sqrtPriceLimitX96` | Price limit (0 for no limit) |

**Returns:**

| Name | Type | Description |
|------|------|-------------|
| `amountOut` | `uint256` | Amount of output token received |

**Example:**

```javascript
const params = {
    tokenIn: WVC,
    tokenOut: USDT,
    fee: 3000,           // 0.3%
    recipient: userAddress,
    deadline: Math.floor(Date.now() / 1000) + 1800,
    amountIn: ethers.utils.parseEther('1'),
    amountOutMinimum: ethers.utils.parseUnits('0.4', 6), // Min 0.4 USDT
    sqrtPriceLimitX96: 0
};

const expectedOut = await router.callStatic.exactInputSingle(params);
const tx = await router.exactInputSingle(params);
await tx.wait();
```

---

### exactInput

```solidity
function exactInput(ExactInputParams memory params)
    external
    payable
    override
    checkDeadline(params.deadline)
    returns (uint256 amountOut)
```

Swaps a fixed amount through multiple pools (multi-hop).

**Parameters:**

```solidity
struct ExactInputParams {
    bytes path;
    address recipient;
    uint256 deadline;
    uint256 amountIn;
    uint256 amountOutMinimum;
}
```

| Field | Description |
|-------|-------------|
| `path` | Encoded swap path (token, fee, token, fee, token...) |
| `recipient` | Output token recipient |
| `deadline` | Transaction deadline |
| `amountIn` | Exact amount to swap |
| `amountOutMinimum` | Minimum acceptable output |

**Path Encoding:**

```javascript
// WVC → USDT → TOKEN_C
const path = ethers.utils.solidityPack(
    ['address', 'uint24', 'address', 'uint24', 'address'],
    [WVC, 3000, USDT, 500, TOKEN_C]
);
```

**Example:**

```javascript
const params = {
    path,  // from above
    recipient: userAddress,
    deadline: Math.floor(Date.now() / 1000) + 1800,
    amountIn: ethers.utils.parseEther('1'),
    amountOutMinimum: ethers.utils.parseUnits('100', 18)
};

const expectedOut = await router.callStatic.exactInput(params);
const tx = await router.exactInput(params);
await tx.wait();
```

**Warning:** if a pool after the first runs out of liquidity, the tokens it could not take stay in the router, where anyone can withdraw them. Check the quote for this before you send the swap. See [Partial Quotes](quoter.md#partial-quotes).

---

### exactOutputSingle

```solidity
function exactOutputSingle(ExactOutputSingleParams calldata params)
    external
    payable
    override
    checkDeadline(params.deadline)
    returns (uint256 amountIn)
```

Swaps a minimum possible amount of one token for a fixed amount of another.

**Parameters:**

```solidity
struct ExactOutputSingleParams {
    address tokenIn;
    address tokenOut;
    uint24 fee;
    address recipient;
    uint256 deadline;
    uint256 amountOut;
    uint256 amountInMaximum;
    uint160 sqrtPriceLimitX96;
}
```

| Field | Description |
|-------|-------------|
| `tokenIn` | Address of input token |
| `tokenOut` | Address of output token |
| `fee` | Pool fee tier |
| `recipient` | Output token recipient |
| `deadline` | Transaction deadline |
| `amountOut` | Exact amount to receive |
| `amountInMaximum` | Maximum acceptable input |
| `sqrtPriceLimitX96` | Price limit (0 for no limit) |

**Returns:**

| Name | Type | Description |
|------|------|-------------|
| `amountIn` | `uint256` | Amount of input token spent |

**Example:**

```javascript
const params = {
    tokenIn: WVC,
    tokenOut: USDT,
    fee: 3000,
    recipient: userAddress,
    deadline: Math.floor(Date.now() / 1000) + 1800,
    amountOut: ethers.utils.parseUnits('100', 6), // Exactly 100 USDT
    amountInMaximum: ethers.utils.parseEther('250'), // Max 250 WVC
    sqrtPriceLimitX96: 0
};

const expectedIn = await router.callStatic.exactOutputSingle(params);
const tx = await router.exactOutputSingle(params);
await tx.wait();
```

---

### exactOutput

```solidity
function exactOutput(ExactOutputParams calldata params)
    external
    payable
    override
    checkDeadline(params.deadline)
    returns (uint256 amountIn)
```

Swaps a minimum possible amount through multiple pools for a fixed output.

**Parameters:**

```solidity
struct ExactOutputParams {
    bytes path;
    address recipient;
    uint256 deadline;
    uint256 amountOut;
    uint256 amountInMaximum;
}
```

**Note:** For exact output, the path is encoded in **reverse order** (output token first).

**Path Encoding for Exact Output:**

```javascript
// WVC → USDT → TOKEN_C (want TOKEN_C)
// Path is reversed: TOKEN_C → USDT → WVC
const path = ethers.utils.solidityPack(
    ['address', 'uint24', 'address', 'uint24', 'address'],
    [TOKEN_C, 500, USDT, 3000, WVC]  // Reversed!
);
```

---

### uniswapV3SwapCallback

```solidity
function uniswapV3SwapCallback(
    int256 amount0Delta,
    int256 amount1Delta,
    bytes calldata _data
) external override
```

Callback from pool during swap. Handles payment of input tokens.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `amount0Delta` | `int256` | Token0 amount owed (positive) or received (negative) |
| `amount1Delta` | `int256` | Token1 amount owed (positive) or received (negative) |
| `_data` | `bytes` | Encoded callback data |

**Note:** This is an internal callback. Do not call directly.

## Payment Functions

### unwrapWETH9

```solidity
function unwrapWETH9(uint256 amountMinimum, address recipient) public payable
```

Unwraps WVC to VC.

### sweepToken

```solidity
function sweepToken(address token, uint256 amountMinimum, address recipient) external payable
```

Transfers the full balance of a token.

### refundETH

```solidity
function refundETH() external payable
```

Refunds any ETH left in the contract.

## Multicall

### multicall

```solidity
function multicall(bytes[] calldata data)
    external
    payable
    override
    returns (bytes[] memory results)
```

Executes multiple router calls in a single transaction.

**Example:**

```javascript
// Swap and unwrap in one transaction. swapParams.recipient must be the zero
// address, so that the WVC stays in the router for unwrapWETH9.
const calls = [
    router.interface.encodeFunctionData('exactInputSingle', [swapParams]),
    router.interface.encodeFunctionData('unwrapWETH9', [minAmount, recipient])
];

await router.multicall(calls);
```

## Permit Functions

### selfPermit

```solidity
function selfPermit(
    address token,
    uint256 value,
    uint256 deadline,
    uint8 v,
    bytes32 r,
    bytes32 s
) external payable
```

Approves tokens via ERC20 permit signature.

### selfPermitIfNecessary

```solidity
function selfPermitIfNecessary(
    address token,
    uint256 value,
    uint256 deadline,
    uint8 v,
    bytes32 r,
    bytes32 s
) external payable
```

Calls permit only if current allowance is insufficient.

## Common Patterns

### Swap VC for Tokens

```javascript
// VC sent with the call is wrapped automatically
const params = {
    tokenIn: WVC,
    tokenOut: USDT,
    fee: 3000,
    recipient: userAddress,
    deadline: deadline,
    amountIn: ethers.utils.parseEther('1'),
    amountOutMinimum: minOut,  // from a quote, less your slippage tolerance
    sqrtPriceLimitX96: 0
};

// refundETH in the same multicall returns any VC the swap did not use;
// otherwise anyone could take it from the router
const calls = [
    router.interface.encodeFunctionData('exactInputSingle', [params]),
    router.interface.encodeFunctionData('refundETH')
];

await router.multicall(calls, { value: params.amountIn });
```

See [Calculate Slippage](quoter.md#calculate-slippage) for `minOut`.

### Swap Tokens for VC

```javascript
// The zero recipient keeps the WVC in the router until unwrapWETH9 sends it as VC.
// Always unwrap in the same multicall: anyone can take WVC left in the router.
const params = {
    tokenIn: USDT,
    tokenOut: WVC,
    fee: 3000,
    recipient: ethers.constants.AddressZero,
    deadline: deadline,
    amountIn: ethers.utils.parseUnits('100', 6),
    amountOutMinimum: minOut,  // from a quote, less your slippage tolerance
    sqrtPriceLimitX96: 0
};

// Use multicall to swap and unwrap
const calls = [
    router.interface.encodeFunctionData('exactInputSingle', [params]),
    router.interface.encodeFunctionData('unwrapWETH9', [
        minOut,      // Minimum VC
        userAddress  // Actual recipient
    ])
];

await router.multicall(calls);
```

### Swap with Permit (Gasless Approval)

```javascript
// Sign permit
const permit = await signPermit(token, router.address, amount, deadline);

// Multicall permit + swap
const calls = [
    router.interface.encodeFunctionData('selfPermitIfNecessary', [
        token.address,
        amount,
        deadline,
        permit.v,
        permit.r,
        permit.s
    ]),
    router.interface.encodeFunctionData('exactInputSingle', [swapParams])
];

await router.multicall(calls);
```

## Error Messages

| Error | Meaning |
|-------|---------|
| `Transaction too old` | Deadline exceeded |
| `Too little received` | Output below minimum |
| `Too much requested` | Input above maximum |
| `Insufficient WETH9` | `unwrapWETH9` found less WVC than `amountMinimum` |
| `Insufficient token` | `sweepToken` found less than `amountMinimum` |

A callback from an address that is not a VinuSwap pool reverts without a message.

## Related

- [VinuSwapQuoter](quoter.md)
- [Executing Swaps Guide](../../guides/swapping.md)
- [VinuSwapPool](../core/pool.md)
