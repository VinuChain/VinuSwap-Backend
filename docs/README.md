# VinuSwap Protocol

VinuSwap is a decentralized exchange (DEX) protocol built on VinuChain, based on the Uniswap V3 architecture with custom enhancements for the VinuChain ecosystem.

## What is VinuSwap?

VinuSwap implements **concentrated liquidity**, allowing liquidity providers to allocate capital within custom price ranges. This capital efficiency improvement enables:

- **Up to 4000x capital efficiency** compared to constant product AMMs
- **Customizable fee tiers** for different pair volatilities
- **NFT-based liquidity positions** with optional locking
- **Dynamic fee discounts** based on token holdings

## Key Features

### Concentrated Liquidity
Liquidity providers can concentrate their capital within specific price ranges, earning fees only when the market trades within their selected range.

### Position Locking
VinuSwap extends the standard position manager with **position locking** - allowing liquidity providers to lock their positions until a specified timestamp.

### Dynamic Fee Management
The protocol supports pluggable fee managers that can:
- Provide tiered discounts based on token holdings
- Override fees on a per-pool basis
- Implement custom fee logic

### Multi-Account Fee Distribution
Protocol fees can be distributed to multiple accounts with configurable shares through the Controller contract.

## Architecture Overview

See [Architecture](overview/architecture.md) for the contract layers and how they
connect.

## Getting Started

<table>
  <tr>
    <td>
      <strong>New to VinuSwap?</strong><br/>
      Start with the <a href="overview/concepts.md">Core Concepts</a> to understand concentrated liquidity and the protocol architecture.
    </td>
  </tr>
  <tr>
    <td>
      <strong>Ready to Integrate?</strong><br/>
      Follow the <a href="guides/local-environment.md">Local Environment Setup</a> guide to start building.
    </td>
  </tr>
  <tr>
    <td>
      <strong>Looking for Contract Details?</strong><br/>
      Check the <a href="reference/core/overview.md">Contract Reference</a> for complete API documentation.
    </td>
  </tr>
</table>

## Quick Links

| Resource | Description |
|----------|-------------|
| [Core Concepts](overview/concepts.md) | Understand concentrated liquidity and protocol mechanics |
| [Swap Guide](guides/swapping.md) | Implement token swaps in your application |
| [Liquidity Guide](guides/providing-liquidity.md) | Add and manage liquidity positions |
| [SDK Reference](sdk/overview.md) | TypeScript SDK for VinuSwap integration |
| [Contract Reference](reference/core/overview.md) | Complete smart contract API documentation |
| [Deployment Guide](deployment/overview.md) | Deploy VinuSwap to VinuChain |

## Contract Addresses

### VinuChain Mainnet

| Contract | Address |
|----------|---------|
| VinuSwapFactory | `0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe` |
| SwapRouter | `0x48f450475a8b501A7480C1Fd02935a7327F713Ad` |
| NonfungiblePositionManager | `0xF699ec0764741f66F81068665eFFAeefA3c6037a` |
| VinuSwapQuoter | `0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C` |
| NonfungibleTokenPositionDescriptor | `0xCA04dFDEE5778f6c23a7BdBa46A8D95F5094e4B5` |
| Controller | `0x47fF80713b1d66DdA47237AB374F3080E2075528` |

Fee-manager addresses, deploy blocks/transactions, code hashes and the legacy
deployments are in [`deployments/vinuchain-207.json`](deployments/vinuchain-207.json);
the live ownership and fee-policy state is in [OWNERSHIP.md](OWNERSHIP.md).

## Security

VinuSwap keeps Uniswap V3's core protections:

- **Reentrancy Protection** - Pool state changes are locked, except the one-time `initialize`
- **Delegatecall Prevention** - Core contracts cannot be used as implementation targets
- **Callback Validation** - Ensures callbacks originate from legitimate pools

For security-related inquiries, please refer to the [Security Companion Document](../Security%20Companion%20Document.pdf).

## License

VinuSwap's own code is under the [MIT licence](../LICENSE): the SDK, the scripts, these docs and the contracts with an MIT header, except the third-party code listed below. Code copied or adapted from others keeps its licence. In a Solidity file, the `SPDX-License-Identifier` line decides:

| Header | Files | Text |
|---|---|---|
| `MIT` | VinuSwap's own contracts, such as the Controller, the fee managers and the limit-order settlement | [MIT](../LICENSE) |
| `MIT` | `contracts/periphery/libraries/HexStrings.sol`, copied from Uniswap v3-periphery, which took it from OpenZeppelin | [MIT, OpenZeppelin](../LICENSES/MIT-OpenZeppelin-4.0.0.txt) |
| `MIT` | `contracts/periphery/libraries/TokenRatioSortOrder.sol`, copied from Uniswap v3-periphery | The MIT terms, granted by Uniswap |
| `BUSL-1.1` | The pool, its factory, its deployer and `NoDelegateCall`, adapted from Uniswap v3-core | [BUSL-1.1](../LICENSES/BUSL-1.1.txt), with the terms Uniswap Labs set as licensor, not VinuSwap. By those terms, Uniswap's code moved to GPL-2.0-or-later on 1 April 2023 at the latest |
| `GPL-2.0-or-later` | Most interfaces of the core contracts and most periphery contracts, from Uniswap | [GPL-2.0-or-later](../LICENSES/GPL-2.0-or-later.txt) |
| `GPL-3.0-or-later`, `GPL-3.0` | `contracts/extra/WETH9.sol`, from dapphub/ds-weth, and `contracts/test/MockERC20.sol` | [GPL-3.0](../LICENSES/GPL-3.0-or-later.txt), the same text for both headers. `GPL-3.0` means version 3 only |
| `UNLICENSED` | Test helpers in `contracts/test/core` and `contracts/test/periphery`, with the header Uniswap gave them | None: VinuSwap grants no licence for these |

The tests in `test/core` are adapted from Uniswap v3-core and are covered by its change to GPL-2.0-or-later. The tests in `test/periphery` are adapted from Uniswap v3-periphery, under GPL-2.0-or-later.

`docs/limit-orders/LimitOrderSettlement.standard-input.json` holds a copy of each source file the contract is built from. Among them are 17 files from [OpenZeppelin 5.7.0](../LICENSES/MIT-OpenZeppelin-5.7.0.txt) (MIT) and three from Uniswap (GPL-2.0-or-later). Each copy keeps its header.
