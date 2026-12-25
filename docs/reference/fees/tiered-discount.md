# TieredDiscount

The TieredDiscount contract provides fee discounts based on a user's token balance.

**Source:** `contracts/periphery/TieredDiscount.sol`

## Overview

TieredDiscount implements IFeeManager to provide progressive fee discounts:
- Users holding more tokens receive larger discounts
- Discounts are applied during swap execution
- Configurable thresholds and discount rates

## State Variables

### DENOMINATOR

```solidity
uint256 public constant DENOMINATOR = 10000;
```

Constant used for basis point calculations (10000 = 100%).

### token

```solidity
address public token;
```

The ERC20 token whose balance determines discount eligibility.

### thresholds

```solidity
uint256[] public thresholds;
```

Balance thresholds for each discount tier (ascending order).

### discounts

```solidity
uint16[] public discounts;
```

Discount amounts in basis points for each tier.

## Constructor

```solidity
constructor(
    address _token,
    uint256[] memory _thresholds,
    uint16[] memory _discounts
)
```

| Parameter | Description |
|-----------|-------------|
| `_token` | Token to check balance of |
| `_thresholds` | Balance thresholds (must be ascending) |
| `_discounts` | Discount bps for each threshold |

**Example:**

```javascript
const tieredDiscount = await TieredDiscount.deploy(
    VINU_TOKEN,
    ['1000', '10000', '100000', '1000000'].map((n) => ethers.utils.parseEther(n)),
    [100, 200, 300, 400]  // 1%, 2%, 3%, 4%
);
```

## Functions

### computeFee

```solidity
function computeFee(uint24 fee) external view override returns (uint24)
```

Computes the discounted fee based on the token balance of `tx.origin`, the account that sent the transaction.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `fee` | `uint24` | Base fee in hundredths of a bip |

**Returns:**

| Type | Description |
|------|-------------|
| `uint24` | Discounted fee |

**Logic:**

```solidity
function computeFee(uint24 fee) external view override returns (uint24) {
    // Note the usage of tx.origin instead of msg.sender
    return computeFeeFor(fee, tx.origin);
}
```

**Example Calculation:**

```
Base fee: 3000 (0.3%)
User balance: 50,000 tokens
Applicable discount: 200 bps (2%)

Discounted fee = 3000 * (10000 - 200) / 10000
               = 3000 * 9800 / 10000
               = 2940 (0.294%)
```

---

### computeFeeFor

```solidity
function computeFeeFor(uint24 fee, address recipient) public view returns (uint24)
```

Computes the fee for an arbitrary address. Useful for simulating fees before swapping.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `fee` | `uint24` | Base fee in hundredths of a bip |
| `recipient` | `address` | Address to check balance for |

**Returns:**

| Type | Description |
|------|-------------|
| `uint24` | Discounted fee |

---

### updateInfo

```solidity
function updateInfo(
    address _token,
    uint256[] memory _thresholds,
    uint16[] memory _discounts
) public onlyOwner
```

Updates the token, thresholds, and discounts configuration.

**Access Control:** Owner only

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `_token` | `address` | Token to check balance of |
| `_thresholds` | `uint256[]` | New thresholds (ascending order, positive values) |
| `_discounts` | `uint16[]` | New discounts in bps (ascending order, <= 10000) |

**Requirements:**
- `_token` must not be the zero address (HEAD source only — the **deployed**
  TieredDiscount `0x5881…579E` predates this guard and lacks it)
- Arrays must not be empty
- Arrays must have the same length
- Thresholds must be positive and strictly increasing
- Discounts must be strictly increasing and <= 10000 (100%)

**Example:**

```javascript
// Update to new configuration
await tieredDiscount.updateInfo(
    NEW_TOKEN_ADDRESS,
    [
        ethers.utils.parseEther('500'),    // Lower entry point
        ethers.utils.parseEther('5000'),
        ethers.utils.parseEther('50000'),
        ethers.utils.parseEther('500000')
    ],
    [150, 300, 450, 600]  // 1.5%, 3%, 4.5%, 6%
);
```

## Discount Tiers

### Live Configuration (VinuChain, `0x58818859dD0179498c530f549270F40fEB48579E`)

There is no default table in the contract; tiers are whatever the owner last
set. Read them with `token()`, `thresholds(i)` and `discounts(i)` (iterate
until the call reverts). Snapshot at block 14680456 (2026-08-27), token = VINU:

| Tier | Balance Threshold | Discount |
|------|-------------------|----------|
| 1 | ≥ 100B VINU (1e29 wei) | 5% (500 bps) |
| 2 | ≥ 500B VINU (5e29 wei) | 10% (1000 bps) |
| 3 | ≥ 1T VINU (1e30 wei) | 25% (2500 bps) |
| 4 | ≥ 5T VINU (5e30 wei) | 50% (5000 bps) |
| 5 | ≥ 10T VINU (1e31 wei) | 75% (7500 bps) |

This contract is **not** the live default of `OverridableFeeManager` (that is
`NoDiscount` `0xb961…a1be`); only the six legacy pools route to it directly.

### Tier Selection Logic

```solidity
uint16 bestDiscount = 0;

for (uint256 i = 0; i < thresholds.length; i++) {
    if (balance >= thresholds[i]) {
        bestDiscount = discounts[i];
    } else {
        break;
    }
}
```

The function iterates through thresholds in ascending order and selects the highest applicable discount.

## Usage Examples

### Checking Effective Discount

```javascript
// Walk the tiers until one is out of reach or the getter reverts past the last tier
const balance = await discountToken.balanceOf(userAddress);

let discountBps = 0;
for (let i = 0; ; i++) {
    let threshold;
    try {
        threshold = await tieredDiscount.thresholds(i);
    } catch {
        break;
    }
    if (balance.lt(threshold)) break;
    discountBps = await tieredDiscount.discounts(i);
}

console.log(`User discount: ${discountBps / 100}%`);
```

### Simulating Discounted Fee

```javascript
// Simulate fee for a specific user
const baseFee = 3000; // 0.3%
const discountedFee = await tieredDiscount.computeFeeFor(baseFee, userAddress);
console.log(`Effective fee: ${discountedFee / 10000}%`);
```

### Manual Calculation

```javascript
const baseFee = 3000; // 0.3%
const userDiscount = 200; // 2%

const discountedFee = baseFee * (10000 - userDiscount) / 10000;
console.log(`Effective fee: ${discountedFee / 10000}%`); // 0.294%
```

## Integration

### Pool Creation

```javascript
// Deploy TieredDiscount
const tieredDiscount = await TieredDiscount.deploy(
    VINU_TOKEN,
    thresholds,
    discounts
);

// Create pool with TieredDiscount as fee manager. The factory is owned by the
// Controller, so go through it (initialises inline with sqrtPriceX96).
await controller.createPool(
    factory.address,
    tokenA,
    tokenB,
    3000,  // 0.3% base fee
    60,    // tick spacing
    tieredDiscount.address,  // fee manager (immutable per pool)
    sqrtPriceX96
);
```

### With OverridableFeeManager

```javascript
// Use TieredDiscount as default
const overridable = await OverridableFeeManager.deploy(
    tieredDiscount.address
);

// Override specific pools with NoDiscount
await overridable.setFeeManagerOverride(stablePool, noDiscount.address);
```

## Security Considerations

### tx.origin Usage

The contract uses `tx.origin` to determine the swapper's balance:

```solidity
return computeFeeFor(fee, tx.origin);
```

**Implications:**
- Discounts apply to the original transaction sender
- Contracts calling on behalf of users may not receive expected discounts

### Token Balance Manipulation

**Risk:** Users could temporarily acquire tokens to get discounts.

The balance is read during the swap, so the tokens only have to be in the account at that moment. A contract can even send borrowed tokens to the account before the swap and pull them back through an approval afterwards. TieredDiscount has no minimum holding period, time-weighted balance or staking check.

### Owner Privileges

The owner can:
- Change token, thresholds, and discounts at any time via `updateInfo()`

`updateInfo` emits no event. See [OWNERSHIP.md](../../OWNERSHIP.md) for the live owner.

## Related

- [IFeeManager Interface](ifee-manager.md)
- [OverridableFeeManager](overridable-fee-manager.md)
- [Fee Discounts Guide](../../guides/fee-discounts.md)
