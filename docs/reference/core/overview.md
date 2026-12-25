# Core Contracts Overview

The core contracts provide the fundamental AMM functionality and safety guarantees for VinuSwap.

## Contract Summary

| Contract | Purpose | Source |
|----------|---------|--------|
| [VinuSwapFactory](factory.md) | Pool deployment and registry | `contracts/core/VinuSwapFactory.sol` |
| [VinuSwapPool](pool.md) | Concentrated liquidity AMM | `contracts/core/VinuSwapPool.sol` |
| [VinuSwapPoolDeployer](deployer.md) | Deterministic pool deployment | `contracts/core/VinuSwapPoolDeployer.sol` |
| NoDelegateCall | Security mixin | `contracts/core/NoDelegateCall.sol` |

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                     VinuSwapFactory                             │
│  - createPool()                                                 │
│  - getPool()                                                    │
│  - owner management                                             │
└──────────────────────────┬──────────────────────────────────────┘
                           │
                           │ creates via VinuSwapPoolDeployer
                           ▼
┌─────────────────────────────────────────────────────────────────┐
│                      VinuSwapPool                               │
│  ┌──────────────────┐  ┌──────────────────┐                    │
│  │      Slot0       │  │    Positions     │                    │
│  │  sqrtPriceX96    │  │  owner→liquidity │                    │
│  │  tick            │  │  feeGrowthInside │                    │
│  │  observationIdx  │  │                  │                    │
│  │  feeProtocol     │  │                  │                    │
│  └──────────────────┘  └──────────────────┘                    │
│                                                                 │
│  ┌──────────────────┐  ┌──────────────────┐                    │
│  │     Ticks        │  │   Observations   │                    │
│  │  liquidityDelta  │  │  tickCumulative  │                    │
│  │  feeGrowthOut    │  │  secondsPerLiq   │                    │
│  └──────────────────┘  └──────────────────┘                    │
│                                                                 │
│  Core Functions:                                                │
│  - initialize() (owner-only)  - swap()   - mint()   - burn()   │
│  - collect()     - observe()                                    │
└─────────────────────────────────────────────────────────────────┘
```

## Key Differences from Uniswap V3

### 1. Fee Manager Integration

Every pool is created with a `feeManager` address that can dynamically modify swap fees:

```solidity
// VinuSwapFactory.createPool()
function createPool(
    address tokenA,
    address tokenB,
    uint24 fee,
    int24 tickSpacing,
    address feeManager  // VinuSwap addition
) external returns (address pool);
```

The fee manager is called during swaps:

```solidity
// Inside VinuSwapPool.swap()
uint24 actualFee = IFeeManager(feeManager).computeFee(fee);
```

### 2. Owner-Only Pool Creation

Unlike Uniswap V3's permissionless pool creation, VinuSwap restricts pool creation to the factory owner:

```solidity
function createPool(...) external returns (address pool) {
    require(msg.sender == owner);  // VinuSwap restriction
    // ... pool creation logic
}
```

### 3. Flexible Tick Spacing

VinuSwap allows custom tick spacing per pool (within bounds) rather than fixed fee-tier mappings:

```solidity
require(tickSpacing > 0 && tickSpacing < 16384);
```

## Immutable Pool Parameters

Each pool stores these values immutably at deployment:

| Parameter | Description |
|-----------|-------------|
| `factory` | Address of VinuSwapFactory |
| `token0` | First token (lower address) |
| `token1` | Second token (higher address) |
| `fee` | Swap fee in hundredths of a bip (e.g., 3000 = 0.3%) |
| `tickSpacing` | Minimum tick distance for positions |
| `maxLiquidityPerTick` | Maximum liquidity at any tick |
| `feeManager` | Address of fee computation contract |

## Pool State Variables

See [VinuSwapPool state variables](pool.md#state-variables).

## Security Features

### Reentrancy Protection

Every pool state change takes the lock, except the one-time `initialize`. `swap` does it inline; the other functions use this modifier:

```solidity
modifier lock() {
    require(slot0.unlocked, 'LOK');
    slot0.unlocked = false;
    _;
    slot0.unlocked = true;
}
```

### Delegatecall Prevention

Core contracts cannot be used as implementation targets:

```solidity
// Private method prevents inlining the immutable address bytes at every call site
function checkNotDelegateCall() private view {
    require(address(this) == original);
}

modifier noDelegateCall() {
    checkNotDelegateCall();
    _;
}
```

## Events

### Pool Events

| Event | Emitted When |
|-------|--------------|
| `Initialize` | Pool price is set for the first time |
| `Mint` | Liquidity is added to a position |
| `Burn` | Liquidity is removed from a position |
| `Swap` | A swap is executed |
| `Collect` | Fees are collected from a position |
| `CollectProtocol` | Protocol fees are withdrawn |
| `SetFeeProtocol` | Protocol fee setting is changed |
| `IncreaseObservationCardinalityNext` | Oracle capacity increased |

### Factory Events

| Event | Emitted When |
|-------|--------------|
| `PoolCreated` | New pool is deployed |
| `OwnerChanged` | Factory ownership transfers |

## Error Messages

See [VinuSwapPool error codes](pool.md#error-codes).

## Next Steps

- [VinuSwapFactory](factory.md) - Factory contract reference
- [VinuSwapPool](pool.md) - Pool contract reference
- [VinuSwapPoolDeployer](deployer.md) - Deployer reference
