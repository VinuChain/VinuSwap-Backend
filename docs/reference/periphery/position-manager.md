# NonfungiblePositionManager

The NonfungiblePositionManager wraps VinuSwap liquidity positions as ERC721 NFTs for easier management.

**Source:** `contracts/periphery/NonfungiblePositionManager.sol`

## Overview

The position manager:
- Mints ERC721 tokens representing liquidity positions
- Tracks position ownership, fees, and liquidity
- Provides functions to modify positions
- **Supports position locking** (VinuSwap extension)

## Inheritance

```
NonfungiblePositionManager
├── INonfungiblePositionManager
├── Multicall
├── ERC721Permit
├── PeripheryImmutableState
├── LiquidityManagement
├── PeripheryValidation
└── SelfPermit
```

## Position Struct

```solidity
struct Position {
    uint96 nonce;                    // Permit nonce
    address operator;                // Approved operator
    uint80 poolId;                   // Pool identifier
    int24 tickLower;                 // Lower tick boundary
    int24 tickUpper;                 // Upper tick boundary
    uint128 liquidity;               // Liquidity amount
    uint256 feeGrowthInside0LastX128; // Fee snapshot token0
    uint256 feeGrowthInside1LastX128; // Fee snapshot token1
    uint256 lockedUntil;             // Lock timestamp (VinuSwap extension)
    uint128 tokensOwed0;             // Uncollected token0
    uint128 tokensOwed1;             // Uncollected token1
}
```

## Functions

### mint

```solidity
function mint(MintParams calldata params)
    external
    payable
    override
    checkDeadline(params.deadline)
    returns (
        uint256 tokenId,
        uint128 liquidity,
        uint256 amount0,
        uint256 amount1
    )
```

Creates a new position and mints an NFT.

**Parameters:**

```solidity
struct MintParams {
    address token0;
    address token1;
    uint24 fee;
    int24 tickLower;
    int24 tickUpper;
    uint256 amount0Desired;
    uint256 amount1Desired;
    uint256 amount0Min;
    uint256 amount1Min;
    address recipient;
    uint256 deadline;
}
```

| Field | Description |
|-------|-------------|
| `token0` | First token address (must be < token1) |
| `token1` | Second token address |
| `fee` | Pool fee tier |
| `tickLower` | Lower tick boundary |
| `tickUpper` | Upper tick boundary |
| `amount0Desired` | Desired token0 amount |
| `amount1Desired` | Desired token1 amount |
| `amount0Min` | Minimum token0 (slippage protection) |
| `amount1Min` | Minimum token1 (slippage protection) |
| `recipient` | NFT recipient |
| `deadline` | Transaction deadline |

**Returns:**

| Name | Type | Description |
|------|------|-------------|
| `tokenId` | `uint256` | ID of minted NFT |
| `liquidity` | `uint128` | Liquidity added |
| `amount0` | `uint256` | Token0 used |
| `amount1` | `uint256` | Token1 used |

**Example:**

```javascript
// Range of 100 tick spacings on each side of the current price
const { tick } = await pool.slot0();
const tickSpacing = await pool.tickSpacing();  // 60 for the live 0.3% pools
const center = Math.round(tick / tickSpacing) * tickSpacing;

const params = {
    token0: USDT,           // Must be sorted
    token1: WVC,
    fee: 3000,
    tickLower: center - 100 * tickSpacing,  // Must be divisible by tickSpacing
    tickUpper: center + 100 * tickSpacing,
    amount0Desired: ethers.utils.parseUnits('100', 6),
    amount1Desired: ethers.utils.parseEther('200'),
    amount0Min: 0,          // Only for the preview below
    amount1Min: 0,
    recipient: userAddress,
    deadline: Math.floor(Date.now() / 1000) + 1800
};

// Preview with eth_call (needs both approvals), then accept at most the previewed
// amounts and at least 0.5% less
const withSlippage = (amount) => amount.mul(995).div(1000);
const preview = await positionManager.callStatic.mint(params);
const tx = await positionManager.mint({
    ...params,
    amount0Desired: preview.amount0,
    amount1Desired: preview.amount1,
    amount0Min: withSlippage(preview.amount0),
    amount1Min: withSlippage(preview.amount1)
});

// The transaction returns no values; read them from the event
const receipt = await tx.wait();
const { tokenId, liquidity, amount0, amount1 } =
    receipt.events.find((e) => e.event === 'IncreaseLiquidity').args;
```

---

### increaseLiquidity

```solidity
function increaseLiquidity(IncreaseLiquidityParams calldata params)
    external
    payable
    override
    checkDeadline(params.deadline)
    returns (
        uint128 liquidity,
        uint256 amount0,
        uint256 amount1
    )
```

Adds liquidity to an existing position.

**Parameters:**

```solidity
struct IncreaseLiquidityParams {
    uint256 tokenId;
    uint256 amount0Desired;
    uint256 amount1Desired;
    uint256 amount0Min;
    uint256 amount1Min;
    uint256 deadline;
}
```

**Note:** Can be called even on locked positions.

---

### decreaseLiquidity

```solidity
function decreaseLiquidity(DecreaseLiquidityParams calldata params)
    external
    payable
    override
    isAuthorizedForToken(params.tokenId)
    checkDeadline(params.deadline)
    returns (uint256 amount0, uint256 amount1)
```

Removes liquidity from a position.

**Parameters:**

```solidity
struct DecreaseLiquidityParams {
    uint256 tokenId;
    uint128 liquidity;
    uint256 amount0Min;
    uint256 amount1Min;
    uint256 deadline;
}
```

**Requirements:**
- Caller must be owner or approved
- Position must NOT be locked (`block.timestamp >= lockedUntil`)

**Returns:**

| Name | Type | Description |
|------|------|-------------|
| `amount0` | `uint256` | Token0 amount withdrawn |
| `amount1` | `uint256` | Token1 amount withdrawn |

**Note:** Tokens are not transferred automatically. Call `collect()` to receive tokens.

---

### collect

```solidity
function collect(CollectParams calldata params)
    external
    payable
    override
    isAuthorizedForToken(params.tokenId)
    returns (uint256 amount0, uint256 amount1)
```

Collects tokens owed from a position (from decreaseLiquidity and accumulated fees).

**Parameters:**

```solidity
struct CollectParams {
    uint256 tokenId;
    address recipient;
    uint128 amount0Max;
    uint128 amount1Max;
}
```

| Field | Description |
|-------|-------------|
| `tokenId` | Position NFT ID |
| `recipient` | Token recipient |
| `amount0Max` | Maximum token0 to collect |
| `amount1Max` | Maximum token1 to collect |

**Note:** Can be called on locked positions (fee collection is always allowed).

**Example:**

```javascript
const MAX_UINT128 = ethers.BigNumber.from(2).pow(128).sub(1);

// Collect all owed tokens
const tx = await positionManager.collect({
    tokenId: positionId,
    recipient: userAddress,
    amount0Max: MAX_UINT128,
    amount1Max: MAX_UINT128
});

const receipt = await tx.wait();
const { amount0, amount1 } = receipt.events.find((e) => e.event === 'Collect').args;
```

---

### burn

```solidity
function burn(uint256 tokenId) external payable override isAuthorizedForToken(tokenId)
```

Burns a position NFT.

**Requirements:**
- Caller must be owner or approved
- Position liquidity must be 0
- All tokens must be collected (tokensOwed0 = tokensOwed1 = 0)

---

### lock

```solidity
function lock(
    uint256 tokenId,
    uint256 lockedUntil,
    uint256 deadline
) external override isAuthorizedForToken(tokenId) checkDeadline(deadline)
```

**VinuSwap Extension**

Locks a position until a specified timestamp.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `tokenId` | `uint256` | Position NFT ID |
| `lockedUntil` | `uint256` | Unix timestamp until which position is locked |
| `deadline` | `uint256` | Transaction deadline |

**Requirements:**
- Caller must be owner or approved (an approved operator can extend the lock)
- `lockedUntil` must be strictly greater than both `block.timestamp` AND the current `position.lockedUntil`; there is no upper bound and no unlock

**Effects:**
- Position cannot call `decreaseLiquidity()` until `block.timestamp >= lockedUntil` (reverts `'Locked'`)
- `burn()` is **not** lock-checked: it succeeds whenever liquidity and `tokensOwed` are both zero (a locked position with liquidity cannot reach that state, so it is blocked indirectly)
- Position CAN still call `collect()` and `increaseLiquidity()`, and the NFT can still be transferred (the lock travels with it)

**Events Emitted:**
- `Lock(tokenId, lockedUntil)`

**Example:**

```javascript
// Lock position for 30 days
const lockUntil = Math.floor(Date.now() / 1000) + (30 * 24 * 60 * 60);
const deadline = Math.floor(Date.now() / 1000) + 1800;

await positionManager.lock(tokenId, lockUntil, deadline);
```

---

### positions

```solidity
function positions(uint256 tokenId)
    external
    view
    override
    returns (
        uint96 nonce,
        address operator,
        address token0,
        address token1,
        uint24 fee,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint256 feeGrowthInside0LastX128,
        uint256 feeGrowthInside1LastX128,
        uint256 lockedUntil
    )
```

Returns position data for a given NFT ID.

**Note:** Returns `lockedUntil` instead of `tokensOwed`. Use `tokensOwed(tokenId)` to get uncollected token amounts.

---

### tokensOwed

```solidity
function tokensOwed(uint256 tokenId)
    external
    view
    returns (
        uint128 tokensOwed0,
        uint128 tokensOwed1
    )
```

Returns uncollected tokens for a position.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `tokenId` | `uint256` | Position NFT ID |

**Returns:**

| Name | Type | Description |
|------|------|-------------|
| `tokensOwed0` | `uint128` | Uncollected token0 |
| `tokensOwed1` | `uint128` | Uncollected token1 |

---

### quoteTokensOwed

```solidity
function quoteTokensOwed(uint256 tokenId)
    external
    returns (
        uint128 tokensOwed0,
        uint128 tokensOwed1
    )
```

Returns what `tokensOwed` **would** be after poking the pool: it calls
`pool.burn(tickLower, tickUpper, 0)` to settle fee growth and then recomputes
the owed amounts (stored `tokensOwed` plus fees accrued since the last
modification).

- **Non-view.** It mutates pool state in a real transaction; only ever use it
  through `eth_call` (`callStatic` / `staticCall`). It is unauthenticated and
  not declared in `INonfungiblePositionManager`; use the concrete ABI.
- **Reverts `'NP'`** when the position manager's aggregate pool position for
  that tick range has zero liquidity (e.g. after a full `decreaseLiquidity`
  before `collect`), because the zero-amount burn requires existing liquidity.
  Fall back to `tokensOwed(tokenId)` in that case.

## Events

### IncreaseLiquidity

```solidity
event IncreaseLiquidity(
    uint256 indexed tokenId,
    uint128 liquidity,
    uint256 amount0,
    uint256 amount1
);
```

### DecreaseLiquidity

```solidity
event DecreaseLiquidity(
    uint256 indexed tokenId,
    uint128 liquidity,
    uint256 amount0,
    uint256 amount1
);
```

### Collect

```solidity
event Collect(
    uint256 indexed tokenId,
    address recipient,
    uint256 amount0,
    uint256 amount1
);
```

### Lock

```solidity
event Lock(
    uint256 tokenId,
    uint256 lockedUntil
);
```

**VinuSwap Extension**

## Error Messages

| Error | Meaning |
|-------|---------|
| `Invalid token ID` | NFT does not exist |
| `Not approved` | Caller lacks permission |
| `Locked` | Position is locked |
| `Not cleared` | Position has uncollected tokens |
| `Price slippage check` | Slippage bounds exceeded |

## Common Patterns

### Create Position with VC

```javascript
// USDT sorts below WVC, so the VC amount is amount1Desired.
// params, withSlippage: as in the mint example above.
const value = params.amount1Desired;
const preview = await positionManager.callStatic.mint(params, { value });
const mintParams = {
    ...params,
    amount0Desired: preview.amount0,
    amount1Desired: preview.amount1,
    amount0Min: withSlippage(preview.amount0),
    amount1Min: withSlippage(preview.amount1)
};

// mint wraps only the VC it needs. refundETH in the same multicall returns the
// rest; otherwise anyone could take it.
await positionManager.multicall(
    [
        positionManager.interface.encodeFunctionData('mint', [mintParams]),
        positionManager.interface.encodeFunctionData('refundETH')
    ],
    { value }
);
```

### Remove All Liquidity

```javascript
const MAX_UINT128 = ethers.BigNumber.from(2).pow(128).sub(1);

// Decrease full liquidity (reverts 'Locked' while the position is locked).
// The zero minimums are only for the eth_call preview.
const { liquidity } = await positionManager.positions(tokenId);
const params = { tokenId, liquidity, amount0Min: 0, amount1Min: 0, deadline };
const preview = await positionManager.callStatic.decreaseLiquidity(params);
const decreaseTx = await positionManager.decreaseLiquidity({
    ...params,
    amount0Min: preview.amount0.mul(995).div(1000),  // 0.5% slippage
    amount1Min: preview.amount1.mul(995).div(1000)
});
await decreaseTx.wait();

// Collect tokens
const collectTx = await positionManager.collect({
    tokenId,
    recipient: userAddress,
    amount0Max: MAX_UINT128,
    amount1Max: MAX_UINT128
});
await collectTx.wait();

// Burn the empty NFT
await positionManager.burn(tokenId);
```

### Lock and Provide Liquidity

```javascript
// Mint position and read its ID from the event
const mintTx = await positionManager.mint(mintParams);
const receipt = await mintTx.wait();
const { tokenId } = receipt.events.find((e) => e.event === 'IncreaseLiquidity').args;

// Lock for 6 months
const sixMonths = 6 * 30 * 24 * 60 * 60;
const lockUntil = Math.floor(Date.now() / 1000) + sixMonths;

await positionManager.lock(tokenId, lockUntil, deadline);
```

## Related

- [Providing Liquidity Guide](../../guides/providing-liquidity.md)
- [Position Locking Guide](../../guides/position-locking.md)
- [VinuSwapPool](../core/pool.md)
