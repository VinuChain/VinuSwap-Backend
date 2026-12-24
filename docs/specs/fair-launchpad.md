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
**"Locked LP, anti-sniper"** ("Better than LaunchLab"). Sources and quotes for
every claim below are in [section 13](#13-sources-and-evidence).

| | Raydium LaunchLab [R] | PancakeSwap CAKE.PAD [C] | Uniswap CCA + Liquidity Launcher [U] | **VinuSwap fair launchpad (this spec)** |
|---|---|---|---|---|
| Who can launch | anyone, or third-party platforms with their own fees | curated: projects pass Pancake's due diligence | anyone (permissionless) | anyone, while the factory is unpaused |
| Sale mechanism | constant-product bonding curve; buyers can buy **and sell** on it | one fixed price per event; overflow (pro-rata) commitments, no individual cap | continuous clearing auction: bids spread over blocks, one clearing price per block | **fixed price, overflow pro-rata**, no individual cap (section 5.2) |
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
| `LaunchToken` | one per launch, deployed by the factory | none | — |
| `LaunchLpVault` | one, deployed by the factory's constructor | none | every Launch LP NFT |
| `LaunchVesting` | one per launch that has a team allocation | none | the team allocation |

`LP-CONTRACT` may merge `LaunchSale` into the factory, as per-launch
storage, or deploy it as a clone. It may not add an owner or an admin role
to any contract other than `LaunchFactory`, and may not add a privileged
function beyond those in section 7.

### 4.1 `LaunchToken`

- OpenZeppelin `ERC20` (3.4, the repo's version), 18 decimals. Its whole
  fixed supply is minted once, in the constructor, to the launch's
  `LaunchSale`.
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
  bound in section 5.1, deploys the `LaunchToken` (minting its supply to the
  new `LaunchSale`), the `LaunchSale` and, when the team allocation is
  non-zero, the `LaunchVesting`. Then it records the launch and emits
  `LaunchCreated(launchId, token, sale, creator, params)`.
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
sends it directly don't change any outcome. Every state-changing function is
`nonReentrant` and follows checks-effects-interactions. Payouts are pull-based
and paid in WVC (the contract never sends native VC), so there are no
unbounded loops.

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
- For each registered `tokenId` it stores the launch, `feeRecipient` and
  `unlockTime` (`type(uint256).max` means permanent).
- `register` calls `NPM.lock(tokenId, unlockTime, deadline)` as the NFT's
  owner, so the lock is enforced by NPM itself, not only by the vault's
  code.
- `collectFees(tokenId)` is permissionless. It calls `NPM.collect` with the
  maximum amounts and sends them straight to `feeRecipient`.
- `setFeeRecipient(tokenId, newRecipient)` can only be called by the current
  `feeRecipient`, and the new value must be non-zero.
- `release(tokenId)` works only for a timed lock, only when
  `block.timestamp >= unlockTime`, and sends the NFT to the launch's
  `lpBeneficiary`. A permanent lock has no release path.
- It never calls `approve` or `setApprovalForAll`, never implements ERC-1271
  `isValidSignature`, and has no other function that moves an NFT.

### 4.5 `LaunchVesting`

- The beneficiary and schedule are immutable. There's no revoke and no owner.
- Vesting starts at the graduation timestamp. Nothing is releasable before
  `start + cliff`. After that, the vested amount grows linearly until
  `start + duration`. `release()` is permissionless and pays the
  beneficiary.
- If the launch fails, nothing reaches the vesting contract (section 5.2).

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
| `teamBeneficiary`, `cliff`, `vestingDuration` | vesting | when `T > 0`: beneficiary non-zero, `cliff` ≥ 90 days, `vestingDuration` ≥ 365 days and ≤ 4 years, `cliff ≤ vestingDuration` |
| `startTime`, `endTime` | commit window | `startTime` ≥ creation + 1 hour and ≤ creation + 30 days; `endTime − startTime` from 1 to 14 days |
| `lpLock` | `PERMANENT` (default) or `TIMED(lockDuration)` | timed: `lockDuration` ≥ 365 days |
| `lpBeneficiary` | receives a timed Launch LP NFT on release | non-zero when timed |
| `feeRecipient` | receives the Launch LP's trading fees | non-zero |
| `proceedsRecipient` | receives the raise not paired into the LP | non-zero |

Fixed in v1: the quote token is **WVC**, the pool fee is **10,000 (1%)**,
the Launch LP is **full range**, and the graduation window is **7 days**
after `endTime`.

A full-range position is `[−887200, 887200]`: the tick limits rounded to
tick spacing 200. Using one full-range position, like Raydium and Uniswap v2,
means the liquidity never goes out of range.

The derived `teamTokens` keeps the books exact. If the sale fills, the Launch
LP pairs `S·lpQuoteBps/10⁴` tokens with `H·lpQuoteBps/10⁴` WVC at exactly
`P`. Creation also rejects any parameter set whose starting `sqrtPriceX96`
for `P` lies outside `[MIN_SQRT_RATIO, MAX_SQRT_RATIO)`.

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
3. **Mint.** Approve NPM for exactly the amounts needed, then
   `mint(token, WVC, 10000, −887200, 887200, …, recipient = LaunchLpVault)`.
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
6. **Vesting.** Transfer `T` to `LaunchVesting`, with start = now.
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
equal `P` before minting:

- **Pool price < `P`.** Swap WVC for the launch token, with
  `sqrtPriceLimitX96 = sqrtPriceX96(P)` and a 1-wei exact input. Above the
  current price there's no launch-token liquidity, so the price moves to `P`
  for zero or dust cost. If any launch token comes out, the invariant was
  broken: revert.
- **Pool price > `P`.** Swap the launch token for WVC, with the limit at
  `P`, spending at most **10% of `L`** (the reconcile budget). Across empty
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

The swap callback (`uniswapV3SwapCallback`) must check
`msg.sender == pool` and pay only during graduation.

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
| 3 | VinuSafe | `acceptOwnership()` from the acceptance file: owner 1 `approveHash`, owner 2 executes | receipt has `ExecutionSuccess`; `owner() == VinuSafe`; `pendingOwner() == 0` |
| 4 | VinuSafe | `unpause()` (a separate Safe transaction, or batched with step 3 through MultiSend) | `paused() == false` |
| 5 | agents | Source verification (#50) and registry entry (Lists#119) | as those tickets define |

The acceptance file and its validation script (an `eth_call` from the Safe
against the deployed address) are BE#32's deliverables.

## 7. Privileged functions

| Contract | Function | Holder | Effect | Can it touch a launch's funds? |
|---|---|---|---|---|
| `LaunchFactory` | `transferOwnership(address)` | owner (VinuSafe) | sets `pendingOwner` | no |
| `LaunchFactory` | `acceptOwnership()` | `pendingOwner` | completes the transfer | no |
| `LaunchFactory` | `renounceOwnership()` | nobody (always reverts) | — | — |
| `LaunchFactory` | `pause()` / `unpause()` | owner | stops or allows **new** `createLaunch` only | no; commits, graduation, claims, refunds, fee collection and vesting all ignore the pause |
| `LaunchLpVault` | `setFeeRecipient(tokenId, addr)` | that position's current `feeRecipient` | redirects that position's fees | only that position's fees |
| `LaunchLpVault` | `release(tokenId)` | anyone, timed locks only, after `unlockTime` | sends the NFT to the fixed `lpBeneficiary` | after expiry, to the beneficiary only |

Nothing else is privileged. No role can change a launch's parameters, move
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

**Precedence**, highest first, evaluated on every request:

1. **Nonexistent**: not an address, or no code → 404 (F-LOCKS).
2. **Blacklisted**: in the registry blacklist. F-LOCKS' blacklisted
   behaviour wins over every launch status, with nothing launch-specific
   added.
3. **Verified**: listed in the registry as verified. The F-LOCKS verified
   page, with a "Launched on VinuSwap" section that shows the lock, vesting
   and sale rules.
4. **Launch: graduated, unverified**: see the table below.
5. **Launch: not graduated** (Created, Open, Ended, Failed): no token page.
6. **Otherwise**: F-LOCKS' unknown or whitelisted rules, unchanged.

| Status | HTTP | `robots` | Sitemap | Cache-Control | Page content | Swap selection |
|---|---|---|---|---|---|---|
| Launch, graduated, unverified | 200 | `noindex` | excluded | today's token-page value | The symbol, labelled **"Unverified launch token"** next to the address. The launch status. The Launch LP lock: amount, and `unlockTime` or "permanent", read from `positions(tokenId)` (11th field) and the vault. Team vesting: amount, cliff, end and released so far. The sale rules: price, raised, oversubscription ratio, start and end. The pool link. Inherited powers (section 7). A **collision warning** if the symbol matches a verified registry symbol ("This is not the verified USDT"). JSON-LD and meta as on the verified page | Not in the default list. Reachable by the page's swap link or by import-by-address. Before the **first quote**, the launch status and a pre-buy warning (lock, vesting and sale rules), which the trader acknowledges as with today's import warning |
| Launch, not graduated | 404 | — | excluded | today's 404 behaviour | none (the launch page `/launch/…` belongs to F-LAUNCH) | Never offered, and import-by-address shows "not tradeable yet" |
| Launch, failed | 404 | — | excluded | today's 404 behaviour | none | Never offered, and import-by-address shows "launch failed" |
| Launch, verified | as F-LOCKS verified | as F-LOCKS | as F-LOCKS | as F-LOCKS | F-LOCKS verified page plus the launch section | Normal selection |
| Launch, blacklisted | as F-LOCKS blacklisted | `noindex` | excluded | as F-LOCKS | F-LOCKS blacklisted page only | F-LOCKS blacklisted behaviour |

**Failure is fail-closed.** If the `launchOf` or `LaunchSale` read fails,
the page returns **503 `no-store`**, the same as today's pool-scan failure.
It must not return a 404, which a crawler could cache, or a page without its
warning. A status change, such as verifying or blacklisting a token, takes
effect within the page's cache lifetime (`s-maxage=60`, stale for up to
300 s).

**Swap route.** The pre-buy warning reads live from the audited contracts,
not from the indexer. It blocks the quote until the trader acknowledges it,
and it is shown again for each new token (as today's import warning). A
token outside the launchpad keeps today's import warning, unchanged.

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
| T2 | The team dumps its allocation | `T` ≤ 20%, a cliff ≥ 90 days, linear vesting ≥ 365 days, no revoke and no owner | nothing releasable before the cliff; linear schedule after it; supply invariants hold |
| T3 | The token is minted, taxed, paused or blacklisted later | `LaunchToken` has no owner and no such code | the token's ABI has no privileged functions; transfers are exact |
| T4 | A sniper buys before others at a lower price | Fixed price, pro-rata fills | allocations are the same whatever the commit order |
| T5 | A pool is pre-created at a bad price, or with WVC-only liquidity | Reconciliation (section 5.5); the pool opens at ≥ `P` | fork tests: no pool, a pool below `P`, a pool above `P` with and without crossed liquidity, and the budget running out |
| T6 | A pool is pre-created with the wrong tick spacing or fee manager | Graduation reverts; refunds after the window | the owner creates such a pool, then graduation reverts, then refunds work |
| T7 | Standard pools are switched off, so graduation can't happen | Fail and refund after `endTime + 7 days` | defaults zeroed, then `Failed`, then `refund()` returns every commitment |
| T8 | The launchpad owner's key is compromised | The owner can only pause new launches and hand over ownership | every public function, called by the owner, can't move funds; the pause leaves existing launches working |
| T9 | Fee-manager or Controller owner abuse on a launch pool | Inherited trust, disclosed (section 7) and shown on the pool page (F-TRUST #129, F-LAUNCH) | F-LAUNCH shows these values |
| T10 | The vault's NFT is approved or `permit`ted away | The vault never approves anyone and has no ERC-1271 | `permit` with any signature reverts `Unauthorized`; the vault has no approve path |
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

- bounds: each bound in section 5.1, rejected at and beyond its limit;
- state machine: every call in every state;
- oversubscribed, exactly full, between the soft and hard caps, and below the
  soft cap;
- all of section 5.5's cases on a chain-207 fork (`anvil --fork-url
  https://rpc.vinuchain.org`), against the live Controller, factory and NPM;
- that `createLaunch` works against the live Controller's bytecode. It
  [doesn't match HEAD](../OWNERSHIP.md#source-vs-deployed-bytecode), so the
  fork test is what proves `createStandardPool` behaves as section 3 says;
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
| Buyers hold claims, not tokens, until graduation | Transferable tokens during the sale | It's what makes pre-graduation sniping, early LP and the pool attack in section 5.5 impossible, without any trading code in the token |
| Locked LP in an ownerless vault, permanent by default | The creator holds a time-locked NFT | A creator-held NFT can be withdrawn the moment its lock expires. The vault keeps fee income (like Raydium's "Burn & Earn") without custody |
| WVC only, fee 1%, full range | Any quote token, any fee, a concentrated range | Avoids token-specific risks (fee-on-transfer and the like). 10000/200 is enabled live, and full range can't go out of range |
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

All web sources were read on 2026-12-24. Every quote below was checked
against the fetched page or file.

**[R] Raydium LaunchLab** (docs.raydium.io):

- [products/launchlab/overview](https://docs.raydium.io/products/launchlab/overview):
  - "On this curve, buys raise the price and sells lower it."
  - "A launch graduates when `quote_vault.balance ≥ graduation_threshold`."
  - "All new launches are CPMM-only."
  - "the migration wallet stored on `GlobalConfig` signs `MigrateToCpswap`"
  - "`burn_scale` is burned permanently and has no Fee Key."
- [reference/fee-comparison](https://docs.raydium.io/reference/fee-comparison):
  "10% of initial LP tokens are locked for the platform Fee Key, 90% are
  burned".
- [products/launchlab/vesting](https://docs.raydium.io/products/launchlab/vesting):
  - "Vesting is **optional** on a LaunchLab launch."
  - "an aborted launch … leaves locked tokens unreachable in the vault"
- [products/launchlab/global-config](https://docs.raydium.io/products/launchlab/global-config):
  "`max_lock_rate` — … default `300_000` (30%)".
- [user-flows/creating-a-launchlab-token](https://docs.raydium.io/user-flows/creating-a-launchlab-token):
  "LaunchLab does not create a CPMM pool for the token" (target missed).
- [security/admin-and-multisig](https://docs.raydium.io/security/admin-and-multisig):
  - "Squads multisig (3/4)"
  - "**24-hour timelock** on any transaction"
  - "Raydium has not set any program's upgrade authority to null."
- [reference/program-addresses](https://docs.raydium.io/reference/program-addresses):
  "source not publicly available".

**[C] PancakeSwap CAKE.PAD** (docs.pancake.xyz; docs.pancakeswap.finance
redirects there):

- [earn/cakepad](https://docs.pancake.xyz/earn/cakepad):
  - "No individual cap — users can commit any amount of $CAKE"
  - "No staking, no lock-ups. Just commit CAKE"
  - "Each **CAKE.PAD event** has its **own smart contract**"
  - "Tax is only deducted from participants' excess committed funds"
- [earn/cakepad/cakepad-guide](https://docs.pancake.xyz/earn/cakepad/cakepad-guide):
  - "Allocation each user gets is proportional to their committed CAKE"
  - "Small commits may get 0"
  - "All unused $CAKE will be refunded to participants"
- [earn/cakepad/faq-users](https://docs.pancake.xyz/earn/cakepad/faq-users):
  - "The sale proceeds normally" (undersubscribed)
  - "Current CAKE.PAD event launches are conducted **without any lockup**"
  - "seeded and listed on Pancake as soon as the CAKE.PAD event ends"
- [faq-partners](https://docs.pancake.xyz/earn/cakepad/faq-partners):
  projects must "Pass Pancake's due diligence review".
- [blog: cakepad-leverup](https://blog.pancake.xyz/articles/cakepad-leverup):
  "Token Price: $0.01 USD (equivalent in CAKE)". This is the only source
  for one fixed price per event.

**[U] Uniswap CCA and Liquidity Launcher:**

- Repos read:
  [Uniswap/continuous-clearing-auction](https://github.com/Uniswap/continuous-clearing-auction)
  at `ce78b4d`, and
  [Uniswap/liquidity-launcher](https://github.com/Uniswap/liquidity-launcher)
  at `bf2481b`.
- CCA `README.md`:
  - "generalizes the uniform-price auction into continuous time"
  - "v2.1.0 is the latest version of CCA and is the recommended version for
    production use"
  - "audited by Spearbit, OpenZeppelin, and ABDK Consulting"
- CCA `docs/TechnicalDocumentation.md`:
  - "If the auction never graduates, bidders can refund their full bid amount
    via `exitBid`"
  - "A `positionRecipient` who will withdraw the liquidity position
    immediately after the pool is created" (listed as a bidder risk)
- Liquidity Launcher `docs/TechnicalReference.md`:
  - "later migrates the raised funds plus reserved tokens into a v4 pool at
    the auction's clearing price"
  - "From `migrationBlock` onward, anyone can call `migrate(initializer)`"
  - FeeSplitter "locks it permanently" (InstantLaunchStrategy)
- [blog.uniswap.org/continuous-clearing-auctions](https://blog.uniswap.org/continuous-clearing-auctions):
  - "Each bid is automatically spread across the remaining blocks of the
    auction"
  - "Everyone who fills in that block pays the same price."
- [developers.uniswap.org/contracts/liquidity-launchpad/CCA](https://developers.uniswap.org/contracts/liquidity-launchpad/CCA):
  - "One-shot auctions enable demand reduction and last-minute sniping"
  - "Sniping and last-minute gaming become ineffective"

**VinuSwap, read live:**

- The read-only `eth_call` script and its output (block 15,716,285) are in
  the PR. Section 3 lists every value.
- Source lines are cited at this repo's `main` (`11931b8`), and the frontend
  at VinuSwap-Frontend `main` (`c6ec884`).

**Not confirmed in a primary source.** These are recorded as such, and no
design decision depends on them:

- Raydium's on-chain `GlobalConfig` values. The docs say 24 SOL in one
  place and 30 SOL in another.
- Whether Raydium has an anti-sniper feature (none documented).
- Who seeds CAKE.PAD's post-sale liquidity, and whether it's locked.
