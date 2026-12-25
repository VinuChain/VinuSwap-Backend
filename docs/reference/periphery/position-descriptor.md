# NonfungibleTokenPositionDescriptor

The NonfungibleTokenPositionDescriptor generates metadata and SVG visualizations for position NFTs.

**Source:** `contracts/periphery/NonfungibleTokenPositionDescriptor.sol`

## Overview

The descriptor:
- Generates on-chain SVG images for position NFTs
- Provides ERC721 `tokenURI` metadata
- Displays position details (tokens, fee tier, range)

## Functions

### tokenURI

```solidity
function tokenURI(
    INonfungiblePositionManager positionManager,
    uint256 tokenId
) external view override returns (string memory)
```

Returns the full URI for a position NFT's metadata.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `positionManager` | `INonfungiblePositionManager` | Position manager contract |
| `tokenId` | `uint256` | NFT token ID |

**Returns:**

A base64-encoded data URI containing JSON metadata. For position 2 (VINU/WVC, 1%), the live descriptor returns:

```json
{
  "name": "Uniswap - 1% - VINU/VinuSwap Position - 0.00000000000000000000000000000014677<>3383600000000000000000000000000",
  "description": "This NFT represents a liquidity position in a Uniswap V3 VINU-VinuSwap Position pool. ...",
  "image": "data:image/svg+xml;base64,..."
}
```

## Known Defects

The live descriptor `0xCA04dFDEE5778f6c23a7BdBa46A8D95F5094e4B5` has three defects:

- `nativeCurrencyLabel()` is `VinuSwap Position` instead of `VC`, so WVC shows under that label.
- Names and descriptions carry Uniswap branding.
- `tokenURI` reverts for some very wide ranges in pairs of an 18-decimal and a 6-decimal token, such as USDT/WVC and VIR/USDT: a range end beyond about tick ±611,000 that is not the exact full-range tick can overflow the price calculation. Live positions 1, 3, 4 and 20 are affected. Handle the revert instead of assuming every position has metadata.

They cannot be fixed in place: the descriptor address is immutable in the live NonfungiblePositionManager, so a fix needs a new descriptor and a new position manager. The cause is in [OWNERSHIP.md](../../OWNERSHIP.md#known-immutable-defect-position-nft-descriptor).

## Generated SVG

The SVG visualization includes:

- **Token symbols** - Both tokens in the pair
- **Fee tier** - Pool fee percentage
- **Range** - Minimum and maximum tick, and a curve showing the range
- **Position ID** - Token ID
- **Token addresses** - Animated along the border

## Dependencies

### NFTDescriptor Library

`tokenURI` reads the position and pool, picks the base and quote token, and passes them to `NFTDescriptor.constructTokenURI`, which builds the JSON. The quote token is `token1`, or `token0` when `token1` is WVC.

### NFTSVG Library

`NFTDescriptor` uses `NFTSVG` to build the image.

## Token Symbol Resolution

The descriptor resolves token symbols in this order:

1. For WVC, uses `nativeCurrencyLabel()`
2. Calls `symbol()` on the token contract
3. Falls back to a truncated address if the call fails

## Constructor

```solidity
constructor(
    address _WETH9,
    bytes32 _nativeCurrencyLabelBytes
)
```

| Parameter | Description |
|-----------|-------------|
| `_WETH9` | Wrapped native currency address |
| `_nativeCurrencyLabelBytes` | Native currency symbol (e.g., "VC") |

## Integration

`NonfungiblePositionManager.tokenURI(tokenId)` calls the descriptor, and reverts without a message if the token does not exist.

## Related

- [NonfungiblePositionManager](position-manager.md)
- [NFTDescriptor Library](../libraries/overview.md)
