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
- **Launch token**: an ERC-20 that the launchpad's `LaunchFactory` deployed
  during a launch's graduation. No other token is a launch token, whatever
  its name. A launch that hasn't graduated has no token yet.
- **Sale price** (`P`): the fixed price, in WVC per launch token, that every
  buyer in a launch pays.
- **Graduation**: the single transaction that ends a successful launch. It
  deploys the launch token, creates its VinuSwap pool at the sale price, adds
  the launch's liquidity and locks it.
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
   gives no advantage. The launch token doesn't exist until graduation, so
   nobody can trade it, add it to a pool or create its pool early. The pool
   opens at exactly the sale price, with the locked liquidity already in it.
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
| Does being first help? | yes: the curve price rises with each buy | no: pro-rata at one price | somewhat: one clearing price per block, but "early bidders tend to get a better average price" | **no**: one price, pro-rata |
| Below target | stays on the curve with no pool, and no refund | the sale still proceeds | `exitBid` refunds everything | **refund all** below `softCap`, or if not graduated within 7 days |
| Pool after the sale | migration to CPMM, signed by a permissioned migration wallet | "seeded and listed on Pancake as soon as the event ends" (who seeds it and whether it's locked: not documented) | anyone can `migrate` into a v4 pool at the clearing price | **permissionless atomic graduation**: deploys the token and creates its VinuSwap v3 pool at exactly `P` (sections 5.3, 5.5) |
| LP lock | 90% of LP burned, 10% locked under a platform Fee Key (Raydium config); fees through Burn & Earn | not documented | not enforced by default: "a `positionRecipient` who will withdraw the liquidity position immediately" is a listed risk; an optional timelocked recipient exists | **always locked** in an ownerless vault: permanent by default, ≥ 365 days if timed; fees go to the creator |
| Team vesting | optional: cliff plus linear unlock; locked share capped at 30% by default | supported, but "current … launches are conducted without any lockups" | not part of the auction | **capped at 20%**; cliff ≥ 90 days; ≥ 365 days in total; no revoke |
| Anti-sniper claim | no dedicated feature documented | no anti-bot rule documented | the stated design goal: "Sniping and last-minute gaming become ineffective" | same price for all; the token doesn't exist before graduation; the pool opens at `P` with locked LP (section 5.4) |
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
- buyers can't sell before graduation, and nobody can create or seed the
  pool before it;
- the sale has no privileged migration signer;
- the owner has no power over funds.

## 3. What VinuSwap already provides (read live)

All values were read with read-only `eth_call` on VinuChain (chain ID 207),
at block **15,716,285** (2026-12-24 03:26:20 UTC) unless a row says
otherwise, against the contracts in
[`docs/deployments/vinuchain-207.json`](../deployments/vinuchain-207.json).
The script and its output are in
[`fair-launchpad-evidence.md`](fair-launchpad-evidence.md).
`rpc.vinuchain.org` isn't an archive node: replaying a call at block
15,716,285 now returns `missing trie node`. Every value here is
configuration that only an owner transaction can change, so re-run the
script at `latest`. The evidence file records a re-run.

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
| `VinuSwapFactory.owner()` at block 15,716,759 | the Controller, as above | `createStandardPool` works only while this holds |
| **VinuSafe** `0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a` | `VERSION()` = `1.4.1`, `getThreshold()` = 2, `getOwners()` = 3 owners, `nonce()` = 22 | Safe proxy |
| VinuSafe internals at block 15,716,759 | singleton (storage slot 0) `0x4C8E030234284C3A857cFA413b0D793aB8844429`; `getModulesPaginated(0x1, 10)` = no modules; guard slot = 0; fallback handler `0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850` | a module or guard would bypass or change the 2-of-3 rule |
| `vc_getRules` at block 15,716,759 | `Blocks.MaxBlockGas` = **20,500,000**; `Economy.Gas.MaxEventGas` = **10,028,000** | the node enforces `MaxBlockGas` per block: it drops events past the limit (`gossip/c_block_callbacks.go`, `spillBlockEvents`, [VinuChain/VinuChain](https://github.com/VinuChain/VinuChain) at `183d158`). A transaction must fit in one event, so it can't use more than `MaxEventGas` |
| `eth_estimateGas` of `createStandardPool(factory, A, B, 10000, 2^96)` from a random address, three fresh pairs, at block 15,716,759 | **4,681,924 – 4,681,936** gas | deploying a pool's bytecode dominates the cost, so it can't be made cheaper |

What this means for the launchpad:

- **Pool creation and initialisation happen together.** A pool's
  `initialize` is `onlyFactoryOwner` (`VinuSwapPool.sol:116–118, 275–276`),
  so only the Controller can call it. Both `createPool` and
  `createStandardPool` call it in the same transaction as the create
  (`Controller.sol:126–140`, `initialize` at line 137). So no pool ever sits uninitialised, but
  **whoever creates a pair's pool first sets its starting price**, and can
  add liquidity to it before anyone else. The factory doesn't check that a
  token has code. So anyone who knows a token's address can create its pool
  early. The launchpad therefore makes sure nobody can know the launch
  token's address before graduation (section 5.5).
- **One block holds at most four new pools.** A pool costs about 4.68M gas,
  and a block holds at most 20,500,000 gas. Five pools would need about
  23.4M.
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
| `LaunchSale` | one per launch, deployed by the factory | none | the WVC buyers commit; after graduation, the launch tokens owed to buyers |
| `LaunchToken` | one per graduated launch, deployed by the factory inside `graduate()` | none | — (its whole supply is minted to the launch's `LaunchSale`) |
| `LaunchLpVault` | one, deployed by the factory's constructor | none | every Launch LP NFT |
| `LaunchVesting` | one per launch that has a team allocation | none | the team allocation |

There is one architecture. At `createLaunch`, the factory deploys the
launch's `LaunchSale` and (when `T > 0`) `LaunchVesting` with plain `new`
(CREATE). During graduation it deploys the `LaunchToken` with CREATE2
(section 5.5). There are no clones and no proxies. The factory's only
per-launch storage is the registry: `launchId → (sale, vesting, token)` and
`token → launchId`. Each launch's state lives in its `LaunchSale`.
`LP-CONTRACT` may not:

- add an owner or an admin role to any contract other than `LaunchFactory`;
- add a privileged function beyond those in section 7.

Every runtime must fit EIP-170 (24,576 bytes). The enforcing CI check is
`test/vinuswap-deltas.spec.ts:310–323` ("every deployable non-test artifact
fits EIP-170"). `hardhat size-contracts` only reports sizes. If one doesn't fit, `LP-CONTRACT` stops and
amends this spec in a reviewed change before splitting anything.

Every transaction must also fit VinuChain's gas rules (section 3): a
transaction can't use more than `MaxEventGas` (10,028,000). `createLaunch`,
`graduate()` and the factory's deployment must each use at most
**9,000,000** gas, measured in the fork tests at the parameter corners that
cost the most.

### 4.1 `LaunchToken`

- OpenZeppelin `ERC20` (3.4, the repo's version), 18 decimals. Its whole
  fixed supply is minted once, in the constructor, to the launch's
  `LaunchSale`. The factory deploys it inside `graduate()` (section 5.3),
  never earlier, so a launch that fails never has a token.
- No owner, no `mint`, no pause, no blacklist, no transfer fee or tax, and no
  transfer hooks. Trading limits and taxes in a token are themselves rug
  vectors, so v1's anti-sniper rules live in the sale (section 5), not in the
  token.
- `name`: 1–32 bytes. `symbol`: 1–11 bytes. Both are printable ASCII only
  (`0x20`–`0x7E`), with no leading or trailing space. The factory checks this
  at `createLaunch` and stores both until graduation. This blocks Unicode homoglyph look-alikes, such as a USDT
  spelled with a Cyrillic letter. It can't stop an ASCII copy of a real
  symbol. Section 9 covers that.

### 4.2 `LaunchFactory`

- `createLaunch(params)`: permissionless while not paused. It checks every
  bound in section 5.1 before deploying anything. None of them depends on
  the token's address, which doesn't exist yet. Then, in this order, all in
  one transaction:
  1. assigns the next `launchId`;
  2. requires `VinuSwapFactory.owner() == controller` and
     `Controller.defaultTickSpacing(factory, 10000) == 200`, and records
     `feeManager = Controller.defaultFeeManager(factory)`, which must be
     non-zero. This snapshot is what buyers see, and graduation requires it
     unchanged (section 5.3);
  3. deploys the `LaunchVesting` if `T > 0`;
  4. deploys the `LaunchSale`, passing it the parameters, the vesting
     address and the fee-manager snapshot;
  5. records `launchId → (sale, vesting)`;
  6. emits `LaunchCreated(launchId, sale, vesting, creator, feeManager, params)`.

  No token exists after this call.
- `deployToken(launchId) → token`: callable only by that launch's
  `LaunchSale`, once, during its `graduate()`. It picks the token's address
  as section 5.5 says, deploys the `LaunchToken` there with CREATE2 (whole
  supply minted to the sale), records `token → launchId`, and emits
  `LaunchTokenDeployed(launchId, token, candidate)`.
- `launchOf(token) → (launchId, sale)` is non-zero only for tokens this
  factory deployed, which means only for graduated launches.
  `isLaunchToken(token)` is the same check as a bool. Both are the on-chain
  source of truth for "is this a launch token" (section 8). `saleOf(launchId)`
  returns the sale.
- Constructor arguments, all immutable except the owner: `controller`,
  `factory` (the VinuSwapFactory), `positionManager`, `wvc`, and
  `pendingOwner_` (VinuSafe, per section 6). The constructor sets
  `owner() = 0` and `pendingOwner() = pendingOwner_`, deploys
  `LaunchLpVault`, starts **paused**, and checks that
  `positionManager.factory() == factory`, `positionManager.WETH9() == wvc`
  and `VinuSwapFactory.owner() == controller`.

### 4.3 `LaunchSale`

This contract runs the state machine in section 5.2, holds the commitments,
and does graduation, claims and refunds. It keeps its own internal
accounting and never reads its own `balanceOf`, so tokens or WVC that someone
sends it directly don't change any outcome.

Every external state-changing entry point (`commit`, `graduate`, `claim`,
`refund`) is `nonReentrant` and follows checks-effects-interactions.
Graduation never swaps: it creates a new pool and mints into it through NPM,
which pulls the tokens with `transferFrom` against an exact approval. So
`LaunchSale` implements no pool callback (`uniswapV3SwapCallback`,
`uniswapV3MintCallback`) at all.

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
  3. sends the NFT to the launch's `lpBeneficiary` with `transferFrom`, not
     `safeTransferFrom`, so a contract beneficiary without
     `onERC721Received` can't make release revert forever. After release the beneficiary may withdraw and burn the
  position, after which NPM's `positions(tokenId)` reverts
  `Invalid token ID`. That is why the vault's record is the history. A
  permanent lock has no release path.
- It never calls `approve` or `setApprovalForAll`, never implements ERC-1271
  `isValidSignature`, and has no other function that moves an NFT.

### 4.5 `LaunchVesting`

- `createLaunch` deploys it before the sale and the token exist. Its
  immutables are `factory`, `launchId`, `beneficiary`, `cliff`, `duration`
  and `amount` (`= T`). It has no revoke and no owner.
- **Start.** `start(token)` can only be called by the launch's own sale
  (`msg.sender == factory.saleOf(launchId)`), only once, and only during
  `graduate()`, after `LaunchSale` has transferred exactly `amount` of
  `token` to it. It requires `token.balanceOf(this) >= amount`, stores
  `token`, and sets `startTime = block.timestamp`. Before `start()`,
  `release()` reverts. If the launch fails, `start()` is never called, and
  no token ever exists.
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
| `saleTokens` (`S`) | tokens sold in the sale | > 0; no separate floor, because the `T` bound below confines it (see the note after this table) |
| `hardCap` (`H`) | WVC raised if fully subscribed | 1 WVC to 10^9 WVC; sets the sale price `P = H / S` |
| `softCap` | minimum raise for success | 20%–100% of `H` |
| `lpQuoteBps` | share of the raise paired into the Launch LP | 5,000–10,000 (50–100%) |
| `teamTokens` (`T`) | vested team allocation | derived: `T = totalSupply − S − S·lpQuoteBps/10⁴`; must be 0–20% of `totalSupply` |
| `teamBeneficiary`, `cliff`, `vestingDuration` | vesting | when `T > 0`: beneficiary non-zero, `cliff` ≥ 90 days, `vestingDuration` ≥ 365 days and ≤ 4 years, `cliff < vestingDuration` |
| `startTime`, `endTime` | commit window | `startTime` ≥ creation + 1 hour and ≤ creation + 30 days; `endTime − startTime` from 1 to 14 days |
| `lpLock` | `PERMANENT` (default) or `TIMED(lockDuration)` | timed: `lockDuration` from 365 days to 10 years, so `graduationTime + lockDuration` can't overflow or reach the permanent sentinel `type(uint256).max` |
| `lpBeneficiary` | receives a timed Launch LP NFT on release | non-zero when timed |
| `feeRecipient` | receives the Launch LP's trading fees | non-zero |
| `proceedsRecipient` | receives the raise not paired into the LP | non-zero |

Fixed in v1: the quote token is **WVC**, the pool fee is **10,000 (1%)**,
the Launch LP is **full range**, the graduation window is **7 days** after
`endTime`, and the minimum commit is **0.001 WVC** (10^15 wei) per
`commit` call.

A full-range position is `[−887200, 887200]`. That's the widest range
usable at tick spacing 200: TickMath allows ±887272, rounded inward to a
multiple of 200. It goes out of range only at prices beyond those ticks,
which are extremes far outside any realistic launch price.

The `T` bound is the only check on `S`. With `q = lpQuoteBps / 10⁴`,
`0 ≤ T ≤ 20%` of `totalSupply` means `S · (1 + q)` is between 80% and 100% of
`totalSupply`. So `S` is 53.3%–66.7% of `totalSupply` at `q = 0.5`, and
40%–50% at `q = 1`. Across all valid `lpQuoteBps`, `S` is never below 40%
of `totalSupply`, and buyers plus the Launch LP always hold at least 80%.

The derived `teamTokens` keeps the books exact. If the sale fills, the Launch
LP pairs `S·lpQuoteBps/10⁴` tokens with `H·lpQuoteBps/10⁴` WVC at exactly
`P`.

**What the bounds imply.** No separate price bound is needed, because
these follow from the table:

- **Price range.** `S` is 40%–66.7% of a supply of 10^6 to 10^15 tokens,
  and `H` is 1 to 10^9 WVC. So `P = H / S` lies between about
  1.5 · 10⁻¹⁵ and 2,500 WVC-wei per token-wei. In both token orders, the
  encoded `sqrtPriceX96` (section 5.3) then lies between about 2^71 and
  2^121: inside TickMath's `[MIN_SQRT_RATIO, MAX_SQRT_RATIO)`, and every
  `mulDiv` in section 5.3 is far below 2^256.
- **Liquidity range.** A full-range position at `P` holding `x` launch
  tokens and `y` WVC has liquidity of about `√(x·y)`. That is at most
  `√(S·H)`, about 8.2 · 10^29, far below the spacing-200 per-tick cap
  `maxLiquidityPerTick` (about 3.8 · 10^34). At the other extreme, the
  smallest successful launch (`R = softCap` ≥ 0.2 WVC, `lpQuoteBps` =
  5,000, `P` = 2,500) still mints both amounts above zero. So the Launch LP
  can always be minted in a new pool.

`LP-CONTRACT` checks both against reference vectors at the parameter
corners, in both token orders (section 10).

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

**Commitments and allocation.** Let `C` be the total committed, and `c` one
buyer's total commitment:

- `C < softCap` at `endTime`: the launch **fails**, and every buyer can call
  `refund()` for their full commitment.
- `softCap ≤ C ≤ H`: raised `R = C`. Each buyer is charged `c` and gets
  `tokens = floor(c · S / H)`.
- `C > H` (oversubscribed): raised `R = H`. Everyone is filled at the same
  pro-rata ratio, so the timing of a commit doesn't matter:
  - tokens: `floor(c · S / C)`;
  - charged: `ceil(c · H / C)`;
  - refund: `c − charged`.

**Why this is solvent.** Tokens always round down, so `Σ tokens ≤ sold`
(section 5.3). The charge rounds up when oversubscribed, so `Σ charged ≥ R`
in every case. Graduation spends exactly `R`, so the WVC left in
`LaunchSale` always covers every refund. The extra (less than one wei per
buyer) stays in `LaunchSale` and is never paid out. No formula depends on
the number of buyers.

**What rounding can cost a buyer.** At most one wei of WVC overcharged, plus
less than one token-wei not delivered. Since `P` ≤ 2,500 WVC-wei per
token-wei (section 5.1), that is under 2,501 wei of WVC (about
2.5 · 10⁻¹⁵ WVC). With the 0.001 WVC minimum commit, an undersubscribed
buyer always gets at least 4 · 10^11 token-wei. Only an oversubscription
ratio `C / H` above 4 · 10^11 could leave a buyer with zero tokens, and the
loss bound above covers that case too.

**Failure.** A failed launch never deploys its token. No vesting, LP or burn
happens, and every buyer can call `refund()`.

### 5.3 Graduation

**Token order and price encoding.** A VinuSwap pool sorts its two tokens by
address (`Controller.sol:135`, `VinuSwapFactory.sol:36`). Its `slot0` price
is `token1` per `token0` in raw units, and NPM's `mint` takes amounts in that
order. The launch token is `token0` when `token < WVC`, and `token1`
otherwise. The order is known only once graduation has picked the token's
address (section 5.5), so the contracts handle both. Throughout this spec, prices are the **launch-token price** (WVC
per launch token). Every pool-level value is derived from that, as follows,
using an integer square root that rounds down:

| | Launch token is `token0` (`token < WVC`) | Launch token is `token1` (`token > WVC`) |
|---|---|---|
| `sqrtPriceX96(P)` at sale price `P = H / S` | `sqrt(mulDiv(H, 2^192, S))` | `sqrt(mulDiv(S, 2^192, H))` |
| `mint` amounts `(amount0, amount1)` | `(launch tokens, WVC)` | `(WVC, launch tokens)` |

"At `P`" means the pool's `sqrtPriceX96` equals the target in the first
row exactly.

**Precision.** `mulDiv` is full-precision (512-bit intermediate) and must
not overflow: Uniswap's `FullMath.mulDiv`. The repo already uses it from
`@uniswap/v3-core`, as `LiquidityAmounts.sol:4` does. A
plain `(H << 192) / S` is wrong. In Solidity 0.7.6, `<<` truncates to 256
bits. With 500 WVC and 500,000 sale tokens, that gives about
0.0000039 WVC per token instead of 0.001. Section 5.1's bounds keep every
`mulDiv` result far below 2^256.

`LP-CONTRACT` checks both formulas against reference vectors computed
independently with arbitrary-precision arithmetic, for example Python
integers or the Uniswap SDK's `encodeSqrtRatioX96`. The vectors cover both
orders and include:
- `H = 500e18`, `S = 500,000e18`;
- the parameter corners of section 5.1: the highest price (10^6 tokens,
  `S` = 40%, `H` = 10^9 WVC), the lowest price (10^15 tokens, `S` = 66.7%,
  `H` = 1 WVC), and the largest `S·H` (10^15 tokens, `S` = 66.7%,
  `H` = 10^9 WVC).

It also runs at least one fork launch with the launch token in each order.

`graduate()` runs in one transaction. If any step fails, the whole call
reverts, and anyone can call it again. The launch becomes `Failed` only once
the graduation window closes, so funds can never be stuck.

0. **Checks.** The state is `Ended` with `C ≥ softCap`, before
   `endTime + 7 days`. `VinuSwapFactory.owner() == controller`,
   `Controller.defaultTickSpacing(factory, 10000) == 200`, and
   `Controller.defaultFeeManager(factory)` still equals the launch's
   snapshot (section 4.2). If the Controller owner changed either default,
   graduation reverts, and the launch fails and refunds after the window
   (section 7).
1. **Amounts** (integer arithmetic, rounding down):
   - raised `R` (section 5.2);
   - LP quote `Q = R · lpQuoteBps / 10⁴`;
   - proceeds `R − Q`;
   - sold tokens `sold = R · S / H` (at least `Σ tokens` over all buyers);
   - LP tokens `L = Q · S / H`, which pairs with `Q` at `P`.
2. **Token.** Call `factory.deployToken(launchId)` (sections 4.2 and 5.5).
   The whole supply is minted to `LaunchSale`.
3. **Pool.** Call
   `Controller.createStandardPool(factory, token, WVC, 10000, sqrtPriceX96(P))`.
   The pool is new, so this creates and initialises it at exactly `P`, with
   no liquidity in it. Check that `pool.tickSpacing() == 200`,
   `pool.feeManager()` equals the snapshot, and `slot0().sqrtPriceX96`
   equals the target.
4. **Mint.** Compute the expected liquidity with
   `LiquidityAmounts.getLiquidityForAmounts` at the target price over
   `[−887200, 887200]`, for the amounts in address order (see the table
   above). The minimum amounts are `getAmountsForLiquidity` for that
   liquidity, used as they are (they already round down, so nothing is
   subtracted). Require the liquidity and both minimums to be above zero.
   Approve NPM for exactly the desired amounts, then call
   `mint(token0, token1, 10000, −887200, 887200, amount0, amount1, min0, min1, recipient = LaunchLpVault, …)`.
5. **Lock.** `LaunchSale` calls `LaunchLpVault.register(tokenId, …)`
   (section 4.4). The vault checks the position and calls
   `NPM.lock(tokenId, unlockTime, deadline)` as its owner. A permanent lock
   uses `unlockTime = type(uint256).max`. A timed lock uses
   `graduationTime + lockDuration`.
6. **Leftovers.** These all go to the dead address
   `0x000000000000000000000000000000000000dEaD`:
   - unsold tokens (`S − sold`);
   - the LP allocation the mint didn't take (`S · lpQuoteBps / 10⁴` minus
     the launch tokens the mint took).

   Burning by transfer leaves `totalSupply()` unchanged, so F-LAUNCH shows
   the dead address's balance as "burned".

   The WVC the mint didn't take goes to `proceedsRecipient`, along with the
   proceeds `R − Q`. The pool is new and at exactly `P`, so this remainder
   is only the full-range edge effect plus rounding: less than `Q · 2⁻³¹`
   plus 2 wei. Nobody can influence it.
7. **Vesting.** If `T > 0`, transfer `T` to `LaunchVesting`, then call its
   `start(token)` (section 4.5).
8. **Finish.** Record the token, the pool, the `tokenId` and the graduation
   time (public getters `token()`, `pool()`, `lpTokenId()` and
   `graduatedAt()`). Emit `Graduated(launchId, token, pool, tokenId, liquidity, unlockTime, sqrtPriceX96)`.
   Claims open in the same block.

### 5.4 Anti-sniper rules (summary)

| Rule | How it is enforced |
|---|---|
| Being first in the sale gives no advantage | Fixed price `P` with pro-rata fills when oversubscribed (section 5.2) |
| The rules are public before anyone buys | `startTime` ≥ creation + 1 hour, and every parameter is immutable from `createLaunch` |
| No secondary market before graduation | The token doesn't exist until graduation. Buyers hold claims, not tokens, so nobody can sell, transfer or LP it early |
| Nobody can create or seed the pool early | Nobody can know the token's address before graduation's block, and one block can't hold enough pool creations to block it (section 5.5) |
| No thin-liquidity window at launch | Graduation deploys the token, creates the pool, mints the Launch LP and locks it in one transaction |
| The pool opens at exactly the sale price | The pool is always new, created at `P` with only the Launch LP in it (section 5.3) |
| No hidden trading rules | The token has no taxes, limits or blacklist (section 4.1) |

**Residual risk.** The first trades after graduation are an ordinary AMM
race, the same as after a LaunchLab migration or a CCA pool seeding. The spec
limits it: the pool opens at exactly `P`, with 50–100% of the raise as locked
full-range liquidity. F-LAUNCH shows how oversubscribed the sale was before
the pool opens.

### 5.5 Why nobody can create the launch pool first

Whoever creates a pool first sets its price, and can add liquidity to it
before graduation (section 3). Some of that liquidity would break
graduation, so the launchpad makes sure the pool can't exist before
graduation:

- **Edge saturation.** A cheap, WVC-only position at the full range's edge
  tick that fills `maxLiquidityPerTick` makes the full-range mint revert
  (`LO`).
- **Many ticks.** Many tiny positions would push any price correction past
  the gas limit.
- **Liquidity just above `P`.** This would let its owner buy launch tokens
  around the pro-rata sale.

**The token's address is chosen inside graduation.** `deployToken` computes
five candidate CREATE2 addresses for the `LaunchToken`, with salts
`keccak256(abi.encode(launchId, blockhash(block.number − 1), i))` for
`i = 0, 1, 2, 3, 4`. It picks the first candidate for which
`VinuSwapFactory.getPool(candidate, WVC, 10000) == 0`.

- **Nobody can know the candidates earlier.** They depend on the previous
  block's hash, so they're unknown until that block is final. So a pool for
  a candidate can only be created earlier in the **same block** as the
  graduation.
- **One block can't take all five.** A block holds at most 20,500,000 gas,
  and the node enforces that limit per block. A pool costs about 4.68M gas
  (section 3), so one block can create at most four pools. That leaves at
  least one candidate free, even for an attacker who sees the graduation in
  the mempool and gets every transaction of theirs ordered first. This
  holds for the Controller owner's `createPool` too, which deploys the same
  pool bytecode.
- **Only the factory can deploy there.** A CREATE2 address belongs to its
  deployer, and the salt includes `launchId`, so no one else can put code
  at a candidate address, and no two launches collide.
- **The pool is always new.** Graduation creates it at exactly `P` in the
  same transaction, then mints into it. So there's no price to correct, no
  swap, no reconcile budget and no swap callback.

If every candidate is taken, `graduate()` reverts, and anyone can retry in a
later block with five new candidates. That could only happen if the chain's
rules changed so that one block can hold five pool creations. Section 6's
preflight checks this before deployment, and threat T21 covers a change
after it.

## 6. Custody model and deploy-and-handover sequence

**Owner.** `LaunchFactory` is owned by **VinuSafe**
`0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a` (Safe v1.4.1, 2-of-3, read
live in section 3). Check the address character by character. Never use
`0x4bF2…aC76`, which has the same owners but a threshold of 1
([BE#20](https://github.com/VinuChain/VinuSwap-Backend/issues/20)). No other
launchpad contract has an owner.

**Two-step ownership.** The factory uses `Ownable2Step` semantics:

- The constructor sets `owner() = 0` and `pendingOwner() = VinuSafe` (its
  `pendingOwner_` argument). So the deployer never holds any power over the
  factory, not even for one block.
- `transferOwnership(newOwner)` (owner only) sets `pendingOwner`.
- `acceptOwnership()` can only be called by `pendingOwner`. It makes them
  the owner and clears `pendingOwner`.
- `renounceOwnership()` always reverts.

The repo builds with solc 0.7.6 and OpenZeppelin 3.4, which has no
`Ownable2Step`. `LP-CONTRACT` either hand-writes the same semantics, with
OpenZeppelin 4.9's `Ownable2Step` events and storage names, or justifies a
second compiler in its PR. The tests are the same either way. With two
steps, a typo in the new owner's address can't lose the factory, because the
wrong address never accepts. If the constructor's `pendingOwner_` is wrong,
nobody can ever own or unpause that factory, so it's simply redeployed. It
can never hold funds, because it never leaves the paused state.

**Paused by default.** The factory deploys paused, and only the owner can
unpause it. There is no owner until VinuSafe accepts, so the contract
itself guarantees that the deployer key never runs a live launchpad.

**Sequence** (BE#49 runs it; BE#32 rehearses it on a chain-207 fork):

| # | Who | Action | Check afterwards |
|---|---|---|---|
| 0 | anyone | Preflight reads. **VinuSafe:** `VERSION() == "1.4.1"`, `getThreshold() == 2`, `getOwners()` equal to the three owners recorded in the rehearsal, singleton (storage slot 0) equal to the one in section 3, `getModulesPaginated(0x1, 10)` empty, and the guard slot zero. **VinuSwap:** `VinuSwapFactory.owner() == controller`, `Controller.defaultFeeManager(factory) != 0`, `Controller.defaultTickSpacing(factory, 10000) == 200`, `NPM.factory() == factory`, `NPM.WETH9() == WVC`. **Chain:** `vc_getRules` gives `MaxBlockGas` < 5 × the `eth_estimateGas` of `createStandardPool(…, 10000, …)` for a fresh pair (section 5.5), and `MaxEventGas` > 9,000,000 | all hold, or stop |
| 1 | deployer | Deploy `LaunchFactory(controller, factory, npm, wvc, pendingOwner_ = VinuSafe)` from the audited commit | `owner() == 0`, `pendingOwner() == VinuSafe`, `paused() == true`, `vault() != 0`; runtime bytecode matches the audited build (immutables accounted for) |
| 2a | anyone | Run the acceptance-file validation script against the deployed address. It recomputes the Safe transaction hash with VinuSafe's `getTransactionHash(to, 0, data, CALL, 0, 0, 0, 0, 0, nonce())` at the **current** nonce, and requires it to equal the file's hash, which each signing owner also checks on their signer's screen. Then an `eth_call` of `acceptOwnership()` **from VinuSafe** must succeed | passes, or stop |
| 2b | VinuSafe | Execute `acceptOwnership()` from the acceptance file, as its own Safe transaction: owner 1 `approveHash`, owner 2 executes | receipt has `ExecutionSuccess`; `owner() == VinuSafe`; `pendingOwner() == 0`; `paused() == true`; no `LaunchCreated` event exists |
| 3a | anyone | Run the unpause-file validation script: the same hash check at the new nonce, then an `eth_call` of `unpause()` from VinuSafe must succeed. This is only possible after step 2b. Repeat step 0's VinuSwap and chain reads | passes, or stop |
| 3b | VinuSafe | Execute `unpause()` from the unpause file, as a second, separate Safe transaction (no MultiSend batching) | receipt has `ExecutionSuccess`; `paused() == false` |
| 4 | agents | Source verification (#50) and registry entry (Lists#119) | as those tickets define |

BE#32 delivers both Safe transaction files and their validation scripts.
Each file is parameterised by the deployed address. It gives `to`, the
calldata, the nonce rule and the expected Safe transaction hash. The
rehearsal runs exactly this sequence on a chain-207 fork: it impersonates
the real owners and executes the two Safe transactions through
`approveHash` and `execTransaction`. That exercises the Safe's signature,
nonce and guard checks, which an `eth_call` from the Safe's address alone
doesn't. BE#49 repeats the sequence on chain.

## 7. Privileged functions

| Contract | Function | Holder | Effect | Can it touch a launch's funds? |
|---|---|---|---|---|
| `LaunchFactory` | `transferOwnership(address)` | owner (VinuSafe; nobody before VinuSafe first accepts) | sets `pendingOwner` | no |
| `LaunchFactory` | `acceptOwnership()` | `pendingOwner` | completes the transfer | no |
| `LaunchFactory` | `renounceOwnership()` | nobody (always reverts) | — | — |
| `LaunchFactory` | `pause()` / `unpause()` | owner | stops or allows **new** `createLaunch` only | no; commits, graduation, claims, refunds, fee collection and vesting all ignore the pause |
| `LaunchFactory` | `deployToken(launchId)` | only that launch's `LaunchSale`, once, during its `graduate()` | deploys the launch token at the address section 5.5 picks, minting the whole supply to the sale | no; the supply goes only to that sale |
| `LaunchLpVault` | `register(tokenId, …)` | a `LaunchSale` the factory deployed, once per launch, during its `graduate()` | records and locks that launch's position (section 4.4) | no; it can only lock |
| `LaunchLpVault` | `setFeeRecipient(tokenId, addr)` | that position's current `feeRecipient`, while not released | redirects that position's fees | only that position's fees |
| `LaunchLpVault` | `release(tokenId)` | anyone, timed locks only, once, after `unlockTime` | sends the NFT to the fixed `lpBeneficiary` | after expiry, to the beneficiary only |
| `LaunchVesting` | `start(token)` | only the launch's own `LaunchSale`, once, during `graduate()` | records the token and sets `startTime` (section 4.5) | no |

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
| OverridableFeeManager owner | `setFeeManagerOverride(pool, …)` / `setDefaultFeeManager` | can only **lower** the swap fee (`actualFee <= fee`), down to zero LP fee revenue, or halt swaps after graduation with a reverting manager. Graduation itself makes no swap, so it isn't affected. It can't take LP funds ([OWNERSHIP.md](../OWNERSHIP.md)) |
| Controller owner | `setFeeProtocol(pool, …)` | takes 10–25% of the swap fees as protocol fee |
| Controller owner, or any of the Controller's share accounts | `collectProtocolFees(pool, …)` (`Controller.sol:210–262`) | moves the protocol fee already accrued (only after `setFeeProtocol`) to the Controller's fixed share accounts. It can't touch the Launch LP's liquidity or its LP fees |
| Controller owner | `setDefaultTickSpacing(factory, 10000, x)` or `setDefaultFeeManager(factory, y)`, to **any** value that differs from the launch's snapshot (zero included) | every launch that hasn't graduated yet can't graduate (section 5.3, step 0). It fails and refunds after the window (section 5.2) |
| Controller owner | `transferFactoryOwnership` | detaches the factory, so `createStandardPool` reverts. Same effect as above |
| Controller owner | `createPool(…)` with any parameters | can't block a launch: it can't know the token's address early, and it is subject to the same one-block limit as anyone (section 5.5) |

## 8. Launch-token page and swap policy

This section defines how a launch token becomes eligible for a token page,
and what VinuSwap-Frontend shows for it and for its pool. **F-LOCKS'**
([#132](https://github.com/VinuChain/VinuSwap-Frontend/issues/132)) rules for
verified, unknown, blacklisted and nonexistent tokens outside the launchpad
**don't change**, with one exception for RPC failures, set out under
"Failure" below.

**Today** (VinuSwap-Frontend `main` at `c6ec884`; the same lines are
unchanged at `e905229`):

- The token page, `src/pages/tokens/[address].tsx:183–251`
  (`getServerSideProps`):
  - returns 404 for an invalid address;
  - scans the whitelisted pools (`getPools(true, coins)`, line 202), and
    returns **503 `no-store`** if the scan fails;
  - returns **404** if no whitelisted pool contains the token;
  - otherwise serves the page with
    `public, s-maxage=60, stale-while-revalidate=300` (lines 243–246).
- The pool page, `src/pages/pools/[pool].tsx:243–291`, uses the same
  whitelisted scan (line 264). It returns 503 `no-store` if the scan fails
  (lines 267–268), and 404 for any pool outside it (line 274).

A launch token's pool isn't whitelisted, so today both its token page and
its pool page are 404s.

**Eligibility.** `@vinu/registry` (Lists#119) lists the audited
`LaunchFactory` addresses as an **append-only list**. A replacement factory
is added, and old entries are never removed, so earlier launch tokens keep
their status. A token is a launch token when `launchOf(token)` on any listed
factory returns a launch. The frontend reads it live over RPC, never from a
token list or from user input. The token is deployed only at graduation
(section 5.3), so every launch token belongs to a graduated launch, and
always has code and a pool. Its pool comes from the launch record, not the
whitelist. Its status comes from `LaunchSale` reads. If the registry lists
no factory, nothing is read and every token follows F-LOCKS unchanged.

A launch that hasn't graduated has no token address, so it never reaches
these pages. Its sale page belongs to F-LAUNCH and is keyed by launch ID.

**Precedence.** Evaluated on every request, highest first. The first rule
that matches decides.

1. **Nonexistent**: not an address, or no code → 404 (F-LOCKS).
2. **Blacklisted**: in the registry blacklist → F-LOCKS' blacklisted
   behaviour, whether or not it's a launch token, with nothing
   launch-specific added.
3. **Not a launch token**: no listed factory's `launchOf(token)` returns a
   launch → F-LOCKS' verified, unknown and whitelisted rules, **unchanged**,
   with no launch section. That includes F-LOCKS' rule that a token with no
   whitelisted pool gets a 404.
4. **Launch token, verified in the registry** → the F-LOCKS verified page,
   plus a "Launched on VinuSwap" section with the lock, vesting and sale
   rules.
5. **Launch token, unverified** → see the table below.

| Status (precedence rule) | HTTP | `robots` | Sitemap | Cache-Control | Page content | Swap selection (picker and import) |
|---|---|---|---|---|---|---|
| Launch token, unverified (5) | 200 | `noindex` | excluded | today's token-page value | The symbol, labelled **"Unverified launch token"**, next to the address. The launch status. The Launch LP lock (below). Team vesting: amount, cliff, end and released so far; when `T = 0`, "No team allocation", and no vesting reads. The sale rules: price, raised, oversubscription ratio, start and end. The pool link (to the launch pool page below). Inherited powers (section 7). A **collision warning** if the symbol matches a verified registry symbol ("This is not the verified USDT"). JSON-LD and meta as on the verified page | Not in the default token list, and not found by name or symbol search. It appears in the picker only when the trader pastes its exact address (import-by-address), or when it arrives preselected through the token page's swap link or URL parameters. Either way, before the **first quote is requested**, the picker or ticket shows the launch status and a pre-buy warning (lock, vesting and sale rules, plus any collision warning). No quote is fetched until the trader acknowledges it. The acknowledgement is kept in `sessionStorage` under the key `launch-ack:207:<token address, lowercase>`, together with the lock state it was given for: `LOCKED`, `EXPIRED` (`now ≥ unlockTime` but not yet released) or `RELEASED`, plus `unlockTime`. `sessionStorage` lasts for the tab's page session: it survives reloads, and ends when the tab closes. See "Swap route" below for when it's checked again |
| Launch token, verified (4) | as F-LOCKS verified | as F-LOCKS | as F-LOCKS | as F-LOCKS | F-LOCKS verified page plus the launch section | Normal selection, as F-LOCKS verified |
| Blacklisted, launch or not (2) | as F-LOCKS blacklisted | `noindex` | excluded | as F-LOCKS | F-LOCKS blacklisted page only | F-LOCKS blacklisted behaviour |
| Not a launch token (3) | F-LOCKS, unchanged | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS, including today's import warning |

**Launch pool page.** `/pools/<pool>` is served for a pool outside the
whitelist only when it's a **launch pool**. That means one of its two
tokens is a launch token (precedence rule 4 or 5), and the pool equals that
launch's recorded pool (`LaunchSale.pool()`). Other pools of a launch
token, such as one someone creates later at another fee, follow F-LOCKS
like any other pool. A launch pool page has:

- HTTP 200 and the pool page's usual content;
- the launch token's label ("Unverified launch token" when unverified) and
  the Launch LP lock section;
- the same `robots`, sitemap and Cache-Control as the launch token's row
  above;
- the blacklist rule: if either token is blacklisted, F-LOCKS' blacklisted
  behaviour applies.

F-LAUNCH tests that the token page's pool link returns 200.

**Launch LP lock display.** Read `LaunchLpVault.recordOf(lpTokenIdOf(launch))`
first. It's a permanent record (section 4.4).

- **Not released, lock running:** the vault still holds the NFT, and it
  can't be burned while there. So read `NPM.positions(tokenId)`: liquidity,
  and `lockedUntil` as the 11th field. Show the amount and `unlockTime`, or
  "permanent". If this read fails, that's an RPC failure (503 below), never
  "no lock".
- **Expired, not released** (a timed lock with `now ≥ unlockTime`): the
  vault still holds the NFT, so read `NPM.positions(tokenId)` and show the
  current liquidity. Show "Lock expired on `<unlockTime>`; anyone can now
  release the position to `<lpBeneficiary>`". Add a warning that the
  liquidity can be withdrawn once it's released.
- **Released:** don't read `positions()`. The beneficiary may have burned
  the NFT, and then it reverts `Invalid token ID`. Instead, show from the
  record: "`<liquidityAtLock>` liquidity was locked by the launchpad until
  `<unlockTime>`. The lock expired, and the position was released to
  `<lpBeneficiary>` on `<releasedAt>`". Add a warning that the launchpad no
  longer holds or locks this liquidity. Don't claim the position is
  unlocked now: its new holder may have locked it again.

**Failure is fail-closed.**

- **A launch token's reads fail.** If the `LaunchSale`, vault or
  (unreleased) `positions()` read fails for a launch token, its token page
  and launch pool page return **503 `no-store`**, the same as today's
  pool-scan failure. They must not return a 404, which a crawler could
  cache, or a page without its warning.
- **The `launchOf` read itself fails.** Then nobody knows whether the token
  is a launch token:
  - a token that the registry lists as verified gets F-LOCKS' verified page
    without the launch section, with `Cache-Control: no-store`;
  - every other token gets **503 `no-store`**.

  This is the only change to F-LOCKS' behaviour for tokens outside the
  launchpad. FE#132 records it (section 12).
- **Cache lifetime.** A status change, such as verifying or blacklisting a
  token, takes effect within the page's cache lifetime (`s-maxage=60`,
  stale for up to 300 s).

**Swap route.** The same rules apply on every way a token can enter the swap
ticket: the picker, import-by-address, URL parameters, and the token or pool
page's swap link. A launch pool is never used as an intermediate hop in a
route unless F-LOCKS whitelists it. The pre-buy warning reads live from the
audited contracts and the registry, not from the indexer. For a launch
token, the ticket derives the lock state and the blacklist status again:

- before every quote request;
- again right before it asks the wallet to sign the swap.

If either differs from what the trader acknowledged, or from what the quote
was made with, the ticket drops the quote, shows the warning again, and
fetches nothing until the trader acknowledges again. A blacklisted token
can't be submitted at all. If any of these client-side reads fails, the
ticket shows no quote and submits nothing. A token outside the launchpad
keeps today's import warning, unchanged.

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
- an attacker who creates pools early, or who watches the mempool;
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
| T5 | The launch pool is created early: at a bad price, with edge ticks filled to `maxLiquidityPerTick`, with many tiny ticks, or with liquidity just above `P` | The token doesn't exist before graduation, and its address depends on the previous block's hash. Of five candidates, one block can take at most four. The pool is always new, created at `P` (section 5.5) | fork tests in both token orders: pools created for candidates 0–3 earlier in the same block (by `createStandardPool` and by the owner's `createPool`), then graduation picks candidate 4 and mints at exactly `P`; a test that all five taken makes `graduate()` revert, and a later block succeeds; the measured gas of `createStandardPool` × 5 > `MaxBlockGas` |
| T6 | The Controller's defaults change between `createLaunch` and graduation | Graduation requires the snapshot unchanged, then reverts; refunds after the window (section 7) | each default changed to zero and to another valid value, then graduation reverts, then refunds work |
| T7 | Standard pools are switched off, so graduation can't happen | Fail and refund after `endTime + 7 days` | defaults zeroed, then `Failed`, then `refund()` returns every commitment |
| T8 | The launchpad owner's key is compromised | The owner can only pause new launches and hand over ownership | every public function, called by the owner, can't move funds; the pause leaves existing launches working |
| T9 | Fee-manager or Controller owner abuse on a launch pool | Inherited trust, disclosed (section 7) and shown on the pool page (F-TRUST #129, F-LAUNCH) | F-LAUNCH shows these values |
| T10 | The vault's NFT is approved or `permit`ted away | The vault never approves anyone and has no ERC-1271 | `permit` for a vault-held NFT, with any signature, is rejected (it reverts: either inside the missing `isValidSignature` call or on `Unauthorized`) and `getApproved(tokenId)` stays zero; the vault has no approve path |
| T11 | Someone impersonates a verified token | ASCII-only names, an "unverified" label, `noindex`, no sitemap entry, the collision warning, and the pre-buy warning | F-LAUNCH SSR and selection tests (section 8) |
| T12 | Reentrancy through a token or a callback | Plain ERC-20, WVC only, `nonReentrant`, CEI; `LaunchSale` has no pool callback | reentrancy attempts through `commit`, `claim` and `refund` revert; calling a pool-callback selector on `LaunchSale` reverts |
| T13 | Donations or a forced balance skew the accounting | Internal accounting only | sending tokens or WVC to the sale doesn't change graduation or claims |
| T14 | Rounding drains or locks funds | Tokens round down; the oversubscribed charge rounds up; graduation spends exactly `R`; a buyer loses under 2,501 wei (section 5.2) | fuzz test: Σ payouts ≤ Σ commits; every buyer can claim or refund; one wei of commitment from many buyers doesn't change `R` or what graduation spends |
| T15 | Graduation is griefed, runs out of gas, or funds are stuck forever | Graduation is permissionless and retryable; it uses at most 9,000,000 gas; the 7-day window, then `Failed` | no state lets funds stay unclaimable forever; `graduate()` gas at the costliest corner ≤ 9,000,000 |
| T16 | The deploy or handover goes wrong (wrong Safe, an early launch, the deployer unpausing) | The constructor makes VinuSafe the pending owner and leaves no owner; deployed paused; preflight reads, Safe hash validation | the deployer can't call `unpause`, `pause` or `transferOwnership`; fork rehearsal (BE#32) with the real Safe owners impersonated; then BE#49's reads |
| T17 | The token page reads fail and the page shows no warning | Fail-closed 503 | F-LAUNCH SSR test with a failing RPC |
| T18 | A blacklisted launch token stays tradeable in the UI | Blacklist precedence (section 8) | F-LAUNCH test: a blacklisted launch token gets F-LOCKS' blacklisted output |
| T19 | The creator commits to their own sale to fake demand | Allowed: they pay the same price. The page shows raised, oversubscription and buyer count | — (residual, disclosed) |
| T20 | Validators manipulate timestamps | Every window is hours or days long, so a few seconds of drift doesn't matter | — |
| T21 | The chain's rules change after deployment, so one block can hold five pool creations | Section 6's preflight checks the rules before deployment. A later change lets an attacker block graduation only in one block at a time, because every block brings five new candidates. If the rules change, the owner pauses new launches until a new factory with more candidates is deployed | the fork test of T5; BE#49 re-runs step 0's chain reads; residual, disclosed |
| T22 | A validator or block producer reorders transactions to take every candidate | One block can't hold five pool creations, whoever orders it (T5) | covered by T5 |

## 10. Test obligations handed to LP-CONTRACT (#32)

`LP-CONTRACT` must have a test for every rule in sections 4–7 and every
threat T1–T16 and T21 above. At minimum:

- bounds: each bound in section 5.1 is accepted at its limit and rejected
  just beyond it, using limits that are jointly feasible with the other
  bounds. `S` has no bound of its own: test the `T` bound at `T = 0` and
  `T = 20%` (accepted), and at the nearest `S` values that push `T` below 0
  or above 20% (rejected, without underflow), at `lpQuoteBps` 5,000 and
  10,000. The timed lock is accepted at 10 years and rejected one second
  beyond. A commit below 0.001 WVC is rejected;
- the parameter corners of section 5.1 (highest price, lowest price,
  largest `S·H`, and the smallest successful launch), in both token orders:
  the encoded price matches the reference vectors, the expected liquidity
  is at most `maxLiquidityPerTick`, both mint minimums are above zero, and
  the WVC the mint doesn't take is below `Q · 2⁻³¹` plus 2 wei;
- state machine: every call in every state;
- oversubscribed, exactly full, between the soft and hard caps, and below the
  soft cap;
- graduation on a chain-207 fork (`anvil --fork-url https://rpc.vinuchain.org`),
  against the live Controller, factory and NPM. That bytecode
  [doesn't match HEAD](../OWNERSHIP.md#source-vs-deployed-bytecode), so the
  fork graduation test is what proves `createStandardPool` behaves as
  section 3 says;
- both token orders (the launch token as `token0` and as `token1`), each
  with every graduation case, including T5's pre-created candidates;
- the candidate rule: the salt uses `blockhash(block.number − 1)`, a pool
  for an earlier candidate moves the choice to the next one, and two
  launches graduating in the same block get different addresses;
- the fee-manager and tick-spacing snapshot (T6), and
  `VinuSwapFactory.owner() != controller` making `createLaunch` and
  `graduate()` revert;
- the gas budgets: `createLaunch`, `graduate()` and the factory's
  deployment each use at most 9,000,000 gas at their costliest corner;
- the Launch LP's `lockedUntil`, read back through the 11-field `positions()`;
- the vault: no approve, no ERC-1271, fee collection, `setFeeRecipient`, and
  `release` only for a timed lock after it expires, including to a contract
  beneficiary that has no `onERC721Received`;
- vesting: the schedule at the cliff, at the middle and at the end, and
  `start(token)` callable only by the launch's sale;
- ownership: the constructor leaves `owner() == 0` and
  `pendingOwner() == VinuSafe`; the deployer can't unpause; two-step
  transfers; the pause scope; `renounceOwnership` reverting;
- the section 6 rehearsal, with both Safe transactions executed through the
  impersonated owners, and the validation scripts' hash check;
- invariants and fuzzing:
  - token conservation: `Σ tokens owed to buyers` + tokens in the Launch LP
    + `T` + tokens sent to the dead address + the remainder held by
    `LaunchSale` `== totalSupply`;
  - every buyer's owed tokens are covered: `Σ tokens ≤ sold`;
  - WVC solvency: `Σ refunds + Σ charged == Σ commits`, and graduation pays
    out exactly `R ≤ Σ charged` (LP quote, proceeds, and the WVC the mint
    didn't take), so every buyer can always claim or refund, in every
    reachable state.

F-LAUNCH (FE#147) tests section 8: every precedence rule, the launch pool
page (including that the token page's pool link returns 200), `T = 0`,
every lock display state, every fail-closed case, and the swap ticket's
checks before quoting and before signing.

## 11. Decisions and why

| Decision | Alternatives considered | Why |
|---|---|---|
| A fixed-price sale with pro-rata overflow (CakePad-style) | A bonding curve (LaunchLab); a continuous clearing auction (Uniswap CCA) | A fixed price makes being first worthless, which is the core of anti-sniper. A bonding curve rewards the first buyer by design. CCA discovers the price but needs much more contract logic, and it is built around Uniswap v4 pool seeding, which a v3 fork doesn't have. A fixed price is the smallest audit surface that meets the goal. Price discovery happens in the pool after graduation |
| Buyers hold claims, not tokens, until graduation | Transferable tokens during the sale | It makes pre-graduation trading and launch-token LP impossible, without any trading code in the token |
| Deploy the token inside graduation, at one of five per-block CREATE2 addresses | Deploy it at `createLaunch` and correct the price of a pool someone created early (an earlier draft) | With a known address, anyone can create the pool first. Cheap liquidity there can block the full-range mint (`maxLiquidityPerTick`), push the price correction past the gas limit, or buy tokens around the pro-rata sale. A new pool at exactly `P` has none of these problems, and needs no swap or callback |
| Locked LP in an ownerless vault, permanent by default | The creator holds a time-locked NFT | A creator-held NFT can be withdrawn the moment its lock expires. The vault keeps fee income (like Raydium's "Burn & Earn") without custody |
| WVC only, fee 1%, full range | Any quote token, any fee, a concentrated range | Avoids token-specific risks (fee-on-transfer and the like). 10000/200 is enabled live, and the widest usable range (±887200) is out of range only at extreme prices |
| No protocol launch fee in v1 | A capped fee set by the owner | Fewer privileged functions. The plan adds charges only where a design names one |
| No per-wallet caps or allowlists | Caps per address | Caps are trivially bypassed with more addresses, and pro-rata already makes the fills fair |
| No off-chain metadata URI | A logo and description from IPFS | It avoids hosting phishing links and images under VinuSwap's name. F-LAUNCH shows only on-chain facts |
| `LaunchFactory` owned by VinuSafe, two-step from the constructor (`pendingOwner = VinuSafe`, no owner until it accepts), deployed paused | The deployer as the first owner, or single-step | A wrong address can't lose ownership. The deployer key never holds any power, so it can't unpause or run a live launchpad |
| Hard cap 1 to 10^9 WVC, minimum commit 0.001 WVC | Any positive hard cap | Together with the supply and allocation bounds, this keeps the price, the liquidity and every rounding loss inside proven ranges (sections 5.1 and 5.2), with no separate price bound |

## 12. Hand-offs

- **LP-CONTRACT (#32)**: implement sections 4–7 exactly, with the tests in
  section 10, the deploy script, and the section 6 rehearsal and acceptance
  file.
- **Audit (#33, #48)**: the threat model in section 9 is the audit's scope
  statement.
- **Deploy (#49)**: section 6, steps 0–4.
- **Registry (Lists#119)**: list the `LaunchFactory` addresses as an
  append-only list, plus each factory's `LaunchLpVault`. The frontend's
  eligibility reads use only the registry's addresses.
- **F-LOCKS (VinuSwap-Frontend#132)**: record section 8's one exception: if
  the `launchOf` read fails, tokens outside the registry's verified list get
  503 `no-store`.
- **F-LAUNCH (VinuSwap-Frontend#147)**: section 8's table, the launch pool
  page, the swap ticket's checks, and section 7's disclosed powers on the
  launch pages.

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
- **[U] Uniswap CCA and Liquidity Launcher** (the early-bid quote in
  section 2 is from the CCA blog post):
  - [Uniswap/continuous-clearing-auction](https://github.com/Uniswap/continuous-clearing-auction)
    at `ce78b4d` (`README.md`, `docs/TechnicalDocumentation.md`);
  - [Uniswap/liquidity-launcher](https://github.com/Uniswap/liquidity-launcher)
    at `bf2481b` (`docs/TechnicalReference.md`);
  - [CCA blog post](https://blog.uniswap.org/continuous-clearing-auctions);
  - [developer docs](https://developers.uniswap.org/contracts/liquidity-launchpad/CCA).
  - Whether the LP is locked depends on the strategy and the recipient. The
    default `positionRecipient` can withdraw at once.
- **VinuSwap, read live:** the read-only `eth_call` script and its output
  (block 15,716,285, plus a re-run at `latest`) are in
  [`fair-launchpad-evidence.md`](fair-launchpad-evidence.md), and section 3
  lists every value. `rpc.vinuchain.org` prunes history, so a replay at the
  original block needs an archive node. Source
  lines are cited at this repo's `main` (`11931b8`), and the frontend at
  VinuSwap-Frontend `main` (`c6ec884`).
- **Not confirmed in a primary source.** No design decision depends on
  these:
  - Raydium's on-chain `GlobalConfig` values (the docs give 24 SOL in one
    place and 30 SOL in another);
  - whether Raydium has an anti-sniper feature (none documented);
  - who seeds CAKE.PAD's post-sale liquidity, and whether it's locked.
