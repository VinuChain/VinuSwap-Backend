# Fair launchpad spec (LP-SPEC)

> **Status: specification, not deployed.** No launchpad contract exists on
> chain yet. This document is the input to
> [LP-CONTRACT (#32)](https://github.com/VinuChain/VinuSwap-Backend/issues/32),
> the audit (#33, #48), the deployment to VinuSafe (#49) and the launch pages
> ([F-LAUNCH, VinuSwap-Frontend#147](https://github.com/VinuChain/VinuSwap-Frontend/issues/147)).
> Ticket: [LP-SPEC (#31)](https://github.com/VinuChain/VinuSwap-Backend/issues/31).

This spec uses the terms in VinuSwap-Frontend's
[GLOSSARY.md](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/GLOSSARY.md)
(**Position lock**, **VinuSafe**, **Deployer EOA**, **Controller**, **Fee
manager**, **Registry**, **Swap route**). It adds these:

- **Launch**: one token sale run by the launchpad, from creation to
  graduation or failure.
- **Launch token**: an ERC-20 that the launchpad's `LaunchFactory` deployed.
  No other token is a launch token, whatever its name.
- **Sale price** (`P`): the fixed price, in WVC per launch token, that every
  buyer in a launch pays.
- **Graduation**: the single transaction that ends a successful launch. It
  creates (or reconciles) the VinuSwap pool, adds the launch's liquidity and
  locks it.
- **Launch LP**: the liquidity position that graduation mints. The
  `LaunchLpVault` holds it under a **Position lock**.

## 1. Goal and scope

Anyone can launch a token on VinuSwap in a way that buyers can check before
they buy:

1. **Locked LP by default.** The pool's launch liquidity sits under a
   **Position lock** in a vault that has no owner. By default the lock is
   permanent, and the vault can still collect trading fees for the creator.
2. **Team vesting.** The team allocation is capped and vests on chain, with a
   cliff. Nobody can revoke it or speed it up.
3. **Anti-sniper rules.** Every buyer pays the same price, so being first
   gives no advantage. No launch token can trade, or be added to a pool,
   before graduation. The pool opens at or above the sale price, with the
   locked liquidity already in it.
4. **Signals on the token page.** The token page and the **Swap route** show
   the lock, the vesting and the sale rules before anyone buys.

The launchpad builds on two things VinuSwap already has: permissionless
`Controller.createStandardPool` and `NonfungiblePositionManager.lock`
(section 3).

**Non-goals for v1.** These are left out on purpose, and section 11 explains
why:

- quote tokens other than WVC;
- bonding curves and price-discovery auctions;
- per-wallet caps and allowlists;
- protocol launch fees;
- off-chain token metadata (logo, description, links);
- upgradeable contracts.

## 2. Comparison: what we take from each leader

The plan's feature matrix
([vinuswap-100x-plan.html](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/plans/100x/vinuswap-100x-plan.html),
row "Fair launchpad") lists Uniswap's **CCA auctions**, PancakeSwap's
**CakePad** and Raydium's **LaunchLab**, and sets VinuSwap's target as
**"Locked LP, anti-sniper"** ("Better than LaunchLab"). The sources for
every claim below are in [section 13](#13-sources-and-evidence). The
verified quotes are in the PR description.

| | Raydium LaunchLab [R] | PancakeSwap CAKE.PAD [C] | Uniswap CCA + Liquidity Launcher [U] | **VinuSwap fair launchpad (this spec)** |
|---|---|---|---|---|
| Who can launch | anyone, or third-party platforms with their own fees | curated: projects pass Pancake's due diligence | anyone (permissionless) | anyone, while the factory is unpaused |
| Sale mechanism | bonding curve (three shapes supported; only constant-product configs exist today); buyers can buy **and sell** on it | one fixed price per event; overflow (pro-rata) commitments, no individual cap | continuous clearing auction: bids spread over blocks, one clearing price per block | **fixed price, overflow pro-rata**, no individual cap (section 5.2) |
| Does being first help? | yes: the curve price rises with each buy | no: pro-rata at one price | little: same price per block, supply released over time | **no**: one price, pro-rata |
| Below target | stays on the curve with no pool, and no refund | the sale still proceeds | `exitBid` refunds everything | **refund all** below `softCap`, or if not graduated within 7 days |
| Pool after the sale | migration to CPMM, signed by a permissioned migration wallet | "seeded and listed on Pancake as soon as the event ends" (who seeds it and whether it's locked: not documented) | anyone can `migrate` into a v4 pool at the clearing price | **permissionless atomic graduation** into a VinuSwap v3 pool at `P` (sections 5.3, 5.5) |
| LP lock | 90% of LP burned, 10% locked under a platform Fee Key (Raydium config); fees through Burn & Earn | not documented | not enforced by default: "a `positionRecipient` who will withdraw the liquidity position immediately" is a listed risk; an optional timelocked recipient exists | **always locked** in an ownerless vault: permanent by default, ≥ 365 days if timed; fees go to the creator |
| Team vesting | optional: cliff plus linear unlock; locked share capped at 30% by default | supported, but "current … launches are conducted without any lockup" | not part of the auction | **capped at 20%**; cliff ≥ 90 days; ≥ 365 days in total; no revoke |
| Anti-sniper claim | no dedicated feature documented | no anti-bot rule documented | the stated design goal: "Sniping and last-minute gaming become ineffective" | same price for all, no pre-graduation market, pool opens ≥ `P` with locked LP (section 5.4) |
| Admin | program upgradeable through a 3/4 Squads multisig with a 24 h timelock; closed source | one contract per event; no public source found | auction and strategy are permissionless with no owner; the protocol-fee controller is governance-owned | one owner (VinuSafe, two-step) who can only pause **new** launches; no upgrades (section 7) |

**What we take from each:**

- **From LaunchLab:** permissionless creation, locked LP that keeps earning
  fees, and a fixed supply with no mint authority.
- **From CakePad:** the fixed-price overflow sale, with pro-rata fills and
  refunds.
- **From CCA:** permissionless, immutable parameters; refunds when the sale
  fails; and seeding the pool at the sale's own price.

**Where we go further:**

- the LP lock is mandatory and enforced on chain;
- vesting is mandatory and capped;
- buyers can't sell before graduation;
- the sale has no privileged migration signer;
- the owner has no power over funds.

## 3. What VinuSwap already provides (read live)

All values were read with read-only `eth_call` on VinuChain (chain ID 207),
at block **15,716,285** (2026-12-24 03:26:20 UTC), against the contracts in
[`docs/deployments/vinuchain-207.json`](../deployments/vinuchain-207.json).
The script and its output are in the PR
([#31](https://github.com/VinuChain/VinuSwap-Backend/issues/31) links it).

| Fact | Live value | Source |
|---|---|---|
| `Controller.owner()` | Deployer EOA `0x12BD0b15D5010De455DCe7944265Fe1D35a84023` | `Ownable` |
| `VinuSwapFactory.owner()` | Controller `0x47fF80713b1d66DdA47237AB374F3080E2075528` | so only the Controller can create pools (`VinuSwapFactory.sol:33`) |
| `Controller.defaultFeeManager(factory)` | OverridableFeeManager `0xA15770c5692646667c195446996e1fE9D210374c` (owner: Deployer EOA) | |
| `Controller.defaultTickSpacing(factory, fee)` | 500 → 10, 3000 → 60, **10000 → 200**; 100, 2500, 5000 → 0 (disabled) | |
| `createStandardPool(factory, A, B, 3000, 2^96)` from a random non-owner address, for two fresh addresses | **succeeds**, returns a pool address | permissionless (`Controller.sol:191–204`) |
| the same call with fee 2500 | reverts `Tick spacing not set` | |
| `Controller.createPool(...)` from a non-owner | reverts `Ownable: caller is not the owner` | owner-only (`Controller.sol:152–162`) |
| `createStandardPool` for VINU/WVC 10000, which exists (`0x5174703D…B9cC`) | reverts | one pool per pair and fee (`VinuSwapFactory.sol:46`) |
| `NonfungiblePositionManager` `0xF699ec0764741f66F81068665eFFAeefA3c6037a` | `factory()` = the factory, `WETH9()` = WVC `0xEd8c5530a0A086a12f57275728128a60DFf04230`; live bytecode contains the `lock(uint256,uint256,uint256)` selector | |
| `NPM.lock(1, now + 1 day, …)` from a random address | reverts `Not approved` | owner or approved operator only (`NonfungiblePositionManager.sol:196–199, 443`) |
| `NPM.positions(1)` | returns **11** words, `lockedUntil` last (VinuSwap's layout; owed amounts are in `tokensOwed(tokenId)`) | `NonfungiblePositionManager.sol:80–115` |
| **VinuSafe** `0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a` | `VERSION()` = `1.4.1`, `getThreshold()` = 2, `getOwners()` = 3 owners, `nonce()` = 22 | Safe proxy |

What this means for the launchpad:

- **Pool creation and initialisation happen together.** A pool's
  `initialize` is `onlyFactoryOwner` (`VinuSwapPool.sol:116–118, 275–276`),
  so only the Controller can call it. Both `createPool` and
  `createStandardPool` call it in the same transaction as the create
  (`Controller.sol:126–140`, `initialize` at line 137). So no pool ever sits uninitialised, but
  **whoever creates a pair's pool first sets its starting price**. Anyone can
  call `createStandardPool`, so an attacker can create the launch pool early at
  any price. Graduation handles this (section 5.5).
- **A launch pool's fee manager is the Controller's default.**
  `createStandardPool` doesn't take a fee manager. It uses
  `defaultFeeManager(factory)`, which is OverridableFeeManager today. The
  pool's `feeManager` is immutable (`VinuSwapPool.sol:58`).
- **A Position lock only blocks `decreaseLiquidity`.** `lock()` can only
  extend a lock. It has no upper bound and no unlock, and the NFT's owner or
  any approved operator can call it. `collect`, `increaseLiquidity`, transfers
  and `burn` still work, and `burn` needs zero liquidity first. See
  [OWNERSHIP.md → Position locks](../OWNERSHIP.md). An approved operator can
  extend a lock, and an NFT holder can transfer it, so the launchpad keeps the
  NFT in a vault that never approves anyone (section 4.4).
- **`permit` accepts ERC-1271 signatures.** When the NFT's owner is a
  contract, NPM's `permit` asks it through `isValidSignature`
  (`ERC721Permit.sol:76–77`). So the vault must not implement ERC-1271.

## 4. Contracts

v1 adds five contracts. Only `LaunchFactory` has an owner. There are no
proxies and no upgrade paths.

| Contract | Instances | Owner | Holds |
|---|---|---|---|
| `LaunchFactory` | one | **VinuSafe**, two-step (section 6) | nothing (the registry of launches) |
| `LaunchSale` | one per launch, deployed by the factory | none | the launch token's whole supply until graduation; the WVC buyers commit |
| `LaunchToken` | one per launch, deployed by the factory | none | — (the supply is minted to the factory and moved to the sale in the same transaction) |
| `LaunchLpVault` | one, deployed by the factory's constructor | none | every Launch LP NFT |
| `LaunchVesting` | one per launch that has a team allocation | none | the team allocation |

There is one architecture. The factory deploys each launch's `LaunchToken`,
`LaunchSale` and (when `T > 0`) `LaunchVesting` with plain `new` (CREATE):
no clones, no proxies, and no per-launch storage inside the factory.
`LP-CONTRACT` may not:

- add an owner or an admin role to any contract other than `LaunchFactory`;
- add a privileged function beyond those in section 7.

Every runtime must fit EIP-170 (24,576 bytes). The enforcing CI check is
`test/vinuswap-deltas.spec.ts:310–323` ("every deployable non-test artifact
fits EIP-170"). `hardhat size-contracts` only reports sizes. If one doesn't fit, `LP-CONTRACT` stops and
amends this spec in a reviewed change before splitting anything.

### 4.1 `LaunchToken`

- OpenZeppelin `ERC20` (3.4, the repo's version), 18 decimals. Its whole
  fixed supply is minted once, in the constructor, to the factory, which
  hands it to the launch's `LaunchSale` in the same `createLaunch`
  transaction (section 4.2).
- No owner, no `mint`, no pause, no blacklist, no transfer fee or tax, and no
  transfer hooks. Trading limits and taxes in a token are themselves rug
  vectors, so v1's anti-sniper rules live in the sale (section 5), not in the
  token.
- `name`: 1–32 bytes. `symbol`: 1–11 bytes. Both are printable ASCII only
  (`0x20`–`0x7E`), with no leading or trailing space. The factory checks this
  at creation, which blocks Unicode homoglyph look-alikes, such as a USDT
  spelled with a Cyrillic letter. It can't stop an ASCII copy of a real
  symbol. Section 9 covers that.

### 4.2 `LaunchFactory`

- `createLaunch(params)`: permissionless while not paused. It checks every
  bound in section 5.1 before deploying anything; all of them, the
  price-ratio bound included, are independent of the token's address. Then,
  in this order, all in one transaction:
  1. deploys the `LaunchToken`, minting its whole supply to the factory;
  2. deploys the `LaunchVesting` if `T > 0`;
  3. deploys the `LaunchSale`, passing it the token and vesting addresses;
  4. records the launch (`token → sale`);
  5. transfers the whole supply to the `LaunchSale`;
  6. emits `LaunchCreated(launchId, token, sale, vesting, creator, params)`.

  The factory never holds tokens after this call returns.
- `launchOf(token) → (launchId, sale)` is non-zero only for tokens this
  factory deployed. `isLaunchToken(token)` is the same check as a bool. Both
  are the on-chain source of truth for "is this a launch token" (section 8).
- Constructor arguments, all immutable: `controller`, `factory` (the
  VinuSwapFactory), `positionManager`, `wvc`, and `initialOwner` (the
  deployer, per section 6). The constructor deploys `LaunchLpVault`, starts
  **paused**, and checks that `positionManager.factory() == factory` and
  `positionManager.WETH9() == wvc`.

### 4.3 `LaunchSale`

This contract runs the state machine in section 5.2, holds the commitments,
and does graduation, claims and refunds. It keeps its own internal
accounting and never reads its own `balanceOf`, so tokens or WVC that someone
sends it directly don't change any outcome.

Every external state-changing entry point (`commit`, `graduate`, `claim`,
`refund`) is `nonReentrant` and follows checks-effects-interactions. The one
exception is `uniswapV3SwapCallback`. The pool calls it synchronously in the
middle of `graduate()`'s reconciliation swap (section 5.5), so it can't carry
the same OpenZeppelin `nonReentrant` guard. Instead it is guarded by two
checks:

- a `graduating` flag, which `graduate()` sets just before the swap and
  clears just after;
- `msg.sender == pool`, the launch's pool, recorded before the swap.

It pays only the exact positive delta the pool reports, in the token being
sold. The pool calls the callback even when both deltas are zero
(`VinuSwapPool.sol:786, 792`), which happens when reconciliation moves the
price across empty ticks. So an authenticated `(0, 0)` callback must succeed
and pay nothing. That's unlike `SwapRouter.sol:62`, which rejects it. Test
it in both directions.

Payouts are pull-based and paid in WVC (the contract never sends native VC),
so there are no unbounded loops.

### 4.4 `LaunchLpVault`

- NPM's `mint` uses `_mint`, not `_safeMint`
  (`NonfungiblePositionManager.sol:172`), so the vault gets no
  `onERC721Received` callback when graduation mints to it. Registration is an
  explicit call instead: `register(tokenId, …)`. It is callable only by a
  `LaunchSale` that the factory deployed, once per launch. It checks:
  - `NPM.ownerOf(tokenId) == vault`;
  - the position's `token0`, `token1` and `fee` match the launch;
  - its ticks are the full range;
  - the `tokenId` isn't registered yet.

  The vault's `onERC721Received` reverts, so it refuses NFTs sent with
  `safeTransferFrom`. An NFT pushed in with a plain `transferFrom` is
  unregistered, and the vault can't move it.
- For each registered `tokenId` it keeps a permanent record. It is never
  deleted, so pages can show lock history after the NFT has left the vault.
  The record holds:
  - the launch;
  - `feeRecipient`;
  - `unlockTime` (`type(uint256).max` means permanent);
  - `liquidityAtLock`;
  - `released` and `releasedAt`.

  `recordOf(tokenId)` returns it, and `lpTokenIdOf(launch)` maps a launch to
  its position.
- `register` calls `NPM.lock(tokenId, unlockTime, deadline)` as the NFT's
  owner, so the lock is enforced by NPM itself, not only by the vault's
  code.
- `collectFees(tokenId)` is permissionless while the position isn't
  released. It calls `NPM.collect` with the maximum amounts and sends them
  straight to `feeRecipient`.
- `setFeeRecipient(tokenId, newRecipient)` can only be called by the current
  `feeRecipient`, and the new value must be non-zero.
- `release(tokenId)` works only for a timed lock, only once, and only when
  `block.timestamp >= unlockTime`. In order, it:
  1. collects all outstanding fees to the current `feeRecipient` (a final
     `collect` with the maximum amounts), so the NFT's new holder doesn't
     inherit fees that belong to the fee recipient;
  2. sets `released = true` and `releasedAt = block.timestamp`;
  3. sends the NFT to the launch's `lpBeneficiary`. After release the beneficiary may withdraw and burn the
  position, after which NPM's `positions(tokenId)` reverts
  `Invalid token ID`. That is why the vault's record is the history. A
  permanent lock has no release path.
- It never calls `approve` or `setApprovalForAll`, never implements ERC-1271
  `isValidSignature`, and has no other function that moves an NFT.

### 4.5 `LaunchVesting`

- `createLaunch` deploys it before the sale exists. Its immutables are
  `token`, `factory`, `beneficiary`, `cliff`, `duration` and `amount`
  (`= T`). It has no revoke and no owner.
- **Start.** `start()` can only be called by the launch's own sale
  (`msg.sender == factory.launchOf(token).sale`), only once, and only
  during `graduate()`, after `LaunchSale` has transferred exactly `amount`
  to it. It sets `startTime = block.timestamp`. Before `start()`, `release()`
  reverts. If the launch fails, `start()` is never called and the contract
  never receives tokens.
- **Schedule.** `vested(t)` is:
  - `0` while `t < startTime + cliff`;
  - `amount · min(t − startTime, duration) / duration` (rounded down) from
    the cliff onwards.

  So at the cliff the linearly accrued amount unlocks at once, and the rest
  vests linearly until `startTime + duration`.
- `release()` is permissionless and pays `vested(now) − released` to
  `beneficiary`.

## 5. Launch rules

### 5.1 Parameters and on-chain bounds

The creator sets these at `createLaunch`. The factory enforces the bounds as
constants: changing a bound needs a new factory, and no owner can change it.

| Parameter | Meaning | Bound (enforced) |
|---|---|---|
| `name`, `symbol` | token metadata | section 4.1 |
| `totalSupply` | fixed supply, 18 decimals | 10^6 to 10^15 whole tokens |
| `saleTokens` (`S`) | tokens sold in the sale | ≥ 20% of `totalSupply` |
| `hardCap` (`H`) | WVC raised if fully subscribed | > 0; sets the sale price `P = H / S` |
| `softCap` | minimum raise for success | 20%–100% of `H` |
| `lpQuoteBps` | share of the raise paired into the Launch LP | 5,000–10,000 (50–100%) |
| `teamTokens` (`T`) | vested team allocation | derived: `T = totalSupply − S − S·lpQuoteBps/10⁴`; must be 0–20% of `totalSupply` |
| `teamBeneficiary`, `cliff`, `vestingDuration` | vesting | when `T > 0`: beneficiary non-zero, `cliff` ≥ 90 days, `vestingDuration` ≥ 365 days and ≤ 4 years, `cliff < vestingDuration` |
| `startTime`, `endTime` | commit window | `startTime` ≥ creation + 1 hour and ≤ creation + 30 days; `endTime − startTime` from 1 to 14 days |
| `lpLock` | `PERMANENT` (default) or `TIMED(lockDuration)` | timed: `lockDuration` ≥ 365 days |
| `lpBeneficiary` | receives a timed Launch LP NFT on release | non-zero when timed |
| `feeRecipient` | receives the Launch LP's trading fees | non-zero |
| `proceedsRecipient` | receives the raise not paired into the LP | non-zero |

Fixed in v1: the quote token is **WVC**, the pool fee is **10,000 (1%)**,
the Launch LP is **full range**, and the graduation window is **7 days**
after `endTime`.

A full-range position is `[−887200, 887200]`. That's the widest range
usable at tick spacing 200: TickMath allows ±887272, rounded inward to a
multiple of 200. It goes out of range only at prices beyond those ticks,
which are extremes far outside any realistic launch price.

The derived `teamTokens` keeps the books exact. If the sale fills, the Launch
LP pairs `S·lpQuoteBps/10⁴` tokens with `H·lpQuoteBps/10⁴` WVC at exactly
`P`.

`createLaunch` also enforces a **price-ratio bound**:
`H < S · 2^64` and `S < H · 2^64`, so both `H / S` and `S / H` are below
2^64. This bound is symmetric, so it holds whichever token order the
launch token ends up in, and the factory checks it before deploying
anything. It keeps the encoded price in section 5.3 inside 256 bits, and its
square root (rounded down) in `[2^64, 2^128)`, well within TickMath's
`[MIN_SQRT_RATIO, MAX_SQRT_RATIO)`.

### 5.2 State machine

```
Created ──startTime──► Open ──endTime──► Ended ──graduate()──► Graduated
                                           │
                                           └─(raised < softCap, or
                                              not graduated by endTime + 7 days)──► Failed
```

These states are derived from time and storage. No privileged call moves a
launch between them.

| State | Allowed calls | Not allowed |
|---|---|---|
| Created | — (the page shows the rules; no commits yet) | commit |
| Open | `commit(amount)` (WVC, or native VC wrapped on entry) | graduate, claim, refund |
| Ended, raised ≥ softCap, before `endTime + 7 days` | `graduate()` (anyone) | commit, claim, refund |
| Graduated | `claim()`: tokens, plus any oversubscription refund | commit, refund |
| Failed | `refund()`: the buyer's full commitment | commit, graduate, claim |

**Commitments and allocation.** Let `C` be the total committed:

- `C < softCap` at `endTime`: the launch **fails**, and every buyer can call
  `refund()` for their full commitment.
- Otherwise the sale succeeds, with raised `R = min(C, H)`. For each buyer
  with commitment `c`, in integer arithmetic, rounding down:
  - charged: `charged = c` if `C ≤ H`, else `charged = c · H / C`
    (oversubscribed: everyone is filled at the same pro-rata ratio, so the
    timing of a commit doesn't matter);
  - refund: `refund = c − charged`;
  - tokens: `tokens = charged · S / H` (the price `P = H / S`, applied
    exactly).
- Rounding down in `tokens` costs a buyer less than the price of one
  token-wei (10⁻¹⁸ of a token). When `P < 1` (less than one WVC-wei per
  token-wei, which is typical), `charged > 0` always buys at least one
  token-wei.
- Rounding down in `charged` leaves at most one wei per buyer unaccounted.
  So graduation spends `R − n` (section 5.3), where `n` is the number of
  distinct buyers, which keeps WVC solvent. The leftover dust stays in
  `LaunchSale` and is never paid out.

**Failure.** A failed launch moves no launch token at all: no vesting, no
LP, no burn. The supply stays in `LaunchSale` forever, and a failed launch
token is never tradeable.

### 5.3 Graduation

**Token order and price encoding.** A VinuSwap pool sorts its two tokens by
address (`Controller.sol:135`, `VinuSwapFactory.sol:36`). Its `slot0` price
is `token1` per `token0` in raw units, and NPM's `mint` takes amounts in that
order. The launch token is `token0` when `token < WVC`, and `token1`
otherwise. Throughout this spec, prices are the **launch-token price** (WVC
per launch token). Every pool-level value is derived from that, as follows,
using an integer square root that rounds down:

| | Launch token is `token0` (`token < WVC`) | Launch token is `token1` (`token > WVC`) |
|---|---|---|
| `sqrtPriceX96(P)` at sale price `P = H / S` | `sqrt(mulDiv(H, 2^192, S))` | `sqrt(mulDiv(S, 2^192, H))` |
| Launch-token price below `P` means | pool `sqrtPriceX96` < target | pool `sqrtPriceX96` > target |
| Buying launch token (WVC in) | `zeroForOne = false` | `zeroForOne = true` |
| Selling launch token (WVC out) | `zeroForOne = true` | `zeroForOne = false` |
| `mint` amounts `(amount0, amount1)` | `(launch tokens, WVC)` | `(WVC, launch tokens)` |

"At `P`" means the pool's `sqrtPriceX96` equals the target in the first
row exactly. "≥ `P`" compares launch-token prices: in `sqrtPriceX96`
terms, that's `≥` the target when the launch token is `token0`, and `≤` the
target when it's `token1`.

**Precision.** `mulDiv` is full-precision (512-bit intermediate) and must
not overflow: Uniswap's `FullMath.mulDiv`. The repo already uses it from
`@uniswap/v3-core`, as `LiquidityAmounts.sol:4` does. A
plain `(H << 192) / S` is wrong. In Solidity 0.7.6, `<<` truncates to 256
bits. With 500 WVC and 500,000 sale tokens, that gives about
0.0000039 WVC per token instead of 0.001. Section 5.1's price-ratio bound
keeps every `mulDiv` result below 2^256.

`LP-CONTRACT` checks both formulas against reference vectors computed
independently with arbitrary-precision arithmetic, for example Python
integers or the Uniswap SDK's `encodeSqrtRatioX96`. The vectors cover both
orders and include:
- `H = 500e18`, `S = 500,000e18`;
- each end of the price-ratio bound.

It also runs at least one fork launch with the launch token in each order.

`graduate()` runs in one transaction. If any step fails, the whole call
reverts, and the launch becomes `Failed` once the graduation window closes.
So funds can never be stuck.

1. **Amounts** (integer arithmetic, rounding down):
   - spendable `R' = R − n`;
   - LP quote `Q = R' · lpQuoteBps / 10⁴`;
   - proceeds `R' − Q`;
   - sold tokens `sold = R · S / H` (at least `Σ tokens` over all buyers);
   - LP tokens `L = Q · S / H`, which pairs exactly with `Q` at `P`.
2. **Pool.** Read `pool = factory.getPool(token, WVC, 10000)`.
   - If there's no pool, call
     `Controller.createStandardPool(factory, token, WVC, 10000, sqrtPriceX96(P))`.
   - If a pool exists, check that `pool.tickSpacing() == 200` and
     `pool.feeManager() == Controller.defaultFeeManager(factory)`. If either
     check fails, revert (the owner could have created the pool with
     different parameters). Otherwise, reconcile its price (section 5.5).
3. **Mint.** Approve NPM for exactly the amounts needed, then call
   `mint(token0, token1, 10000, −887200, 887200, amount0, amount1, …, recipient = LaunchLpVault)`.
   The tokens and amounts are in address order (see the table above).
   Graduation reads the pool price in the same transaction, so the minimum
   amounts are exact, not a slippage tolerance. They are the
   `LiquidityAmounts.getAmountsForLiquidity` result at the pool's current
   `sqrtPriceX96` for the computed liquidity, less 1 wei for rounding.
   Require `liquidity > 0`.
4. **Lock.** `LaunchSale` calls `LaunchLpVault.register(tokenId, …)`
   (section 4.4). The vault checks the position and calls
   `NPM.lock(tokenId, unlockTime, deadline)` as its owner. A permanent lock
   uses
   `unlockTime = type(uint256).max`. A timed lock uses
   `graduationTime + lockDuration`.
5. **Leftovers.** These all go to the dead address
   `0x000000000000000000000000000000000000dEaD`:
   - unsold tokens (`S − sold`);
   - the unused LP allocation (`S · lpQuoteBps / 10⁴ − L`);
   - any launch token the mint didn't take.

   Burning by transfer leaves `totalSupply()` unchanged, so F-LAUNCH shows
   the dead address's balance as "burned".

   Any WVC the mint didn't take, including any reconciliation proceeds,
   goes to `proceedsRecipient`, along with the proceeds.
6. **Vesting.** If `T > 0`, transfer `T` to `LaunchVesting`, then call its
   `start()` (section 4.5).
7. **Finish.** Record the `tokenId`, the pool and the graduation time, and
   emit `Graduated(launchId, pool, tokenId, liquidity, unlockTime, sqrtPriceX96)`.
   Claims open in the same block.

### 5.4 Anti-sniper rules (summary)

| Rule | How it is enforced |
|---|---|
| Being first in the sale gives no advantage | Fixed price `P` with pro-rata fills when oversubscribed (section 5.2) |
| The rules are public before anyone buys | `startTime` ≥ creation + 1 hour, and every parameter is immutable from `createLaunch` |
| No secondary market before graduation | The whole supply sits in `LaunchSale`. Buyers hold claims, not tokens, until `Graduated`, so nobody can sell, transfer or LP the token early |
| No thin-liquidity window at launch | Graduation creates (or reconciles) the pool, mints the Launch LP and locks it in one transaction |
| The pool never opens below the sale price | Section 5.5 |
| No hidden trading rules | The token has no taxes, limits or blacklist (section 4.1) |

**Residual risk.** The first trades after graduation are an ordinary AMM
race, the same as after a LaunchLab migration or a CCA pool seeding. The spec
limits it: the pool opens at or above `P`, with 50–100% of the raise as locked
full-range liquidity. F-LAUNCH shows how oversubscribed the sale was before
the pool opens.

### 5.5 Pool pre-created by someone else

Anyone can call `createStandardPool(token, WVC, 10000, anyPrice)` once the
launch token exists. Before graduation, nobody but `LaunchSale` holds the
launch token. So any liquidity in such a pool can only be one-sided WVC,
sitting at prices **below** the pool's current price (a range below the
current price holds only the quote side). Graduation makes the pool's price
equal `P` before minting. Prices and swap directions here are in
launch-token terms; section 5.3's table maps them to `zeroForOne` and
`sqrtPriceX96` for each token order.

- **Launch-token price < `P`.** Buy the launch token with WVC (a 1-wei
  exact input), with `sqrtPriceLimitX96` set to the target. On the
  expensive side of the current price there's no launch-token liquidity, so
  the price moves to `P` for zero or dust cost. If any launch token comes
  out, the invariant was broken: revert.
- **Launch-token price > `P`.** Sell the launch token for WVC, with the
  limit at the target, spending at most **10% of `L`** (the reconcile
  budget). Across empty
  ticks the price moves for free. Any WVC liquidity it crosses buys launch
  tokens at prices **≥ `P`**: no cheaper than the sale. The WVC it receives
  is added to the LP quote.
  - If the price reaches `P`, mint at `P`.
  - If the budget runs out first, the pool sits at some `P' > P`, and
    graduation mints at `P'` with what's left. The quote side then binds, and
    the unused tokens are burned (step 5).

  The 10% cap limits what an attacker who seeds WVC liquidity just above `P`
  can buy before claims open: at most 10% of `L`, at the sale price or
  higher. Either way the pool opens at **≥ `P`**, under a locked full-range
  position.
- **The pool has the wrong `tickSpacing` or `feeManager`.** Revert. Only the
  Controller owner can create such a pool (`createPool` is owner-only). If
  it's never fixed, the launch fails after the window and refunds open.

The swap callback (`uniswapV3SwapCallback`) is guarded as section 4.3 says:
it pays only while `graduating` is set, and only to `msg.sender == pool`.

## 6. Custody model and deploy-and-handover sequence

**Owner.** `LaunchFactory` is owned by **VinuSafe**
`0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a` (Safe v1.4.1, 2-of-3, read
live in section 3). Check the address character by character. Never use
`0x4bF2…aC76`, which has the same owners but a threshold of 1
([BE#20](https://github.com/VinuChain/VinuSwap-Backend/issues/20)). No other
launchpad contract has an owner.

**Two-step ownership.** The factory uses `Ownable2Step` semantics:

- `transferOwnership(newOwner)` (owner only) sets `pendingOwner`.
- `acceptOwnership()` can only be called by `pendingOwner`. It makes them
  the owner and clears `pendingOwner`.
- `renounceOwnership()` always reverts.

The repo builds with solc 0.7.6 and OpenZeppelin 3.4, which has no
`Ownable2Step`. `LP-CONTRACT` either hand-writes the same semantics, with
OpenZeppelin 4.9's `Ownable2Step` events and storage names, or justifies a
second compiler in its PR. The tests are the same either way. With two
steps, a typo in the new owner's address can't lose the factory, because the
wrong address never accepts.

**Paused by default.** The factory deploys paused. Only the owner can
unpause, and the plan is that only VinuSafe does it, after accepting. So the
deployer key never runs a live launchpad.

**Sequence** (BE#49 runs it; BE#32 rehearses it on a chain-207 fork):

| # | Who | Action | Check afterwards |
|---|---|---|---|
| 0 | anyone | Preflight reads: VinuSafe `VERSION() == "1.4.1"`, `getThreshold() == 2`, `getOwners()` equal to the three owners recorded in the rehearsal; `Controller.defaultFeeManager(factory) != 0`; `Controller.defaultTickSpacing(factory, 10000) == 200`; `NPM.factory() == factory`; `NPM.WETH9() == WVC` | all hold, or stop |
| 1 | deployer | Deploy `LaunchFactory(controller, factory, npm, wvc, initialOwner = deployer)` from the audited commit | `owner() == deployer`, `pendingOwner() == 0`, `paused() == true`, `vault() != 0`; runtime bytecode matches the audited build (immutables accounted for) |
| 2 | deployer | `transferOwnership(VinuSafe)` | `pendingOwner() == VinuSafe`, `owner() == deployer` |
| 3a | anyone | Run the acceptance-file validation script against the deployed address: an `eth_call` of `acceptOwnership()` **from VinuSafe** must succeed | passes, or stop |
| 3b | VinuSafe | Execute `acceptOwnership()` from the acceptance file, as its own Safe transaction: owner 1 `approveHash`, owner 2 executes | receipt has `ExecutionSuccess`; `owner() == VinuSafe`; `pendingOwner() == 0` |
| 4a | anyone | Run the unpause-file validation script: an `eth_call` of `unpause()` from VinuSafe must succeed. This is only possible after step 3b | passes, or stop |
| 4b | VinuSafe | Execute `unpause()` from the unpause file, as a second, separate Safe transaction (no MultiSend batching) | receipt has `ExecutionSuccess`; `paused() == false` |
| 5 | agents | Source verification (#50) and registry entry (Lists#119) | as those tickets define |

BE#32 delivers both Safe transaction files and their validation scripts.
Each file is parameterised by the deployed address and gives `to`, the
calldata and the nonce rule. The rehearsal runs exactly this sequence, with
two Safe transactions, and BE#49 repeats it.

## 7. Privileged functions

| Contract | Function | Holder | Effect | Can it touch a launch's funds? |
|---|---|---|---|---|
| `LaunchFactory` | `transferOwnership(address)` | owner (VinuSafe) | sets `pendingOwner` | no |
| `LaunchFactory` | `acceptOwnership()` | `pendingOwner` | completes the transfer | no |
| `LaunchFactory` | `renounceOwnership()` | nobody (always reverts) | — | — |
| `LaunchFactory` | `pause()` / `unpause()` | owner | stops or allows **new** `createLaunch` only | no; commits, graduation, claims, refunds, fee collection and vesting all ignore the pause |
| `LaunchLpVault` | `register(tokenId, …)` | a `LaunchSale` the factory deployed, once per launch, during its `graduate()` | records and locks that launch's position (section 4.4) | no; it can only lock |
| `LaunchLpVault` | `setFeeRecipient(tokenId, addr)` | that position's current `feeRecipient`, while not released | redirects that position's fees | only that position's fees |
| `LaunchLpVault` | `release(tokenId)` | anyone, timed locks only, once, after `unlockTime` | sends the NFT to the fixed `lpBeneficiary` | after expiry, to the beneficiary only |
| `LaunchSale` | `uniswapV3SwapCallback(…)` | only the launch's pool, only while `graduating` is set | pays the pool's exact delta during reconciliation (sections 4.3, 5.5) | only the reconcile budget, to the pool |
| `LaunchVesting` | `start()` | only the launch's own `LaunchSale`, once, during `graduate()` | sets `startTime` (section 4.5) | no |

Permissionless functions that pay only fixed recipients (`collectFees`,
vesting `release`) and the buyer-facing calls (`commit`, `graduate`,
`claim`, `refund`) are listed in sections 4–5. None of them takes a
recipient argument. Nothing else is privileged. No role can change a launch's parameters, move
committed WVC, take launch tokens, move a Launch LP NFT before its unlock,
change vesting, or upgrade code.

**Powers the launchpad inherits.** These come from existing VinuSwap
contracts, so the launch pages must disclose them. All of these owners are
the Deployer EOA today, and VinuSafe after
[BE#20](https://github.com/VinuChain/VinuSwap-Backend/issues/20).

| Holder | Power over a launch pool | Effect |
|---|---|---|
| OverridableFeeManager owner | `setFeeManagerOverride(pool, …)` / `setDefaultFeeManager` | can only **lower** the swap fee (`actualFee <= fee`), down to zero LP fee revenue, or halt swaps with a reverting manager. It can't take LP funds ([OWNERSHIP.md](../OWNERSHIP.md)) |
| Controller owner | `setFeeProtocol(pool, …)` | takes 10–25% of the swap fees as protocol fee |
| Controller owner | `setDefaultTickSpacing(factory, 10000, 0)` or `setDefaultFeeManager(factory, 0)` | turns off `createStandardPool`, so a launch whose pool doesn't exist yet can't graduate. It then fails and refunds (section 5.2) |
| Controller owner | `transferFactoryOwnership` | detaches the factory. Same effect as above |

## 8. Launch-token page and swap policy

This section defines how a launch token becomes eligible for a token page,
and what VinuSwap-Frontend shows for it. **F-LOCKS'**
([#132](https://github.com/VinuChain/VinuSwap-Frontend/issues/132)) rules for
verified, unknown, blacklisted and nonexistent tokens outside the launchpad
**don't change**.

**Today** (VinuSwap-Frontend `main` at `c6ec884`),
`src/pages/tokens/[address].tsx:183–251`'s `getServerSideProps` does the
following:

- returns 404 for an invalid address;
- scans the whitelisted pools (`getPools(true, coins)`, line 202), and
  returns **503 `no-store`** if the scan fails;
- returns **404** if no whitelisted pool contains the token;
- otherwise serves the page with `public, s-maxage=60, stale-while-revalidate=300`
  (lines 243–246).

A launch token isn't in a whitelisted pool, so today it gets a 404.

**Eligibility.** A token is a launch token when `launchOf(token)` on **the
audited `LaunchFactory` address in `@vinu/registry`** (Lists#119) returns a
launch. The frontend reads it live over RPC, never from a token list or from
user input. A launch token is **eligible for a token page only once its
launch is `Graduated`**. It then gets the page, its pool comes from the
launch record (not the whitelist), and the launch status comes from
`LaunchSale` reads.

**Precedence.** Evaluated on every request, highest first. The first rule
that matches decides.

1. **Nonexistent**: not an address, or no code → 404 (F-LOCKS).
2. **Blacklisted**: in the registry blacklist → F-LOCKS' blacklisted
   behaviour, whether or not it's a launch token, with nothing
   launch-specific added.
3. **Not a launch token**: `launchOf(token)` returns no launch → F-LOCKS'
   verified, unknown and whitelisted rules, **unchanged**, with no launch
   section.
4. **Launch token, not graduated** (Created, Open, Ended or Failed) → no
   token page (404). This holds even if the registry lists the token as
   verified: graduation is the gate.
5. **Launch token, graduated, verified in the registry** → the F-LOCKS
   verified page, plus a "Launched on VinuSwap" section with the lock,
   vesting and sale rules.
6. **Launch token, graduated, unverified** → see the table below.

| Status (precedence rule) | HTTP | `robots` | Sitemap | Cache-Control | Page content | Swap selection (picker and import) |
|---|---|---|---|---|---|---|
| Launch, graduated, unverified (6) | 200 | `noindex` | excluded | today's token-page value | The symbol, labelled **"Unverified launch token"**, next to the address. The launch status. The Launch LP lock (below). Team vesting: amount, cliff, end and released so far. The sale rules: price, raised, oversubscription ratio, start and end. The pool link. Inherited powers (section 7). A **collision warning** if the symbol matches a verified registry symbol ("This is not the verified USDT"). JSON-LD and meta as on the verified page | Not in the default token list, and not found by name or symbol search. It appears in the picker only when the trader pastes its exact address (import-by-address), or when it arrives preselected through the token page's swap link. Either way, before the **first quote is requested**, the picker or ticket shows the launch status and a pre-buy warning (lock, vesting and sale rules, plus any collision warning). No quote is fetched until the trader acknowledges it. The acknowledgement is kept in `sessionStorage` under the key `launch-ack:207:<token address, lowercase>`, together with the lock state it was given for: `LOCKED`, `EXPIRED` (`now ≥ unlockTime` but not yet released) or `RELEASED`, plus `unlockTime`. Before every quote request, the state is derived again from the current time and the vault record. If it differs from the acknowledged state (for example, a timed lock has expired during the session), the warning is shown again and no quote is fetched until it's acknowledged again. `sessionStorage` lasts for the tab's page session: it survives reloads, and ends when the tab closes |
| Launch, not graduated (4) | 404 | — | excluded | today's 404 behaviour | none (the launch page `/launch/…` belongs to F-LAUNCH) | Never offered. Pasting its address shows "not tradeable yet" (or "launch failed" when Failed), and no quote |
| Launch, graduated, verified (5) | as F-LOCKS verified | as F-LOCKS | as F-LOCKS | as F-LOCKS | F-LOCKS verified page plus the launch section | Normal selection, as F-LOCKS verified |
| Blacklisted, launch or not (2) | as F-LOCKS blacklisted | `noindex` | excluded | as F-LOCKS | F-LOCKS blacklisted page only | F-LOCKS blacklisted behaviour |
| Not a launch token (3) | F-LOCKS, unchanged | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS, including today's import warning |

**Launch LP lock display.** Read `LaunchLpVault.recordOf(lpTokenIdOf(launch))`
first. It's a permanent record (section 4.4).

- **Not released, lock running:** the vault still holds the NFT, and it can't be burned
  while there. So read `NPM.positions(tokenId)`: liquidity, and
  `lockedUntil` as the 11th field. Show the amount and `unlockTime`, or
  "permanent". If this read fails, that's an RPC failure (503 below), never
  "no lock".
- **Expired, not released** (a timed lock with `now ≥ unlockTime`): show
  "Lock expired on `<unlockTime>`; anyone can now release the position to
  `<lpBeneficiary>`". Add a warning that the liquidity can be withdrawn
  once it's released.
- **Released:** don't read `positions()`. The beneficiary may have burned
  the NFT, and then it reverts `Invalid token ID`. Instead, show from the
  record: "`<liquidityAtLock>` liquidity was locked by the launchpad until
  `<unlockTime>`. The lock expired, and the position was released to
  `<lpBeneficiary>` on `<releasedAt>`". Add a warning that the launchpad no
  longer holds or locks this liquidity. Don't claim the position is
  unlocked now: its new holder may have locked it again.

**Failure is fail-closed.** If the `launchOf`, `LaunchSale`, vault or
(unreleased) `positions()` read fails,
the page returns **503 `no-store`**, the same as today's pool-scan failure.
It must not return a 404, which a crawler could cache, or a page without its
warning. A status change, such as verifying or blacklisting a token, takes
effect within the page's cache lifetime (`s-maxage=60`, stale for up to
300 s).

**Swap route.** The pre-buy warning reads live from the audited contracts,
not from the indexer. A token outside the launchpad keeps today's import
warning, unchanged.

## 9. Threat model

Assets:

- buyers' committed WVC;
- the Launch LP (and its fees);
- the team allocation;
- the token's market integrity;
- users' trust in what the token page and swap ticket show.

Actors:

- the creator;
- buyers;
- snipers and MEV bots;
- an attacker who creates pools early;
- the launchpad owner (VinuSafe);
- the owners of the Controller and fee managers (the Deployer EOA now,
  VinuSafe later);
- a scammer copying a real token.

| # | Threat | Mitigation | Test that proves it (BE#32 unless noted) |
|---|---|---|---|
| T1 | The creator withdraws the LP (rug pull) | The NFT sits in an ownerless vault, under an NPM-enforced `lock`: permanent by default, ≥ 365 days if timed | `decreaseLiquidity` reverts `Locked` up to `unlockTime`; there is no vault path to move the NFT early; a permanent lock has no `release` |
| T2 | The team dumps its allocation | `T` ≤ 20%; nothing before a cliff of ≥ 90 days; linear accrual over a total duration of ≥ 365 days, with the cliff shorter than the duration; no revoke and no owner (section 4.5) | `release()` reverts before `start()`; nothing releasable before the cliff; `vested(t)` matches section 4.5's formula at the cliff, the middle and the end; supply invariants hold |
| T3 | The token is minted, taxed, paused or blacklisted later | `LaunchToken` has no owner and no such code | the token's ABI has no privileged functions; transfers are exact |
| T4 | A sniper buys before others at a lower price | Fixed price, pro-rata fills | allocations are the same whatever the commit order |
| T5 | A pool is pre-created at a bad price, or with WVC-only liquidity | Reconciliation (section 5.5); the pool opens at ≥ `P` | fork tests: no pool, a pool below `P`, a pool above `P` with and without crossed liquidity, and the budget running out |
| T6 | A pool is pre-created with the wrong tick spacing or fee manager | Graduation reverts; refunds after the window | the owner creates such a pool, then graduation reverts, then refunds work |
| T7 | Standard pools are switched off, so graduation can't happen | Fail and refund after `endTime + 7 days` | defaults zeroed, then `Failed`, then `refund()` returns every commitment |
| T8 | The launchpad owner's key is compromised | The owner can only pause new launches and hand over ownership | every public function, called by the owner, can't move funds; the pause leaves existing launches working |
| T9 | Fee-manager or Controller owner abuse on a launch pool | Inherited trust, disclosed (section 7) and shown on the pool page (F-TRUST #129, F-LAUNCH) | F-LAUNCH shows these values |
| T10 | The vault's NFT is approved or `permit`ted away | The vault never approves anyone and has no ERC-1271 | `permit` for a vault-held NFT, with any signature, is rejected (it reverts: either inside the missing `isValidSignature` call or on `Unauthorized`) and `getApproved(tokenId)` stays zero; the vault has no approve path |
| T11 | Someone impersonates a verified token | ASCII-only names, an "unverified" label, `noindex`, no sitemap entry, the collision warning, and the pre-buy warning | F-LAUNCH SSR and selection tests (section 8) |
| T12 | Reentrancy through a token or a callback | Plain ERC-20, WVC only, `nonReentrant`, CEI, and a swap callback restricted to the pool and to graduation | a reentrancy attempt through the callback reverts |
| T13 | Donations or a forced balance skew the accounting | Internal accounting only | sending tokens or WVC to the sale doesn't change graduation or claims |
| T14 | Rounding drains or locks funds | Rounding favours the contract; dust ≤ 1 wei per buyer | fuzz test: Σ payouts ≤ Σ commits; every buyer can claim or refund |
| T15 | Graduation is griefed, or funds are stuck forever | Graduation is permissionless; the 7-day window, then `Failed` | no state lets funds stay unclaimable forever |
| T16 | The deploy or handover goes wrong (wrong Safe, an early launch) | Two-step ownership, deployed paused, preflight reads | fork rehearsal (BE#32), then BE#49's reads |
| T17 | The token page reads fail and the page shows no warning | Fail-closed 503 | F-LAUNCH SSR test with a failing RPC |
| T18 | A blacklisted launch token stays tradeable in the UI | Blacklist precedence (section 8) | F-LAUNCH test: a blacklisted launch token gets F-LOCKS' blacklisted output |
| T19 | The creator commits to their own sale to fake demand | Allowed: they pay the same price. The page shows raised, oversubscription and buyer count | — (residual, disclosed) |
| T20 | Validators manipulate timestamps | Every window is hours or days long, so a few seconds of drift doesn't matter | — |

## 10. Test obligations handed to LP-CONTRACT (#32)

`LP-CONTRACT` must have a test for every rule in sections 4–7 and every
threat T1–T16 above. At minimum:

- bounds: each inclusive bound in section 5.1 is accepted at its limit and
  rejected just beyond it. The price-ratio bound is strict: `H == S · 2^64`
  and `S == H · 2^64` are rejected, because equality makes one encoding
  reach `2^256`. The nearest valid integer values inside each limit are
  accepted;
- state machine: every call in every state;
- oversubscribed, exactly full, between the soft and hard caps, and below the
  soft cap;
- all of section 5.5's cases on a chain-207 fork (`anvil --fork-url
  https://rpc.vinuchain.org`), against the live Controller, factory and NPM;
- that `graduate()`, where pool creation happens, works against the live
  Controller's bytecode. That bytecode
  [doesn't match HEAD](../OWNERSHIP.md#source-vs-deployed-bytecode), so the
  fork graduation test is what proves `createStandardPool` behaves as
  section 3 says;
- both token orders (the launch token as `token0` and as `token1`), each
  with every case in section 5.5;
- the Launch LP's `lockedUntil`, read back through the 11-field `positions()`;
- the vault: no approve, no ERC-1271, fee collection, `setFeeRecipient`, and
  `release` only for a timed lock after it expires;
- vesting: the schedule at the cliff, at the middle and at the end;
- two-step ownership, the pause scope, and `renounceOwnership` reverting;
- the section 6 rehearsal, and the acceptance-file validation;
- invariants and fuzzing:
  - token conservation: `Σ tokens owed to buyers` + tokens in the Launch LP
    + tokens sold in reconciliation + `T` + tokens sent to the dead address
    + the remainder held by `LaunchSale` `== totalSupply`;
  - every buyer's owed tokens are covered: `Σ tokens ≤ sold`;
  - WVC solvency: `Σ refunds + Σ charged == Σ commits`, and what graduation
    pays out (LP quote + proceeds) is at most `R − n ≤ Σ charged`, so every
    buyer can always claim or refund, in every reachable state.

## 11. Decisions and why

| Decision | Alternatives considered | Why |
|---|---|---|
| A fixed-price sale with pro-rata overflow (CakePad-style) | A bonding curve (LaunchLab); a continuous clearing auction (Uniswap CCA) | A fixed price makes being first worthless, which is the core of anti-sniper. A bonding curve rewards the first buyer by design. CCA discovers the price but needs much more contract logic, and it is built around Uniswap v4 pool seeding, which a v3 fork doesn't have. A fixed price is the smallest audit surface that meets the goal. Price discovery happens in the pool after graduation |
| Buyers hold claims, not tokens, until graduation | Transferable tokens during the sale | It makes pre-graduation trading and launch-token LP impossible, and limits section 5.5's pool attack to one-sided WVC liquidity, without any trading code in the token |
| Locked LP in an ownerless vault, permanent by default | The creator holds a time-locked NFT | A creator-held NFT can be withdrawn the moment its lock expires. The vault keeps fee income (like Raydium's "Burn & Earn") without custody |
| WVC only, fee 1%, full range | Any quote token, any fee, a concentrated range | Avoids token-specific risks (fee-on-transfer and the like). 10000/200 is enabled live, and the widest usable range (±887200) is out of range only at extreme prices |
| No protocol launch fee in v1 | A capped fee set by the owner | Fewer privileged functions. The plan adds charges only where a design names one |
| No per-wallet caps or allowlists | Caps per address | Caps are trivially bypassed with more addresses, and pro-rata already makes the fills fair |
| No off-chain metadata URI | A logo and description from IPFS | It avoids hosting phishing links and images under VinuSwap's name. F-LAUNCH shows only on-chain facts |
| `LaunchFactory` owned by VinuSafe, two-step, deployed paused | Single-step, or the owner set in the constructor | A wrong address can't lose ownership, and the deployer key never runs a live launchpad |

## 12. Hand-offs

- **LP-CONTRACT (#32)**: implement sections 4–7 exactly, with the tests in
  section 10, the deploy script, and the section 6 rehearsal and acceptance
  file.
- **Audit (#33, #48)**: the threat model in section 9 is the audit's scope
  statement.
- **Deploy (#49)**: section 6, steps 0–4.
- **Registry (Lists#119)**: list the `LaunchFactory` and `LaunchLpVault`
  addresses. The frontend's eligibility reads use only the registry's
  address.
- **F-LAUNCH (VinuSwap-Frontend#147)**: section 8's table, and section 7's
  disclosed powers on the launch pages.

## 13. Sources and evidence

All web sources were read on 2026-12-24. The PR body records the exact
quotes behind each comparison cell in section 2, and the check that each
quote appears on its page.

- **[R] Raydium LaunchLab** (docs.raydium.io):
  [overview](https://docs.raydium.io/products/launchlab/overview),
  [bonding-curve](https://docs.raydium.io/products/launchlab/bonding-curve),
  [curve-rules](https://docs.raydium.io/products/launchlab/curve-rules),
  [vesting](https://docs.raydium.io/products/launchlab/vesting),
  [global-config](https://docs.raydium.io/products/launchlab/global-config),
  [fee-comparison](https://docs.raydium.io/reference/fee-comparison),
  [creating a LaunchLab token](https://docs.raydium.io/user-flows/creating-a-launchlab-token),
  [admin and multisig](https://docs.raydium.io/security/admin-and-multisig),
  [program addresses](https://docs.raydium.io/reference/program-addresses).
  - LaunchLab supports constant-product, linear and fixed-price curves, but
    only constant-product configs exist today.
  - The LP split (90% burned, 10% locked) is Raydium's own platform
    config. Third-party platforms configure their own.
- **[C] PancakeSwap CAKE.PAD** (docs.pancake.xyz; docs.pancakeswap.finance
  redirects there): [earn/cakepad](https://docs.pancake.xyz/earn/cakepad),
  [guide](https://docs.pancake.xyz/earn/cakepad/cakepad-guide),
  [user FAQ](https://docs.pancake.xyz/earn/cakepad/faq-users),
  [partner FAQ](https://docs.pancake.xyz/earn/cakepad/faq-partners),
  [example event](https://blog.pancake.xyz/articles/cakepad-leverup).
  - "Fixed price per event" comes only from the example event, not the
    general docs.
- **[U] Uniswap CCA and Liquidity Launcher**:
  - [Uniswap/continuous-clearing-auction](https://github.com/Uniswap/continuous-clearing-auction)
    at `ce78b4d` (`README.md`, `docs/TechnicalDocumentation.md`);
  - [Uniswap/liquidity-launcher](https://github.com/Uniswap/liquidity-launcher)
    at `bf2481b` (`docs/TechnicalReference.md`);
  - [CCA blog post](https://blog.uniswap.org/continuous-clearing-auctions);
  - [developer docs](https://developers.uniswap.org/contracts/liquidity-launchpad/CCA).
  - Whether the LP is locked depends on the strategy and the recipient. The
    default `positionRecipient` can withdraw at once.
- **VinuSwap, read live:** the read-only `eth_call` script and its output
  (block 15,716,285) are in the PR, and section 3 lists every value. Source
  lines are cited at this repo's `main` (`11931b8`), and the frontend at
  VinuSwap-Frontend `main` (`c6ec884`).
- **Not confirmed in a primary source.** No design decision depends on
  these:
  - Raydium's on-chain `GlobalConfig` values (the docs give 24 SOL in one
    place and 30 SOL in another);
  - whether Raydium has an anti-sniper feature (none documented);
  - who seeds CAKE.PAD's post-sale liquidity, and whether it's locked.
