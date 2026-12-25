# OracleLibrary

Helper functions for interacting with the pool's TWAP oracle.

**Source:** `contracts/periphery/libraries/OracleLibrary.sol`

## Functions

### consult

```solidity
function consult(
    address pool,
    uint32 secondsAgo
) internal view returns (int24 arithmeticMeanTick, uint128 harmonicMeanLiquidity)
```

Returns the time-weighted average tick and liquidity for a period.

### getQuoteAtTick

```solidity
function getQuoteAtTick(
    int24 tick,
    uint128 baseAmount,
    address baseToken,
    address quoteToken
) internal pure returns (uint256 quoteAmount)
```

Returns a quote amount given a tick and base amount.

### getOldestObservationSecondsAgo

```solidity
function getOldestObservationSecondsAgo(
    address pool
) internal view returns (uint32 secondsAgo)
```

Returns the age of the oldest available observation.

### getBlockStartingTickAndLiquidity

```solidity
function getBlockStartingTickAndLiquidity(
    address pool
) internal view returns (int24 tick, uint128 liquidity)
```

Returns the tick and liquidity as of the start of the current block.

### WeightedTickData

```solidity
struct WeightedTickData {
    int24 tick;
    uint128 weight;
}
```

### getWeightedArithmeticMeanTick

```solidity
function getWeightedArithmeticMeanTick(
    WeightedTickData[] memory weightedTickData
) internal pure returns (int24 weightedArithmeticMeanTick)
```

Computes the weighted arithmetic mean tick from an array of tick/weight pairs.

### getChainedPrice

```solidity
function getChainedPrice(
    address[] memory tokens,
    int24[] memory ticks
) internal pure returns (int256 syntheticTick)
```

Returns the synthetic tick representing the price of the first token in `tokens` in terms of the last, chaining through intermediate pairs.

## Usage Examples

### Get TWAP Price

```javascript
async function getTWAP(poolAddress, secondsAgo) {
    const pool = new ethers.Contract(poolAddress, poolABI, provider);

    // Get tick cumulatives
    const [tickCumulatives] = await pool.observe([secondsAgo, 0]);

    // Average tick, rounded down like OracleLibrary.consult. div() rounds toward zero
    const tickCumulativesDelta = tickCumulatives[1].sub(tickCumulatives[0]);
    let arithmeticMeanTick = tickCumulativesDelta.div(secondsAgo);
    if (tickCumulativesDelta.lt(0) && !tickCumulativesDelta.mod(secondsAgo).isZero()) {
        arithmeticMeanTick = arithmeticMeanTick.sub(1);
    }

    // Convert tick to the raw price (token1 per token0, not adjusted for decimals)
    const price = Math.pow(1.0001, arithmeticMeanTick.toNumber());

    return price;
}

// Get 30-minute TWAP
const twapPrice = await getTWAP(poolAddress, 1800);
console.log('30-min TWAP:', twapPrice);
```

### Solidity TWAP Integration

```solidity
import './libraries/OracleLibrary.sol';

contract TWAPOracle {
    function getTWAPPrice(
        address pool,
        address baseToken,
        address quoteToken,
        uint128 baseAmount,  // one whole base token, e.g. 1e18 for WVC
        uint32 secondsAgo
    ) external view returns (uint256 quoteAmount) {
        (int24 arithmeticMeanTick, ) = OracleLibrary.consult(pool, secondsAgo);
        return OracleLibrary.getQuoteAtTick(
            arithmeticMeanTick,
            baseAmount,
            baseToken,
            quoteToken
        );
    }
}
```

### Check Oracle Availability

A pool writes at most one observation per block, so the slots needed depend on the block time. VinuChain blocks averaged about 8.85 s when last measured (fact F13 in [Limit order settlement](../../limit-orders/limit-order-settlement.md)); re-measure before relying on it.

```javascript
const SECONDS_PER_BLOCK = 8.85;

async function checkOracleCapacity(poolAddress) {
    const pool = new ethers.Contract(poolAddress, poolABI, provider);

    const { observationIndex, observationCardinality } = await pool.slot0();

    // The oldest observation is in the next slot, or in slot 0 while new slots are still empty
    let oldest = await pool.observations((observationIndex + 1) % observationCardinality);
    if (!oldest.initialized) oldest = await pool.observations(0);
    const { timestamp } = await provider.getBlock('latest');
    const oldestAge = timestamp - oldest.blockTimestamp;

    // Once every slot is filled, N observations span N - 1 blocks if every block writes one
    const capacity = Math.floor((observationCardinality - 1) * SECONDS_PER_BLOCK);

    // observe() reverts with OLD for a period longer than oldestAge. A period longer
    // than capacity can work now and fail later, when trading is busier
    const maxSeconds = Math.min(oldestAge, capacity);

    console.log('Oracle slots:', observationCardinality);
    console.log('Longest safe TWAP period:', (maxSeconds / 3600).toFixed(1), 'hours');

    return { observationCardinality, oldestAge, capacity, maxSeconds };
}
```

### Increase Oracle Capacity

```javascript
async function increaseOracleCapacity(poolAddress, desiredHours) {
    const pool = new ethers.Contract(poolAddress, poolABI, signer);

    // One more slot than blocks: N observations span N - 1 blocks
    const neededCardinality = Math.ceil((desiredHours * 3600) / SECONDS_PER_BLOCK) + 1;

    // Each new slot costs about 22,000 gas, so grow in steps that fit one transaction
    const STEP = 400;
    let next = (await pool.slot0()).observationCardinalityNext;
    while (next < neededCardinality) {
        next = Math.min(next + STEP, neededCardinality);
        await (await pool.increaseObservationCardinalityNext(next)).wait();
    }
    console.log(`Target oracle capacity: ${next}`);
}

// Support 24-hour TWAP: 9,764 observations
await increaseOracleCapacity(poolAddress, 24);
```

The new slots start empty. The pool fills one at most once per block, when a swap changes the tick or liquidity changes in the active range. A 24-hour TWAP works once the oldest observation is 24 hours old.

## TWAP Considerations

### Observation Cardinality

- Default cardinality is 1 (current observation only)
- Must increase for TWAP calculations
- Increasing cardinality costs gas once

### TWAP vs Spot Price

| Aspect | Spot Price | TWAP |
|--------|------------|------|
| Source | `slot0.sqrtPriceX96` | `observe()` |
| Manipulation | Easy (single block) | Difficult (many blocks) |
| Use Case | UI display | Oracles, liquidations |
| Gas | Very low | Low |

### Security

- TWAP is manipulation-resistant but not manipulation-proof
- Longer periods are more secure but less responsive
- Consider multiple pool TWAP for critical applications

## Related

- [VinuSwapPool](../core/pool.md)
- [Core Concepts](../../overview/concepts.md)
