# Position Locking

VinuSwap extends the standard position manager with **position locking** - a feature that prevents liquidity removal until a specified timestamp.

## Overview

Position locking allows:
- **Locking liquidity** until a future timestamp
- **Showing others** that the liquidity will stay until then

The examples use `positionManager` and the helper functions from [Providing Liquidity](providing-liquidity.md#prerequisites).

## How It Works

Each position has a `lockedUntil` field:

```solidity
struct Position {
    // ... standard fields ...
    uint256 lockedUntil;  // Timestamp until position is locked
}
```

When `block.timestamp < lockedUntil`:
- ❌ `decreaseLiquidity()` - Blocked
- ⚠️ `burn()` - Only possible after liquidity and owed tokens are already zero
- ✅ `collect()` - Allowed (fees can always be claimed)
- ✅ `increaseLiquidity()` - Allowed (can add more liquidity)

The lock is enforced in `decreaseLiquidity()`. A locked position with active
liquidity cannot be burned because it cannot be emptied first, but `burn()`
itself checks only that liquidity and owed tokens are cleared. This matters for
frontends: the UI should present the position as locked for liquidity removal,
while still allowing fee collection and additional liquidity.

## Locking a Position

### Basic Lock

```javascript
async function lockPosition(tokenId, durationSeconds) {
    const lockUntil = Math.floor(Date.now() / 1000) + durationSeconds;
    const deadline = Math.floor(Date.now() / 1000) + 1800;

    const tx = await positionManager.lock(tokenId, lockUntil, deadline);
    return await tx.wait();
}

// Lock for 30 days
const thirtyDays = 30 * 24 * 60 * 60;
await lockPosition(tokenId, thirtyDays);
```

### Lock with Position Creation

`createPosition` is defined in [Mint Position](providing-liquidity.md#mint-position).

```javascript
async function createAndLockPosition(
    token0,
    token1,
    fee,
    tickLower,
    tickUpper,
    amount0,
    amount1,
    lockDuration
) {
    // We need to mint first to get tokenId, then lock
    const { tokenId } = await createPosition(
        token0, token1, fee, tickLower, tickUpper, amount0, amount1
    );
    await lockPosition(tokenId, lockDuration);

    return tokenId;
}

// Create position locked for 6 months
const sixMonths = 180 * 24 * 60 * 60;
await createAndLockPosition(
    USDT, WVC, 3000, tickLower, tickUpper,
    ethers.utils.parseUnits('100', 6),  // 100 USDT
    ethers.utils.parseEther('200'),     // 200 WVC
    sixMonths
);
```

## Extending Locks

Locks can be extended but never shortened:

```javascript
async function extendLock(tokenId, newLockUntil) {
    // Get current lock
    const position = await positionManager.positions(tokenId);

    if (newLockUntil <= position.lockedUntil) {
        throw new Error('New lock must be later than current lock');
    }

    const deadline = Math.floor(Date.now() / 1000) + 1800;
    const tx = await positionManager.lock(tokenId, newLockUntil, deadline);
    return await tx.wait();
}
```

## Checking Lock Status

```javascript
async function isPositionLocked(tokenId) {
    const position = await positionManager.positions(tokenId);
    return Date.now() / 1000 < position.lockedUntil;
}

async function getLockDetails(tokenId) {
    const position = await positionManager.positions(tokenId);

    const now = Math.floor(Date.now() / 1000);
    const lockedUntil = position.lockedUntil.toNumber();

    return {
        lockedUntil,
        isLocked: now < lockedUntil,
        remainingSeconds: Math.max(0, lockedUntil - now),
        remainingDays: Math.max(0, (lockedUntil - now) / 86400)
    };
}
```

## Frontend Behavior

Applications should expose locking directly on the position NFT:

- Read `lockedUntil` from `NonfungiblePositionManager.positions(tokenId)`.
- Show whether the position is unlocked, expired, or locked until an exact date.
- Disable liquidity removal while the lock is active.
- Keep collect-fee and add-liquidity actions available while locked.
- Only offer lock timestamps that are in the future and later than the current lock.

Locks can only be extended. There is no shortening or unlocking transaction.

## Collecting Fees While Locked

Fees can always be collected, even from locked positions. Use [`collectFees`](providing-liquidity.md#collect-accumulated-fees) as for any other position.

## Adding Liquidity to Locked Positions

[`increaseLiquidity`](providing-liquidity.md#increase-liquidity) also works on locked positions. The added liquidity is locked until the same time.

## Handling Locked Position Errors

```javascript
async function safeDecreaseLiquidity(tokenId, liquidity) {
    // Check lock status first
    const lockDetails = await getLockDetails(tokenId);

    if (lockDetails.isLocked) {
        throw new Error(
            `Position is locked for ${lockDetails.remainingDays.toFixed(1)} more days. ` +
            `Lock expires: ${new Date(lockDetails.lockedUntil * 1000).toISOString()}`
        );
    }

    return decreaseLiquidity(tokenId, liquidity);
}
```

`decreaseLiquidity` is defined in [Decrease Liquidity](providing-liquidity.md#decrease-liquidity).

## Use Cases

### Launch Liquidity Lock

Lock initial DEX liquidity so holders can see it will stay in the pool. The [pool must already exist](../deployment/pool-creation.md). Always pass the price you intend: the position is locked for a year, and [someone else may have set another price](../deployment/pool-creation.md#adding-initial-liquidity). `createFullRangePosition` is defined in [Full Range Position](providing-liquidity.md#full-range-position).

```javascript
// Lock liquidity for 1 year after launch
const oneYear = 365 * 24 * 60 * 60;
const { tokenId } = await createFullRangePosition(
    PROJECT_TOKEN,
    WVC,
    10000,  // 1% fee for new token
    totalProjectTokenSupply.mul(20).div(100),  // 20% of supply
    launchWVCAmount,  // wrap VC to WVC first
    launchSqrtPriceX96  // stops if the pool has another price
);
await lockPosition(tokenId, oneYear);
```

### Staggered Unlock

Each position has one unlock time. To unlock liquidity in stages, split it over several positions with different `lockedUntil` values.

## Events

```solidity
event Lock(uint256 tokenId, uint256 lockedUntil);
```

`tokenId` is not indexed, so logs cannot be filtered by it.

## Monitoring Locked Positions

```javascript
// Listen for lock events
positionManager.on('Lock', (tokenId, lockedUntil, event) => {
    console.log(`Position ${tokenId} locked until ${new Date(lockedUntil * 1000)}`);
});

// Query all positions for lock status
async function getLockedPositions(owner) {
    const balance = await positionManager.balanceOf(owner);
    const lockedPositions = [];

    for (let i = 0; i < balance; i++) {
        const tokenId = await positionManager.tokenOfOwnerByIndex(owner, i);
        const lockDetails = await getLockDetails(tokenId);

        if (lockDetails.isLocked) {
            lockedPositions.push({
                tokenId,
                ...lockDetails
            });
        }
    }

    return lockedPositions;
}
```

## Related

- [Providing Liquidity](providing-liquidity.md)
- [NonfungiblePositionManager Reference](../reference/periphery/position-manager.md)
