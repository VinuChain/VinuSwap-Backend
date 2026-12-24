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
   nobody can trade it or add it to a pool before then. Graduation always
   creates a fresh pool itself, at exactly the sale price, with the locked
   liquidity already in it. Whether nobody can stop a launch from
   graduating also rests on an unproven consensus property (section 5.5);
   if a launch can't graduate, every buyer refunds in full.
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
| Sale mechanism | bonding curve (three shapes supported; constant-product is the "default and most-used"); buyers can buy **and sell** on it | one fixed price per event; overflow (pro-rata) commitments, no individual cap | continuous clearing auction: bids spread over blocks, one clearing price per block | **fixed price, overflow pro-rata**, no individual cap (section 5.2) |
| Does being first help? | yes on the default constant-product curve (and the linear one): the price rises with each buy; the fixed-price curve, which Raydium also defines ("Every buy/sell happens at a constant price"), doesn't reward being first, but Raydium calls constant-product "the only live type" | no: pro-rata at one price | somewhat: one clearing price per block, but "early bidders tend to get a better average price" | **no**: one price, pro-rata |
| Below target | stays on the curve with no pool until the threshold ("A launch graduates when `quote_vault.balance ≥ graduation_threshold`"); no refund, but buyers can sell back into the curve | the sale still proceeds | `exitBid` refunds everything | **refund all** below `softCap`, or if not graduated within 7 days |
| Pool after the sale | migration to CPMM, signed by a permissioned migration wallet | "seeded and listed on Pancake as soon as the event ends" (who seeds it and whether it's locked: not documented) | anyone can `migrate` into a v4 pool at the clearing price | **permissionless atomic graduation**: deploys the token and always creates a fresh VinuSwap v3 pool at exactly `P`; if it can't graduate within 7 days, everyone refunds (sections 5.3, 5.5) |
| LP lock | 90% of LP burned, 10% locked under a platform Fee Key (Raydium config); fees through Burn & Earn | not documented | not enforced by default: "a `positionRecipient` who will withdraw the liquidity position immediately" is a listed risk; an optional timelocked recipient exists | **always locked** in an ownerless vault: permanent by default, ≥ 365 days if timed; fees go to the launch's configured fee recipient |
| Team vesting | optional: cliff plus linear unlock; locked share capped at 30% by default | supported, but "current … launches are conducted without any lockups" | not part of the auction | **capped at 20%**; cliff ≥ 90 days; ≥ 365 days in total; no revoke |
| Anti-sniper claim | no dedicated feature documented | no anti-bot rule documented | the stated design effect: clearing supply over time "reduces sniping" | same price for all; the token doesn't exist before graduation; the pool opens at `P` with locked LP (section 5.4) |
| Admin | program upgradeable through a 3/4 Squads multisig with a 24 h timelock; closed source ("source not publicly available") | not documented (no public contract or source found) | auction and strategy are permissionless with no owner; the protocol-fee controller is governance-owned | one owner (VinuSafe, two-step) who can only pause **new** launches; no upgrades (section 7) |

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
- buyers can't sell before graduation, and the launch's pool is always a
  fresh one that graduation creates and seeds itself. Nobody being able to
  block graduation rests on section 5.5's ordering property (unproven; a
  deployment gate), and a launch that can't graduate refunds;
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
15,716,285 now returns `missing trie node`. The values this spec relies on
are configuration that only an owner transaction can change, so re-run the
script at `latest`. The script marks sampled ordinary state, such as the
Safe's nonce, a position and NPM's NFT supply, `[mutable]`: user activity
or Safe transactions change it, and it only shows that the read works. The
evidence file records four re-runs, at blocks 15,716,879, 15,717,147,
15,720,162 and 15,720,370.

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
| `VinuSwapFactory.owner()` at block 15,716,879 | the Controller, as above | `createStandardPool` works only while this holds |
| **VinuSafe** `0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a` | `VERSION()` = `1.4.1`, `getThreshold()` = 2, `getOwners()` = 3 owners, `nonce()` = 22 | Safe proxy |
| VinuSafe internals at block 15,716,879 | singleton (storage slot 0) `0x4C8E030234284C3A857cFA413b0D793aB8844429`; `getModulesPaginated(0x1, 10)` = no modules; guard slot = 0; fallback handler `0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850` | a module or guard would bypass or change the 2-of-3 rule |
| `vc_getRules` (current epoch, read at block 15,716,879; `Upgrades.Shanghai` and the vote and proof gas read at block 15,717,147) | `Blocks.MaxBlockGas` = **20,500,000**; `Economy.Gas.MaxEventGas` = **10,028,000**; `EventGas` = 28,000; `ParentGas` = 2,400; `ExtraDataGas` = 25; `BlockVotesBaseGas` = 1,024; `BlockVoteGas` = 512; `EpochVoteGas` = 1,536; `MisbehaviourProofGas` = 71,536; transaction cap 9,980,000, or **9,944,672** with the most block votes and an epoch vote; `Upgrades.Shanghai` = **true** (EIP-3860's initcode limit applies, section 4) | In [VinuChain/VinuChain](https://github.com/VinuChain/VinuChain) at `183d158`: the node enforces `MaxBlockGas` per block, dropping events past the limit (`gossip/c_block_callbacks.go`, `spillBlockEvents`). It counts each transaction's gas **limit**, not the gas used (`eventcheck/epochcheck/epoch_check.go`, `CalcGasPowerUsed`). An event may use at most `MaxEventGas`, including its own `EventGas`, so one transaction's gas limit can't exceed 10,000,000, minus the event's parent, extra-data, vote and proof gas (section 4: 9,944,672 with the most parents, extra data and votes) |
| Runtime size of a VinuSwap pool (VINU/WVC 10000) at block 15,716,879 | **22,158 bytes**, so deploying one costs at least 22,158 × 200 = **4,431,600 gas** in code deposit alone | every pool's runtime has the same **length**. The bytes differ only in the immutables the constructor embeds (`factory`, `token0`, `token1`, `fee`, `tickSpacing`, …; `VinuSwapPool.sol:44–53`), which don't change the length. This is the lower bound section 5.5 uses |
| `eth_estimateGas` of `createStandardPool(factory, A, B, 10000, 2^96)` from a random address, three fresh pairs | 4,681,914 – 4,681,936 gas across runs (4,681,926 at block 15,716,879) | corroborates the lower bound. An estimate can overstate the cost, so the bound rests on the code deposit |

What this means for the launchpad:

- **Pool creation and initialisation happen together.** A pool's
  `initialize` is `onlyFactoryOwner` (`VinuSwapPool.sol:116–118, 275–276`),
  so only the Controller can call it. Both `createPool` and
  `createStandardPool` call it in the same transaction as the create
  (`Controller.sol:126–140`, `initialize` at line 137). So no pool ever sits uninitialised, but
  **whoever creates a pair's pool first sets its starting price**, and can
  add liquidity to it before anyone else. The factory doesn't check that a
  token has code. So anyone who knows a token's address can create its pool
  early. So the launchpad deploys the launch token only inside graduation,
  at an address that depends on the previous block's hash, and graduation
  always creates a fresh pool itself (section 5.5). The fresh pool is
  unconditional; that nobody can block graduation also rests on section
  5.5's ordering property, which is unproven.
- **One block holds at most four new pools.** Deploying a pool costs at
  least 4,431,600 gas in code deposit alone, and a block holds at most
  20,500,000 gas, counted by gas limit. Five pools would need at least
  22,158,000.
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
`token → launchId`. Each launch's state, including the token's `name`,
`symbol` and `totalSupply` until graduation, lives in its `LaunchSale`.
`LP-CONTRACT` may not:

- add an owner or an admin role to any contract other than `LaunchFactory`;
- add a privileged function beyond those in section 7.

Every runtime must fit EIP-170 (24,576 bytes). The enforcing CI check is
`test/vinuswap-deltas.spec.ts:310–323` ("every deployable non-test artifact
fits EIP-170"). `hardhat size-contracts` only reports sizes. If one doesn't fit, `LP-CONTRACT` stops and
amends this spec in a reviewed change before splitting anything.

Every creation code must also fit EIP-3860 (49,152 bytes). Shanghai is on
for VinuChain (`vc_getRules`: `Upgrades.Shanghai: true`), and the node
enforces the limit on creation transactions
(`evmcore/state_transition.go:331` and `eventcheck/epochcheck/epoch_check.go:127`,
VinuChain @183d158). The EVM also enforces it on `CREATE` and `CREATE2`
(`gasCreateEip3860` and `gasCreate2Eip3860` in `core/vm/gas_table.go`, go-vinu
v1.20.26-quota, enabled with Shanghai in `core/vm/jump_table.go:84`). This
matters most for the factory: its creation code carries its own runtime,
which embeds the sale, vesting and token creation code, and also the
vault's creation code, which its constructor deploys. `LP-CONTRACT` adds a
CI check on two things. First, every deployable artifact's creation code,
with its ABI-encoded constructor arguments appended, is at most 49,152
bytes. Second, so is each init code a contract deploys itself: the sale,
vesting and token creation code, with their arguments at the costliest
corner.

Every transaction must also fit VinuChain's gas rules (section 3): one
transaction's gas **limit** can't exceed `MaxEventGas − EventGas`
(10,000,000), less the event's own payload gas: parents beyond the free
ones, extra data, block votes, an epoch vote and misbehaviour proofs
(`CalcGasPowerUsed`, `eventcheck/epochcheck/epoch_check.go`). With the most
parents and extra data that's 9,980,000. With live rules, the most block
votes (64, `basiccheck.MaxBlockVotesPerEvent`) and an epoch vote cost
`1,024 + 64 × 512 + 1,536 = 35,328` more, leaving 9,944,672. Each
misbehaviour proof costs 71,536, so a 9,000,000 limit still fits beside 13
of them. `createLaunch`,
`graduate()` and the factory's deployment must each run within a gas limit
of **9,000,000**, measured in the fork tests at the parameter corners that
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
  at `createLaunch`, and the launch's `LaunchSale` stores both until
  graduation. This blocks Unicode homoglyph look-alikes, such as a USDT
  spelled with a Cyrillic letter. It can't stop an ASCII copy of a real
  symbol. Section 9 covers that.

### 4.2 `LaunchFactory`

- `createLaunch(params)`: permissionless while not paused. It checks every
  bound in section 5.1 before deploying anything, except the comparisons
  of recipients with the new sale's and vesting's addresses, which step 4
  makes after deploying them (a match reverts the whole call). None of
  them depends on the token's address, which doesn't exist yet. Then, in
  this order, all in one transaction:
  1. assigns the next `launchId`;
  2. requires `VinuSwapFactory.owner() == controller` and
     `Controller.defaultTickSpacing(factory, 10000) == 200`, and records
     `feeManager = Controller.defaultFeeManager(factory)`, which must be
     non-zero. This snapshot is what buyers see, and graduation requires it
     unchanged (section 5.3);
  3. deploys the `LaunchVesting` if `T > 0`;
  4. deploys the `LaunchSale`, passing it the parameters, the vesting
     address and the fee-manager snapshot, then requires that none of
     `proceedsRecipient`, `feeRecipient`, a timed `lpBeneficiary` and
     (when `T > 0`) `teamBeneficiary` equals the new sale's or the new
     vesting's address: a self-transfer succeeds (WVC, ERC-20s and
     ERC-721 all allow it), so a contract paying itself would record a
     payout or release while the balance stays inside it. The addresses
     are only known here (CREATE), so the check runs after deployment and
     a match reverts the whole call;
  5. records `launchId → (sale, vesting)`;
  6. emits `LaunchCreated(launchId, sale, vesting, creator, feeManager, params)`.

  No token exists after this call.
- `deployToken(launchId) → token`: callable only by that launch's
  `LaunchSale`, once, during its `graduate()`. It reads `name`, `symbol` and
  `totalSupply` from the calling sale. These go into the CREATE2 init code,
  with the sale as the mint recipient. It picks the token's address as
  section 5.5 says, deploys the `LaunchToken` there (whole supply minted to
  the sale), records `token → launchId`, and emits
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
accounting, so tokens or WVC that someone sends it directly don't change any
outcome. It reads its own `balanceOf` only to measure the change across a
single call (the mint, below), which a donation can't affect.

Every external state-changing entry point (`commit`, `graduate`, `claim`,
`refund`) is `nonReentrant` and follows checks-effects-interactions.
Graduation never swaps: it creates a new pool and mints into it through NPM.
So `LaunchSale` implements no pool callback (`uniswapV3SwapCallback`,
`uniswapV3MintCallback`) at all.

**Money in and out.** These transitions are exact:

- **`commit(amount)`** is `payable`. With `msg.value > 0` it requires
  `msg.value == amount` and wraps it with `WVC.deposit`. With
  `msg.value == 0` it pulls `amount` WVC with `transferFrom`, and requires
  the call to succeed. Only then does it credit the commitment. `amount`
  must be at least the 0.001 WVC minimum.
- **`claim()` and `refund()`** each mark the buyer as settled before
  transferring, and revert on a second call.
- **The mint.** NPM's `pay` (`PeripheryPayments.sol:52–67`) pays WVC from
  NPM's own native balance, if it holds enough, instead of pulling from the
  sale. So graduation measures the WVC the mint actually took as the
  change in the sale's own WVC balance across the `mint` call (a change
  within one call, which a donation can't skew). It then sets both NPM
  approvals back to zero. The WVC not taken, `Q` minus that change, goes to
  `proceedsRecipient` with the proceeds (section 5.3, step 6). Tokens are
  handled the same way.

Buyer payouts, token claims and WVC refunds, are pull-based (the contract
never sends native VC). Graduation itself makes a fixed number of transfers:
the proceeds and the WVC the mint didn't take to `proceedsRecipient`, the
leftovers to the dead address and `T` to the vesting. So there are no
unbounded loops.

### 4.4 `LaunchLpVault`

- NPM's `mint` uses `_mint`, not `_safeMint`
  (`NonfungiblePositionManager.sol:172`), so the vault gets no
  `onERC721Received` callback when graduation mints to it. Registration is an
  explicit call instead: `register(tokenId, …)`. It is callable only by a
  `LaunchSale` that the factory deployed, once per launch. It checks:
  - `NPM.ownerOf(tokenId) == vault`;
  - the position's `token0`, `token1` and `fee` match the calling sale's
    recorded `token()` and WVC (sorted) and fee 10000, and the pool is the
    sale's recorded `pool()`;
  - its ticks are the full range;
  - the `tokenId` isn't registered yet.

  The vault's `onERC721Received` reverts, so it refuses NFTs sent with
  `safeTransferFrom`. An NFT pushed in with a plain `transferFrom` is
  unregistered, and the vault can't move it.
- For each registered `tokenId` it keeps a permanent record. It is never
  deleted, so pages can show lock history after the NFT has left the vault.
  The record holds:
  - the launch (its `LaunchSale`) and that launch's `LaunchVesting`
    (zero when `T = 0`), read from the factory's registry at
    `register`;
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
  `feeRecipient`, only while the position isn't released, and the new value
  must be non-zero and none of the vault itself, the position's own
  launch's `LaunchSale` and `LaunchVesting` (both in its record) and
  that launch's pool (the sale's recorded `pool()`, which `register`
  checked), so a payout can't be a self-transfer. The pool is the actual
  payer: NPM forwards `recipient` to the pool's `collect`
  (`NonfungiblePositionManager.sol:402–412`), which reduces the fees
  owed and then transfers from its own balance
  (`VinuSwapPool.sol:507–514`), so fees "paid" to the pool itself would
  leave the position's entitlement and stay in the pool. The initial
  `feeRecipient` can't be the pool: it is fixed at `createLaunch`, before
  the token, and so the pool, has an address (the candidates depend on
  the hash of the block before graduation, section 5.5), so `register`
  needs no such check and graduation can't be blocked by one.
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
| `totalSupply` | fixed supply, 18 decimals | any value from 10^24 to 10^33 token-wei (10^6 to 10^15 tokens; it needn't be a whole number of tokens) |
| `saleTokens` (`S`) | tokens sold in the sale | > 0; no separate floor, because the `T` bound below confines it (see the note after this table) |
| `hardCap` (`H`) | WVC raised if fully subscribed | 1 WVC to 10^9 WVC; sets the sale price `P = H / S` |
| `softCap` | minimum raise for success | 20%–100% of `H` |
| `lpQuoteBps` | share of the raise paired into the Launch LP | 5,000–10,000 (50–100%) |
| `teamTokens` (`T`) | vested team allocation | derived: `T = totalSupply − S − S·lpQuoteBps/10⁴`; must be 0–20% of `totalSupply` |
| `teamBeneficiary`, `cliff`, `vestingDuration` | vesting | when `T > 0`: beneficiary non-zero, not the `LaunchLpVault` (the vault can't move ERC-20s) and not the launch's own sale or vesting (section 4.2, `createLaunch` step 4), `cliff` ≥ 90 days, `vestingDuration` ≥ 365 days and ≤ 4 years, `cliff < vestingDuration` |
| `startTime`, `endTime` | commit window | `startTime` ≥ creation + 1 hour and ≤ creation + 30 days; `endTime − startTime` from 1 to 14 days |
| `lpLock` | `PERMANENT` (default) or `TIMED(lockDuration)` | timed: `lockDuration` from 365 days to 10 years, so `graduationTime + lockDuration` can't overflow or reach the permanent sentinel `type(uint256).max` |
| `lpBeneficiary` | receives a timed Launch LP NFT on release | non-zero, not the `LaunchLpVault` and not the launch's own sale or vesting when timed (section 4.2, `createLaunch` step 4; an NFT "released" to the vault itself would stay there, marked released, with fee collection off and no way out: ERC-721 allows a self-transfer) |
| `feeRecipient` | receives the Launch LP's trading fees | non-zero, not the `LaunchLpVault` (the vault can't move ERC-20s, so fees sent to it would be stuck) and not the launch's own sale or vesting (section 4.2, `createLaunch` step 4); `setFeeRecipient` also refuses the launch's pool (section 4.4) |
| `proceedsRecipient` | receives the raise not paired into the LP | non-zero, not the `LaunchLpVault` and not the launch's own sale or vesting (as for `feeRecipient`) |

Fixed in v1: the quote token is **WVC**, the pool fee is **10,000 (1%)**,
the Launch LP is **full range**, the graduation window is **7 days** after
`endTime`, and the minimum commit is **0.001 WVC** (10^15 wei) per
`commit` call.

A full-range position is `[−887200, 887200]`. That's the widest range
usable at tick spacing 200: TickMath allows ±887272, rounded inward to a
multiple of 200. It goes out of range only at prices beyond those ticks,
which are extremes far outside any realistic launch price.

The `T` bound is the only check on `S`. With `q = lpQuoteBps / 10⁴`,
`0 ≤ T ≤ 20%` of `totalSupply`, with `T = totalSupply − S − floor(S·q)`
(integers), means exactly `0.8 · totalSupply ≤ S + floor(S·q) ≤ totalSupply`,
which is `S · (1 + q)` between 80% and 100% of `totalSupply` up to rounding.
So `S` is about 53.3%–66.7% of `totalSupply` at `q = 0.5`, and 40%–50% at
`q = 1`. Rounding can put `S · (1 + q)` just above the total: at
`totalSupply = 10²⁴`, `q = 0.5`, `S = 666666666666666666666667` (the
largest valid `S` there, `floor((2 · totalSupply + 1) / 3)`, section 5.3's
vectors) gives `3S = 2 · totalSupply + 1`, yet
`S + floor(S/2) = totalSupply` and `T = 0`. Across all valid `lpQuoteBps`, `S` is never below 40%
of `totalSupply`, and the sale plus the LP allocation **reserve** at least
80% of it.

That reservation isn't the final distribution. When the sale raises less
than `H`, unsold tokens and the unpaired LP allocation are burned
(section 5.3), so the team's share of the supply that isn't burned is
`T / (T + sold + tokens in the Launch LP)`. In the worst case (`T` = 20%,
`q = 1`, raised = `softCap` = 20% of `H`), buyers get 8% of the supply,
the Launch LP 8%, and the team 20%: about 56% of what isn't burned. The
sale page shows this share before anyone commits (section 8).

The derived `teamTokens` keeps the books exact. The sale reserves
`S·lpQuoteBps/10⁴` tokens for the Launch LP. If the sale fills, the LP
pairs `L = Q·S/H` of them with `Q = H·lpQuoteBps/10⁴` WVC at `P`, both
rounded down (section 5.3, step 1), so `L` can fall short of the
reserve and the rest of the reserve is burned with the leftovers
(step 6). For example, `S = 6 · 10²³`, `H = 10¹⁸ + 1`,
`totalSupply = 10²⁴` and 5,000 bps give `Q = 5 · 10¹⁷` and
`L = 3 · 10²³ − 300,000`, 300,000 token-wei below `S/2` before the
mint's own rounding.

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
  `maxLiquidityPerTick` (about 3.8 · 10^34). At the other extreme, take
  the smallest LP quote (0.1 WVC: `R = softCap` = 0.2 WVC at `lpQuoteBps`
  5,000) together with the highest price (2,500, which in fact needs
  `H` = 10^9 WVC). Even then the LP gets at least 4 · 10^13 token-wei, so
  both amounts are above zero. This is a conservative bound; section 10
  lists the real corners. So the Launch LP can always be minted in a new
  pool.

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

**Time boundaries.** Every window is half-open. `t` is `block.timestamp`.

- Created: `t < startTime`.
- Open: `startTime ≤ t < endTime`. `commit` reverts at `t ≥ endTime`.
- The graduation window: `endTime ≤ t < endTime + 7 days`, with
  `C ≥ softCap`. `graduate()` reverts outside it.
- Failed: `C < softCap` and `t ≥ endTime`; or not graduated and
  `t ≥ endTime + 7 days`.
- Graduated: from the `graduate()` transaction on, whatever `t` is.

So `commit` and `graduate()` can never both succeed at the same timestamp,
and `C` is final before graduation reads it. Tests cover each boundary
second: `startTime − 1`, `startTime`, `endTime − 1`, `endTime`,
`endTime + 7 days − 1` and `endTime + 7 days`.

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
- the parameter corners of section 5.1, as exact integers (wei):

  | Corner | `totalSupply` | `lpQuoteBps` | `S` | `T` | `H` |
  |---|---|---|---|---|---|
  | highest price (`P` = 2,500) | 10^24 | 10,000 | 4 · 10^23 | 2 · 10^23 | 10^27 |
  | lowest price (`P` ≈ 1.5 · 10⁻¹⁵) | 10^33 | 5,000 | 666666666666666666666666666666667 | 0 | 10^18 |
  | largest `S·H` | 10^33 | 5,000 | 666666666666666666666666666666667 | 0 | 10^27 |
  | smallest raise, small supply | 10^24 | 5,000 | 533333333333333333333334 | 199999999999999999999999 | 10^18, raised = `softCap` = 2 · 10^17 |
  | smallest raise, large supply | 10^33 | 5,000 | 666666666666666666666666666666667 | 0 | 10^18, raised = `softCap` = 2 · 10^17 |

  At `lpQuoteBps` 5,000 the largest valid `S` is
  `floor((2 · totalSupply + 1) / 3)`. With
  `T = totalSupply − S − floor(S / 2)`, that gives `T = 0` when
  `totalSupply mod 3` is 0 or 1, as for both supplies in the table (10^24
  and 10^33 are ≡ 1 mod 3). When `totalSupply ≡ 2 mod 3`, for example
  1,000,001 · 10^18, the smallest `T` is 1 token-wei, and one more unit of
  `S` makes `T` negative. The bounds tests cover all three residues.
- an odd cap: `totalSupply = 10^24`, `lpQuoteBps` 5,000,
  `S = 6 · 10^23`, `T = 10^23`, `H = 10^18 + 1`, raised = `H`: `Q`
  = 5 · 10^17 and `L` = 299999999999999999700000, 300,000 token-wei
  below the reserve's `S/2` before mint rounding, with the shortfall
  burned in step 6.

It also runs at least one fork launch with the launch token in each order.

`graduate()` runs in one transaction. If any step fails, the whole call
reverts, and anyone can call it again. The launch becomes `Failed` only once
the graduation window closes, so funds can never be stuck.

0. **Checks.** The state is `Ended` with `C ≥ softCap`, before
   `endTime + 7 days`. `VinuSwapFactory.owner() == controller`,
   `Controller.defaultTickSpacing(factory, 10000) == 200`, and
   `Controller.defaultFeeManager(factory)` still equals the launch's
   snapshot (section 4.2). These are checked when `graduate()` runs, not
   watched in between. While either default differs from the snapshot,
   graduation reverts. If the Controller owner restores both within the
   window, graduation works again. If either still differs when the window
   closes, the launch fails and refunds (section 7).
1. **Amounts** (integer arithmetic, rounding down):
   - raised `R` (section 5.2);
   - LP quote `Q = R · lpQuoteBps / 10⁴`;
   - proceeds `R − Q`;
   - sold tokens `sold = R · S / H` (at least `Σ tokens` over all buyers);
   - LP tokens `L = Q · S / H`, which pairs with `Q` at `P`.
2. **Token.** Call `factory.deployToken(launchId)` (sections 4.2 and 5.5).
   The whole supply is minted to `LaunchSale`. Record `token` in
   `LaunchSale` at once.
3. **Pool.** Call
   `Controller.createStandardPool(factory, token, WVC, 10000, sqrtPriceX96(P))`.
   The pool is new, so this creates and initialises it at exactly `P`, with
   no liquidity in it. Check that `pool.tickSpacing() == 200`,
   `pool.feeManager()` equals the snapshot, and `slot0().sqrtPriceX96`
   equals the target. Record `pool` in `LaunchSale`. `register` (step 5)
   checks the NFT against these records.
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

   The WVC the mint didn't take (measured as section 4.3 says) goes to
   `proceedsRecipient`, along with the proceeds `R − Q`. The pool is new and
   at exactly `P`, so this remainder is only the full-range edge effect plus
   rounding: less than `Q · 2⁻³¹` plus 2 wei. The one exception is NPM
   paying part of the mint from its own native balance, which can only add
   to the remainder. Nobody can make the sale pay more than `Q` into the
   pool.
7. **Vesting.** If `T > 0`, transfer `T` to `LaunchVesting`, then call its
   `start(token)` (section 4.5).
8. **Finish.** Record the `tokenId` and the graduation time (public getters
   `token()`, `pool()`, `lpTokenId()` and `graduatedAt()`). `graduatedAt` is
   set last, and `claim()` requires it to be set. So claims open only after
   the lock, the leftovers and the vesting have all succeeded. Emit `Graduated(launchId, token, pool, tokenId, liquidity, unlockTime, sqrtPriceX96)`.
   Claims open in the same block.

### 5.4 Anti-sniper rules (summary)

| Rule | How it is enforced |
|---|---|
| Being first in the sale gives no advantage | Fixed price `P` with pro-rata fills when oversubscribed (section 5.2) |
| The rules are public before anyone buys | `startTime` ≥ creation + 1 hour, and every parameter is immutable from `createLaunch` |
| No secondary market before graduation | The token doesn't exist until graduation. Buyers hold claims, not tokens, so nobody can sell, transfer or LP it early |
| Graduation's pool is never one someone created or seeded early | Graduation only uses a candidate with no pool and creates that pool itself, so the Launch LP always goes into a new, empty pool (unconditional). Blocking graduation would need a pool at every candidate: one block can't hold enough pool creations, and doing it across blocks needs the ordering property to fail, which is a deployment gate (section 5.5) |
| No thin-liquidity window at launch | Graduation deploys the token, creates the pool, mints the Launch LP and locks it in one transaction |
| The pool opens at exactly the sale price | The pool is always new, created at `P` with only the Launch LP in it (section 5.3) |
| No hidden trading rules | The token has no taxes, limits or blacklist (section 4.1) |

**Residual risk.** The first trades after graduation are an ordinary AMM
race, the same as after a LaunchLab migration or a CCA pool seeding. The spec
limits it: the pool opens at exactly `P`, with 50–100% of the raise as locked
full-range liquidity. F-LAUNCH shows how oversubscribed the sale was before
the pool opens.

### 5.5 Why graduation always gets a fresh pool, and what it takes to block it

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

**Safety doesn't depend on timing.** Graduation only ever uses a candidate
that has no pool. It creates that pool itself, at exactly `P`, in the same
transaction, then mints into it. So the Launch LP always goes into a new
pool with nothing else in it. There's no price to correct, no swap and no
swap callback, whatever anyone did before. Only the factory can deploy at a
candidate address: a CREATE2 address belongs to its deployer, and the salt
includes `launchId`, so no two launches collide. This holds however the
chain orders transactions. What timing affects is only whether a free
candidate exists, which is liveness.

**Liveness: someone would have to take all five candidates.** Two facts
make that impossible within one block:

- **The candidates depend on the previous block's hash.** On VinuChain
  that hash is the ID of the block's Atropos event (`evmmodule/evm.go`:
  `Hash: common.Hash(p.block.Atropos)`, at `183d158`).
  - An event's ID is a hash over its contents, including its parents. So
    no ancestor of the Atropos can contain a transaction computed from the
    Atropos's ID.
  - Block `N` holds the transactions of the events its Atropos confirms,
    and those are its ancestors. So a pool created from block `N`'s hash
    can't be in block `N`.
  - It can't be in an earlier block either **if** no earlier block's
    Atropos is created after block `N`'s Atropos. Call this the
    **ordering property**. It is an assumption, not yet proven.
    VinuChain's consensus (Lachesis,
    [lachesis-base](https://github.com/VinuChain/lachesis-base)) elects
    Atropoi frame by frame. That fixes the order in which blocks are
    decided, but not the order in which the elected events were created:
    an event's frame comes from its self-parent and the quorum of roots it
    observes ([`abft/event_processing.go:151–185`](https://github.com/VinuChain/lachesis-base/blob/v0.1.6-elemont/abft/event_processing.go#L151-L185),
    v0.1.6-elemont), so a validator can create a lower-frame root after a
    higher-frame root exists.
  - **Deployment gate.** Before deployment, the audit (section 12) must
    establish the ordering property against lachesis-base v0.1.6-elemont,
    or show exactly when it fails. If it can't be established, this spec is
    amended in a reviewed change before deployment. The amendment states
    that liveness is conditional, and the sale page discloses it. Safety
    and the refund guarantee don't depend on the property.
  - Events are gossiped before they're elected, so someone can see a
    *likely* Atropos ID early. Given the ordering property, that doesn't
    change the argument: a transaction computed from block `N`'s hash can
    only land in block `N + 1` or later, which is where a graduation using
    that hash runs.

  So, given the ordering property, a pool for a candidate can only come
  from the **same block** as the graduation.
- **One block can't take all five.** A block holds at most 20,500,000 gas.
  The node counts every transaction's gas *limit* against that, and it
  drops events past the limit (section 3). Each pool costs at least
  4,431,600 gas in code deposit, so five need at least 22,158,000. One
  block therefore holds at most four new pools, and fewer next to a
  graduation, whose own pool and token use about 5–6M gas. This holds even
  for an attacker who sees the graduation in the mempool and gets every
  transaction of theirs ordered first. It also holds for the Controller
  owner's `createPool`, which deploys the same pool creation code, so its runtime has the same length. The factory
  writes `getPool` only after deploying a pool (`VinuSwapFactory.sol:46–51`
  at `11931b8`; the T5 fork tests run against the live factory), so there's
  no cheaper way to make `getPool` non-zero.

**If every candidate is taken anyway**, `graduate()` reverts. Anyone can
retry in a later block, with five new candidates. Each retry is independent,
so an attacker would need to win every block until the window closes. That
needs either a change to the chain's rules (section 6's preflight checks
them before deployment), or a failure of the ordering property above.
Either way, the outcome is liveness only: after `endTime + 7 days` the
launch is `Failed`, and every buyer refunds in full. Pausing the factory
doesn't help sales already running; they graduate or refund as above
(threat T21).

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
second compiler in its PR. The tests are the same either way. Two steps
protect only against a recipient that can't or doesn't accept: a wrong
address nobody controls never accepts, so ownership isn't lost and a wrong
constructor `pendingOwner_` of that kind costs only a redeploy (the factory
never leaves the paused state, so it never holds funds). A wrong address
someone controls can accept and then unpause. So the sequence below checks
`pendingOwner() == VinuSafe` right after deployment (step 1) and before
anything relies on the factory, VinuSafe validates any later
`transferOwnership` target the same way, and a factory failing the check
is abandoned: it is never recorded in
`docs/deployments/vinuchain-207.json`, so F-LAUNCH never compiles it in or
shows its launches.

**Paused by default.** The factory deploys paused, and only the owner can
unpause it. There is no owner until the constructor's `pendingOwner_`
accepts. So the deployer key never runs a live launchpad provided that
input is VinuSafe, which step 1 below verifies (`pendingOwner() == VinuSafe`)
before anything relies on the factory: the contract alone can't tell VinuSafe
from a deployer-controlled address passed by mistake, and a factory failing
the check is never recorded.

**Sequence** (BE#49 runs it; BE#32 rehearses it on a chain-207 fork):

| # | Who | Action | Check afterwards |
|---|---|---|---|
| 0 | anyone | Preflight reads. **VinuSafe:** `VERSION() == "1.4.1"`, `getThreshold() == 2`, `getOwners()` equal to the three owners recorded in the rehearsal, singleton (storage slot 0) equal to the one in section 3, `getModulesPaginated(0x1, 10)` empty, and the guard slot zero. **VinuSwap:** `VinuSwapFactory.owner() == controller`, `Controller.defaultFeeManager(factory) != 0`, `Controller.defaultTickSpacing(factory, 10000) == 200`, `NPM.factory() == factory`, `NPM.WETH9() == WVC`. **Chain:** from `vc_getRules`, `MaxBlockGas` < 5 × 200 × the runtime size of a live VinuSwap pool (22,158 bytes today, so 22,158,000; section 5.5), with a fresh-pair `eth_estimateGas` of `createStandardPool(…, 10000, …)` as corroboration; and `MaxEventGas − EventGas − (MaxParents − MaxFreeParents) × ParentGas − MaxExtraData × ExtraDataGas − (BlockVotesBaseGas + 64 × BlockVoteGas + EpochVoteGas)` > 9,000,000 (9,944,672 today); and `MaxBlockGas ≥ MaxEventGas` (20,500,000 ≥ 10,028,000 today), so an event that carries a 9,000,000 transaction always fits in a block. **Ordering property:** the audit (#33) has established section 5.5's ordering property, or the reviewed amendment that makes liveness conditional is merged; the step records a link to that result | all hold, or stop |
| 1 | deployer | Deploy `LaunchFactory(controller, factory, npm, wvc, pendingOwner_ = VinuSafe)` from the audited commit | `owner() == 0`, `pendingOwner() == VinuSafe`, `paused() == true`, `vault() != 0`; runtime bytecode matches the audited build (immutables accounted for) |
| 2a | anyone | Run the acceptance-file validation script. It doesn't trust the file: it rebuilds the transaction from independent inputs, with `to` = the `LaunchFactory` address from step 1's deployment receipt, `value` 0, operation `CALL`, all gas and refund fields 0, and `data` = exactly `0x79ba5097` (`acceptOwnership()`, no arguments). It computes VinuSafe's `getTransactionHash(…)` at the **current** `nonce()`, and rejects the file if its `to`, `data`, operation or hash differ in any way. Each signing owner checks that hash on their signer's screen. Then an `eth_call` of `acceptOwnership()` **from VinuSafe** must succeed | passes, or stop |
| 2b | VinuSafe | Execute `acceptOwnership()` from the acceptance file, as its own Safe transaction: owner 1 `approveHash`, owner 2 executes | receipt has `ExecutionSuccess`; `owner() == VinuSafe`; `pendingOwner() == 0`; `paused() == true`; no `LaunchCreated` event exists |
| 3a | anyone | Run the unpause-file validation script: the same independent rebuild and check, with `data` = exactly `0x3f4ba83a` (`unpause()`), at the new nonce. Then an `eth_call` of `unpause()` from VinuSafe must succeed. This is only possible after step 2b. Repeat step 0's VinuSwap and chain reads | passes, or stop |
| 3b | VinuSafe | Execute `unpause()` from the unpause file, as a second, separate Safe transaction (no MultiSend batching) | receipt has `ExecutionSuccess`; `paused() == false` |
| 3c | agents | Record the `LaunchFactory` and its `LaunchLpVault` in `docs/deployments/vinuchain-207.json`, merged to this repository's `main` before any registry entry, then, if F-LAUNCH (FE#147) is already in production, a production frontend redeploy so the build compiles it in. F-LAUNCH ships after Lists#119 and #50 (its GitHub dependencies), so for the first factory it isn't in production yet and its first production build reads the record instead; this step never waits for F-LAUNCH. Entries are append-only: a replaced factory keeps its entry (section 8's restore relies on the record holding every factory ever listed) | the recorded addresses equal step 1's deployment receipt (`LaunchFactory`) and its `vault()` read; the record's tests pass on `main`; when F-LAUNCH is in production, the production frontend build made after the merge lists the factory |
| 4 | agents | Source verification (#50) and registry entry (Lists#119), only for a factory already recorded in step 3c | as those tickets define |

BE#32 delivers both Safe transaction files and their validation scripts.
Each file is parameterised by the deployed address. It gives `to`, the
calldata, the nonce rule and the expected Safe transaction hash. The
scripts' tests include a tampered file (another `to`, other calldata, or a
`DELEGATECALL`) whose hash was recomputed to match, and the script must
reject it. The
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
contracts, so the launch pages must disclose them. The owners of the
Controller and of OverridableFeeManager are the Deployer EOA today, and
VinuSafe after [BE#20](https://github.com/VinuChain/VinuSwap-Backend/issues/20).
Who controls any other fee manager a launch snapshots is unknown until a
reviewed change to this spec describes it.

| Holder | Power over a launch pool | Effect |
|---|---|---|
| OverridableFeeManager owner (when it is the launch's snapshot) | `setFeeManagerOverride(pool, …)` / `setDefaultFeeManager` | can only **lower** the swap fee (`actualFee <= fee`), down to zero LP fee revenue, or halt swaps after graduation with a reverting manager. Graduation itself makes no swap, so it isn't affected. It can't take LP funds ([OWNERSHIP.md](../OWNERSHIP.md)) |
| Whoever controls another fee manager | whatever that contract allows | A launch snapshots whatever non-zero default is set at `createLaunch` (section 4.2), so a later launch can use a manager other than OverridableFeeManager. The sale, token and launch pool pages show the launch's actual snapshot address. For OverridableFeeManager (`0xA15770c5692646667c195446996e1fE9D210374c`) they show the row above. For any other address they show "Unrecognised fee manager: its powers are unknown", with the address, until a reviewed change to this spec describes it |
| Controller owner | `setFeeProtocol(pool, …)` | takes 10–25% of the swap fees as protocol fee |
| Controller owner, or any of the Controller's share accounts | `collectProtocolFees(pool, …)` (`Controller.sol:210–262`) | moves the protocol fee already accrued (only after `setFeeProtocol`) to the Controller's fixed share accounts. It can't touch the Launch LP's liquidity or its LP fees |
| Controller owner | `setDefaultTickSpacing(factory, 10000, x)` or `setDefaultFeeManager(factory, y)`, to **any** value that differs from the launch's snapshot (zero included) | the effect is per launch, at the moment `graduate()` runs (section 5.3, step 0). A tick spacing other than 200 blocks every launch that hasn't graduated. A fee-manager change blocks each launch whose snapshot differs from the new default. A launch created after the change snapshots the new, non-zero manager, so it can graduate while earlier launches can't. If the owner restores a launch's snapshot values within its window, that launch can graduate again. If not, it fails and refunds after its window (section 5.2) |
| Controller owner | `transferFactoryOwnership` | detaches the factory, so `createStandardPool` reverts. That blocks every launch that hasn't graduated, whatever its snapshot, and makes `createLaunch` revert (section 4.2, step 2). Pools check the factory's current owner (`onlyFactoryOwner`, `VinuSwapPool.sol:116–119, 801, 812–816`), so the new owner also gains `setFeeProtocol` (10–25% of swap fees) and `collectProtocol`, which pays accrued protocol fees to any recipient it chooses, on every graduated launch pool. The Launch LP's liquidity and its already-accrued LP fees stay out of reach. Later swaps credit LPs the swap fee minus the protocol share (`VinuSwapPool.sol:691–700`). A blocked launch can graduate again only if the factory's new owner hands ownership back to the Controller within its window. If not, it fails and refunds after its window |
| Controller owner | `createPool(…)` with any parameters | can't make graduation use a pool it created: graduation only uses a candidate with no pool and creates that pool itself (unconditional). It can't block graduation within one block, because it is subject to the same one-block limit as anyone. Across blocks that holds only if section 5.5's ordering property does (unproven; a deployment gate). If not, the effect is liveness only: the launch refunds (T21) |

## 8. Launch-token page and swap policy

This section defines how a launch token becomes eligible for a token page,
and what VinuSwap-Frontend shows for it and for its pool. **F-LOCKS'**
([#132](https://github.com/VinuChain/VinuSwap-Frontend/issues/132)) rules for
verified, unknown, blacklisted and nonexistent tokens outside the launchpad
**don't change**, including when a launch read fails (see "Failure"
below).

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

An unverified launch token's pool isn't whitelisted (F-LOCKS whitelists
only pools whose two tokens are both verified), so today both its token
page and its pool page are 404s. Once a launch token is verified, its pool
with WVC enters F-LOCKS' scan like any other.

**Eligibility.** `@vinu/registry` (Lists#119) lists the audited
`LaunchFactory` addresses as an **append-only list**. A replacement factory
is added, and old entries are never removed, so earlier launch tokens keep
their status. A token is a launch token when `launchOf(token)` on any
factory in the effective factory union (below) returns a launch. The frontend reads it live over RPC, never from a
token list or from user input. The token is deployed only at graduation
(section 5.3), so every launch token belongs to a graduated launch, and
always has code and a pool. Its pool comes from the launch record, not the
whitelist. Its status comes from `LaunchSale` reads. Classification and
sale-page eligibility use the effective factory union (the registry
revision's list, the compiled-in list and the stored factory union, and
at the swap ticket also every factory list received in the tab;
"Which factory list" below), on every surface; only `commit` needs the current revision's
own list. If the effective factory union is empty, nothing is read
and every token follows F-LOCKS unchanged. The registry is the only
source that authorises `commit`. Every frontend build compiles in every
factory in this repository's deployment record, including one recorded
in section 6's step 3c and not yet listed, beside the registry's list
at build time, so a recorded factory stays classified on a cold
instance with MongoDB down and the registry excluding it, in any build
made after it was recorded (once F-LAUNCH is in production it
redeploys after step 3c; before that, its first production build reads
the record); a database
restore (section 8, "Policy source and freshness") also merges them
into the stored factory union. Such a factory counts for classification like any other
compiled-in factory (launch token status, the sale page served with
`commit` withheld), never for `commit`.

**Which factory list.** The server pages (token page, launch pool page
and sale page) use the union of the factory list compiled into the build
and the factory lists in the policy route's latest response (the
snapshot's list and the stored factory union), whatever their age.
The swap ticket uses a wider union: those, plus every factory list it has
received in this tab (section 8, "Policy source and freshness"). A factory
is never removed, so a stale list can only miss a newer
factory, never wrongly include one. The server pages read it on every
regeneration, and the swap ticket takes it from the same policy response
it checks before every quote and before signing, for every selected token
(section 8, "Policy source and freshness"). A factory added after a tab
opened is seen at the first check whose policy response has
`source: read` and comes from a registry read made after the listing.
While refreshes succeed, the route reuses a read for at most 15 s, so
that is the first check made more than 15 s after the listing, or sooner
if the route refreshes first. While refreshes fail, the route serves a
`fallback` snapshot read before the listing, which doesn't contain the
factory (unless this tab already received it), and the ticket still
quotes and signs on that snapshot while it is at most 60 s old. Because the route keeps its last good snapshot in
durable shared storage, a registry outage alone doesn't turn a known
launch token into "not a launch token". What an outage can miss is a
factory newer than both the build and the last stored snapshot, and not
already received by the tab: one listed after that snapshot was read, or any factory newer than the build
when nothing was ever stored (for example the first deployment) or a
cold instance can reach neither the store nor the registry. Its tokens
are treated as ordinary tokens, with F-LOCKS' flow, until a refresh
succeeds. That residual is disclosed (T17).


A launch that hasn't graduated has no token address, so it never reaches
these pages. It has a **sale page** instead (below).

**Precedence.** Evaluated on every request, highest first. The first rule
that matches decides.

1. **Nonexistent**: not an address, or no code → 404 (F-LOCKS).
2. **Blacklisted**: in the registry blacklist → F-LOCKS' blacklisted
   behaviour, whether or not it's a launch token, with nothing
   launch-specific added.
3. **Not a launch token**: no factory in the effective factory union
   ("Eligibility" above) has a `launchOf(token)` that returns a
   launch → F-LOCKS' verified, unknown and whitelisted rules, **unchanged**,
   with no launch section. That includes F-LOCKS' rule that a token with no
   whitelisted pool gets a 404.
4. **Launch token, verified in the registry** → the F-LOCKS verified page,
   plus a "Launched on VinuSwap" section with the lock, vesting and sale
   rules.
5. **Launch token, unverified** → see the table below.

| Status (precedence rule) | HTTP | `robots` | Sitemap | Cache-Control | Page content | Swap selection (picker and import) |
|---|---|---|---|---|---|---|
| Launch token, unverified (5) | 200 | `noindex` | excluded | today's token-page value | The symbol, labelled **"Unverified launch token"**, next to the address. The launch status. The Launch LP lock (below). Team vesting: amount, cliff, end and released so far, and the team's share of the supply that isn't burned (section 5.1); when `T = 0`, "No team allocation", and no vesting reads. The sale rules: price, raised, oversubscription ratio, start and end. The pool link (to the launch pool page below). Inherited powers (section 7). A **collision warning** if the symbol matches a verified registry symbol ("This is not the verified USDT"). JSON-LD and meta as on the verified page | Not in the default token list, and not found by name or symbol search. It appears in the picker only when the trader pastes its exact address (import-by-address), or when it arrives preselected through the token page's swap link or URL parameters. Either way, before the **first quote is requested**, the picker or ticket shows the launch status and a pre-buy warning (lock, vesting and sale rules, plus any collision warning). No quote is fetched until the trader acknowledges it. The acknowledgement is kept in `sessionStorage` under the key `launch-ack:207:<token address, lowercase>`, together with the lock state it was given for: `LOCKED`, `EXPIRED` (`now ≥ unlockTime` but not yet released) or `RELEASED`, plus `unlockTime`. `sessionStorage` lasts for the tab's page session: it survives reloads, and ends when the tab closes. See "Swap route" below for when it's checked again. Only unverified launch tokens need this acknowledgement |
| Launch token, verified (4) | as F-LOCKS verified | as F-LOCKS | as F-LOCKS | as F-LOCKS | F-LOCKS verified page plus the launch section | Normal selection, as F-LOCKS verified |
| Blacklisted, launch or not (2) | as F-LOCKS blacklisted | `noindex` | excluded | as F-LOCKS | F-LOCKS blacklisted page only | F-LOCKS blacklisted behaviour |
| Not a launch token (3) | F-LOCKS, unchanged | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS, including today's import warning |

**Sale page.** F-LAUNCH serves one page per launch, before and after
graduation, keyed by **factory address and launch ID** together. The
registry lists several factories, and each numbers its own launches, so a
launch ID alone is ambiguous. Routing, indexing and lookups all use the
pair.

The factory address comes from the URL, so the page checks it before
anything else. It never serves a factory outside the effective factory
union (the revision's list, the stored factory union and the
compiled-in list):

- a successful registry read, and the factory is in none of the
  revision's list, the stored factory union or the compiled-in list →
  **404**;
- a launch ID with no sale (`saleOf(launchId)` is zero) → **404**,
  checked after the factory is found eligible and before any 200 below;
- a successful registry read, and the factory is only in the stored
  factory union or the compiled-in list (for example a factory from an
  abandoned commit) → **200 `no-store`**, following the sale-state table
  below with `commit` withheld (`graduate()`, `claim()` and `refund()`
  offered where the table offers them);
- the registry read fails: the factory list is append-only, so a factory
  in the union above (the list compiled into the build, the policy
  route's last good snapshot of any age, or its stored factory union) is
  still in the effective factory union. The page is served
  (`no-store`) with `commit` withheld until a policy response with
  `source: read` (a fresh registry read)
  succeeds; `graduate()`, `claim()` and `refund()` stay offered, because
  they send no new funds. A graduated launch's label and swap link follow
  the server pages' rule (section 8, "Policy source and freshness"): a
  `fallback` snapshot up to 60 s old still gives them. Only when the
  policy read fails (no valid response, or older than 60 s) does it show
  "status couldn't be checked" in place of the label and no swap link,
  unless the compiled-in blacklist already has the token, which then
  shows the blacklisted label. If the factory is in none of these lists
  → **503 `no-store`**.

The commit flow repeats the factory check against a fresh registry read
right before it asks the wallet to sign. `commit` needs the factory in
the revision's own factory list of a `source: read` response, never only
in the stored factory union or the compiled-in list: the union keeps
factories from abandoned commits after a rewrite, and a build made from
an abandoned commit can contain a factory the current revision doesn't
list. Those lists still serve the page,
`claim()`, `refund()`, `graduate()` and launch-token classification. It
sends WVC only to `saleOf(launchId)` of a factory listed that way.

| Sale state (section 5.2) | HTTP | `robots`, sitemap | Cache-Control | Label | Action offered |
|---|---|---|---|---|---|
| Created | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | none; the start time is shown |
| Open | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | `commit`, after the pre-commit acknowledgement |
| Graduation window | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | `graduate()` |
| Failed | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | `refund()`, for a buyer with a commitment |
| Graduated | 200 | `noindex`, excluded | `no-store` | from the token's precedence rule: rule 4's verified label, rule 2's blacklisted label, or rule 5's "Unverified launch token" | `claim()`, for a buyer with something to claim. A link to the token page and the swap, except when the token is blacklisted. `claim()` stays reachable for a blacklisted token |

The page is `no-store` because the amount raised and the state change by
the second. Before `commit` is offered, the sale page shows:

- the label **"Unverified launch"**. A launch has no token address before
  graduation, so it can't be registry-verified;
- a **collision warning** if the planned symbol matches a verified registry
  symbol;
- `noindex`, and no sitemap entry;
- the sale rules: price, hard and soft cap, window, and the amount raised
  so far with the oversubscription ratio;
- the planned Launch LP lock (permanent, or the timed duration and
  `lpBeneficiary`), and the planned vesting (amount, cliff, duration);
- the team's share of the supply that isn't burned, both if the sale fills
  and if it raises only `softCap` (section 5.1);
- the inherited powers (section 7), including that a change to the
  Controller's defaults blocks graduation while it lasts, and makes the
  launch fail and refund if it lasts until the graduation window closes.

The buyer must acknowledge a pre-commit warning before the first `commit`.
It's stored like the token acknowledgement, under
`launch-sale-ack:207:<factory, lowercase>:<launchId>`. If any sale read
fails, the page returns **503 `no-store`** and shows no commit button. The
commit flow reads the launch's state again right before it asks the wallet
to sign.

**Launch pool page.** `/pools/<pool>` is served for a pool outside the
whitelist only when it's a **launch pool**. That means one of its two
tokens is a launch token (precedence rule 4 or 5), and the pool equals that
launch's recorded pool (`LaunchSale.pool()`). Other pools of a launch
token, such as one someone creates later at another fee, follow F-LOCKS
like any other pool. A launch pool page has:

- HTTP 200 and the pool page's usual content;
- no override of F-LOCKS' pool-address blacklist (`poolBlacklist`,
  `src/config.ts:251–254`, applied in `src/common/dynamicPools.ts:86`).
  That check comes first, needs no launch read, and always wins: a listed
  launch pool gets F-LOCKS' 404, even when both its tokens are verified and
  even when a launch read or `pool()` fails, and the swap route never uses
  it. The token page omits its pool link for a listed pool;
- the launch token's label ("Unverified launch token" when unverified) and
  the Launch LP lock section;
- the same `robots`, sitemap and Cache-Control as the launch token's row
  above;
- the blacklist rule: if either token is blacklisted, F-LOCKS' blacklisted
  behaviour applies.

F-LAUNCH tests that the token page's pool link returns 200 for an eligible
launch pool, and that no link is shown for a pool on the pool-address
blacklist.

**Launch LP lock display.** Read `LaunchLpVault.recordOf(lpTokenIdOf(launch))`
first. It's a permanent record (section 4.4).

- **Not released, lock running:** the vault still holds the NFT, and it
  can't be burned while there. So read `NPM.positions(tokenId)`: liquidity,
  and `lockedUntil` as the 11th field. Show the amount and `unlockTime`, or
  "permanent". If this read fails, it follows "A launch token's own reads
  fail" under "Failure" below (503 for an unverified launch token; for a
  verified one, the verified page without the launch section when F-LOCKS'
  scan contains it, otherwise 503), never "no lock".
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

**Failure.**

- **The `launchOf` read fails, or the effective factory union is
  empty.** Then
  nobody can tell whether the token is a launch token. The token page, the
  pool page and the swap ticket give exactly F-LOCKS' output, with nothing
  launch-specific. F-LOCKS decides from the registry alone, whatever the
  token's launch history: a registry-verified token gets its verified page
  when a whitelisted pool contains it, and F-LOCKS' 404 when none does,
  a blacklisted token its blacklisted behaviour, and any other token its
  unknown-token output (its own warnings, its import flow, or a 404 when no
  whitelisted pool contains the token). F-LOCKS never presents a token the
  registry hasn't verified as verified, so this can't show an unverified
  launch token as safe. Its 404 isn't cached either: a
  `getServerSideProps` response that sets no `Cache-Control` gets
  `private, no-cache, no-store, max-age=0, must-revalidate` from Next.js
  (`next` 16.4.5: `server/render.js` sets `revalidate: 0`, and
  `server/lib/cache-control.js` maps it to that header). The token page sets
  its cache header only on success (lines 243–246).
- **A positive `launchOf` is permanent.** The factory never clears
  `launchOf`. Once the swap ticket has seen a launch for a token, it keeps
  that result in `sessionStorage`, like the acknowledgement, under the key
  `launch-known:207:<factory, lowercase>:<token, lowercase>`, with the
  `launchId`. So it survives reloads and lasts until the tab closes. Only
  positive results are stored, so the stored value can only add the launch
  checks, never remove them. The token stays a launch token, whatever the
  current factory list says and even while the policy route is
  unreachable. A later `launchOf` failure then follows "A launch token's
  own reads fail" below, never F-LOCKS' output.
- **Storage unavailable.** Whenever `sessionStorage` is unavailable (it
  can throw `SecurityError` on read or write), including on the first load,
  the ticket keeps positive results and the acknowledgements
  (`launch-ack:…` and `launch-sale-ack:…`) in memory only. Nothing is
  assumed acknowledged or known after a reload, so a reload needs a fresh
  acknowledgement before the next quote or commit. The lookup rules don't
  change: a positive result from any factory, or one the ticket already
  holds in memory from this load, decides at once. Only if there's no such
  positive and a read failed does the token get F-LOCKS' output.
  So with storage denied, a reload followed by a failed `launchOf` gives an
  unverified launch token F-LOCKS' unknown-token flow, with F-LOCKS' own
  import warning but without the launch warning. That's the same residual
  as the server page's (T17), disclosed. It isn't closed by withholding the
  quote, because that would change F-LOCKS' behaviour for ordinary unknown
  tokens, which the ticket's acceptance criteria forbid.
- **Several factories.** A launch returned by any factory in the
  effective factory union decides. If none returns one and at least one
  read failed, the first case above applies. Only when every factory in
  the effective factory union answers "no launch" is the token not a
  launch token.

  Neither rule changes F-LOCKS for a token outside the launchpad.
- **A launch token's own reads fail.** That covers `launchOf` succeeding
  while a `LaunchSale`, vault, `LaunchVesting` (when `T > 0`) or unreleased
  `positions()` read fails. Then:
  - **Unverified launch token:** its token page and its launch pool page
    return **503 `no-store`**. They never return a 404, or a page without
    its warning.
  - **Verified launch token:** F-LOCKS' whitelisted pools are every pool
    from a `PoolCreated` event whose two tokens are both verified
    (`getPools(true, …)`, `src/common/dynamicPools.ts:104–106`, FE
    e905229). Graduation's pool is a `PoolCreated` pool with WVC, which is
    verified, so once a launch token is verified its launch pool is
    normally in that scan. Its token page and its launch pool page are then
    F-LOCKS' pages without the launch section, with
    `Cache-Control: no-store`. If F-LOCKS' scan doesn't yet contain the
    token or the pool (for example, the whitelist cache lags or is
    degraded), that page returns **503 `no-store`**, never a 404.
  - **The launch pool itself can't be read.** Which pool is the launch
    pool comes from `LaunchSale.pool()`, one of these reads. If `launchOf`
    is positive and `pool()` can't be read, `/pools/<pool>` returns
    **503 `no-store`** for any non-whitelisted pool that contains the
    launch token.
  - **Swap ticket:** shows no quote for an unverified launch token. A
    verified launch token selects normally.
- **Policy on the server pages.** For a known launch token (precedence
  rules 2, 4 and 5 after a positive `launchOf`), the token page, the launch
  pool page and a graduated sale page read the verified list and the
  blacklist from the same source as the policy route, with the same
  `age ≤ 60 s` rule (without the browser term). They don't use the whitelist
  cache or the compiled-in blacklist alone: a token counts as blacklisted
  if either the compiled-in list or the fresh one has it, so F-LOCKS' own
  blacklisting is never undone. If the compiled-in list already has the
  token, it gets the blacklisted behaviour without waiting for the fresh
  read. Otherwise, if that read fails or is too old:
  - the token page and the launch pool page return **503 `no-store`**;
  - a graduated sale page stays up, with `claim()` reachable, because
    claiming doesn't depend on token policy. It shows "status couldn't be
    checked" in place of the label and offers no swap link.

  Tokens outside the launchpad keep F-LOCKS' sources and output,
  unchanged.
- **Cache lifetime.** A status change, such as verifying or blacklisting a
  launch token, shows on these pages within about **420 s**, as long as
  the launch lookup and the policy read succeed (when `launchOf` fails, the
  token follows F-LOCKS, whose sources can be older): a page can be
  generated from policy up to 60 s old, then served for `s-maxage=60` and
  stale for up to 300 s more. Every regeneration reads fresh policy. The swap ticket doesn't rely on the page: it checks the
  policy itself before quoting and before signing.

**Swap route.** The same rules apply on every way a token can enter the swap
ticket: the picker, import-by-address, URL parameters, and the token or pool
page's swap link. A launch pool is never used as an intermediate hop in a
route unless F-LOCKS whitelists it. The pre-buy warning reads live from the
audited contracts, not from the indexer.

**Policy source and freshness.** The registry is the policy:

- **Verified list:** today the browser already reads it at runtime through
  `/api/tokens`.
- **Blacklist:** today it's compiled into the frontend build
  (`src/common/coinInfo.ts:14`), so an open tab can't see a new entry until
  it reloads. F-LAUNCH must serve the current registry blacklist at runtime
  too.
- **Where the ticket reads them.** `/api/tokens` can't carry this policy.
  On a full read it sends `public, s-maxage=300, stale-while-revalidate=3600`
  (`src/pages/api/tokens.ts:61–62`, FE e905229), and it sits behind a
  5-minute server cache (`WHITELIST_TTL_MS`, `src/common/tokenList.tsx:27`).
  So a response can be over an hour old. F-LAUNCH adds a separate policy
  route that:
  - sends `Cache-Control: no-store`;
  - reuses a good read for at most 15 s, always with its original
    `readAt`; shares one in-flight refresh between concurrent requests
    on an instance; and after a failed refresh, serves its last good
    snapshot (`source: fallback`) and retries on the first request at
    least 5 s after the failure, doubling that wait after each further
    failure up to a cap of 10 s. A refresh, both steps below together,
    has a 4 s deadline; one that hasn't finished by then is a failed
    refresh, and requests waiting on it get the last good snapshot as
    `fallback`. It doesn't copy `tokenList.tsx`'s
    `REVALIDATE_BACKOFF_MS`, which is 60 s (`src/common/tokenList.tsx:32`)
    and would hold a snapshot past the 60 s limit after one failure, nor
    its 10 s `WHITELIST_FETCH_TIMEOUT_MS` (line 33). Refreshes are driven
    by requests, so the times here are earliest times. If every refresh
    hangs until its deadline, a read reused until 15 s gets refreshes
    starting no earlier than about 15, 24, 38 and 52 s, each at the first
    request after the wait. After the registry recovers, a refresh already
    hanging ends within 4 s, the next one starts at the first request
    after its wait (at most 10 s), and it succeeds within its 4 s
    deadline. An eligible request is the first one that arrives once no
    refresh is in flight and the wait since the last failure has passed;
    after recovery, the refresh it starts succeeds within 4 s. So a
    recovery shows within 4 s of the first eligible request, which comes
    no earlier than about 14 s after the registry recovers in the worst
    case (a hanging refresh's 4 s plus the 10 s wait), and later when
    requests are sparse. One failed registry refresh (with the
    recovery-state re-read succeeding; that re-read has its own rule
    below) followed by recovery doesn't interrupt quotes when that
    point comes before the snapshot is more than 60 s old (for example a first
    refresh that fails by 19 s, recovery soon after, and requests at least
    every 5 s); otherwise quotes are withheld once it is more than 60 s old, until it. `commit`
    returns at the first successful refresh. If a GitHub response (the ref
    read, the read at the SHA or the compare call) carries `Retry-After`,
    or `x-ratelimit-remaining: 0` with `x-ratelimit-reset`, as GitHub's
    REST guidance asks clients to honour, the next refresh waits at least
    until then, even past the 10 s cap, and the recovery times above count
    from that point. That applies to a successful response too. Any
    other rate-limited 403 or 429 (a secondary rate limit), that is one
    where neither `Retry-After` nor `x-ratelimit-remaining: 0` applies,
    even if it carries `x-ratelimit-reset` with quota remaining, waits
    at least one minute, and each further consecutive one doubles that wait, as the
    same guidance says. A wait in force covers every GitHub call the
    instance makes, not only the next refresh: no ref read, read at a SHA
    or compare call (including one for fallback selection) is sent before
    it ends;
  - returns the verified list, the blacklist and the `LaunchFactory` list
    from **one read of one registry revision**, with that revision's
    identifier, `readAt` and `servedAt` (both server time), plus the
    stored factory union (below) as a separate field, never attributed to
    that revision; eligibility uses the union of both factory fields and
    the compiled-in list. It also returns `source`, one of:
    - `read`: this response comes from the serving instance's own
      successful read, fresh or reused within 15 s; all fields present;
    - `fallback`: any other snapshot the instance serves: because its
      latest refresh failed or a rate-limit wait is in force (including
      another instance's recent stored snapshot selected after that
      failure, however young), because its own write lost to a newer
      stored revision and it adopted that one, or because a rewrite
      mark is in force; all fields present;
    - `factories-only`: the route has factory lists but no snapshot it
      can serve (below); only the factory union (which, in every
      response, includes the route's own compiled-in factory list, so a
      tab on an older bundle still gets a newer build's factories) and
      `servedAt`, with no
      revision, verified list, blacklist or `readAt`. It is always a
      failed policy read, but its factories still count for eligibility.

    What each action needs:
    - `commit` on the sale page: `source: read`, `age ≤ 60 s` and
      `elapsed ≤ stateValidFor` (below), both checked immediately before
      the wallet prompt with the same two-clock `elapsed` as the ticket;
    - the swap ticket's quote and signature for a launch token:
      `age ≤ 60 s`, from either source, and `elapsed ≤ stateValidFor`. A
      `fallback` snapshot at most 60 s old holds data read at most 60 s ago,
      the same bound as a `read`;
    - the token page, the launch pool page, and a graduated sale page's
      label and swap link ("Policy on the server pages"): `age ≤ 60 s`,
      from either source, where the server measures age as its own time
      minus `readAt`.

    For these pages, "the policy read fails" means the read gets no
    valid response, or the response is older than 60 s. For the ticket it
    also fails once `elapsed > stateValidFor`.

  `readAt` must bound the data's real age, not just the route's last
  fetch. The route does it in two steps:
  1. It resolves the registry's current `main` commit from an origin that
     proves freshness. Git's smart-HTTP ref advertisement
     (`https://github.com/VinuChain/Vinuchain-Lists.git/info/refs?service=git-upload-pack`)
     is served with `Cache-Control: no-cache, max-age=0, must-revalidate`
     and an `Expires` in 1980 (checked 2026-12-24). The raw-file host
     isn't usable for this: it answered a `no-cache` request from its
     cache with `max-age=300`. The ref request bypasses every cache,
     including the framework's own fetch cache (`cache: 'no-store'`), and a
     response carrying a non-zero `Age` counts as a failed read. `readAt` is
     the time the route sent this request.
  2. It reads all three lists at that commit SHA. Content at a fixed SHA can't
     go stale, so this read doesn't affect `readAt`, and an `Age` on it is
     harmless. The SHA is the revision identifier.

  Revisions only move forward. An instance holds a set of revisions: its
  in-memory snapshot's, the stored snapshot's and its revision floor
  (below), which can hold more than one revision while their order is
  unresolved. A new SHA is accepted only if it is `identical` to or
  `ahead` of every held revision; any `behind`, `diverged` or unresolved
  relation makes the read fail. So when memory holds `A`, the store holds
  its descendant `B` and compare(`A`, `B`) is failing, a lagging read
  that returns `A` fails, even though it equals the in-memory SHA. For
  each held revision the SHA differs from, the route checks, within
  the same 4 s deadline, how the two are related, with GitHub's compare
  API (`GET /repos/VinuChain/Vinuchain-Lists/compare/<held>...<new>`),
  authenticated with a server-side token (unauthenticated calls are
  limited to 60 an hour per IP, and shared IPs run out). Only the four
  statuses below (`ahead`, `identical`, `behind`, `diverged`) are cached
  per SHA pair, because they never change for a pair; a 404, any other
  error and a timeout are never cached, so the next refresh asks again.
  Each result maps to one outcome:
  - `ahead` (the new SHA descends from the held one) or `identical`:
    accepted;
  - `behind` (the new SHA is an ancestor of the held one): an older
    revision was observed later (a lagging replica, or a request sent
    earlier but answered later), so the read counts as failed and is
    neither served nor stored;
  - `diverged`: `main` was rewritten. A failed read, because a delayed
    observation of an abandoned tip would look the same as the rewrite
    and could restore old policy;
  - 404: one of the SHAs isn't visible to the compare API (it may not
    see a just-pushed commit yet, the held commit may be gone after a
    rewrite, or the token may lack access). A failed read, retried at
    the next refresh;
  - any other error (403, 429, 5xx) or the deadline passing: a failed
    read.

  So `main` is published fast-forward only: a rollback is a new revert
  commit, never a reset or a force push, and a fenced commit (below) never
  becomes `main`'s tip again (section 12, Lists#119). After a reset or
  rewrite, every refresh whose compare against the held revision
  returns `behind` or `diverged` fails (one holding only a common
  ancestor sees the new history as `ahead`, below), which fails
  closed: `commit`, which needs `source: read`, is withheld at once, and
  launch-token quotes and signatures on the held snapshot, now a
  `fallback`, stay subject to both freshness limits (`age ≤ 60 s` and
  `elapsed ≤ stateValidFor`). A refresh that still observes the held abandoned
  tip (a lagging replica) compares as `identical`, is accepted and renews
  `readAt` on the policy already held. Before the rewrite is detected,
  that is indistinguishable from an unchanged `main`, and after a reset
  to an earlier commit the new history compares as `behind`, the same as
  a lagging replica, so neither can be told apart from normal operation.
  This is a disclosed limitation: the abandoned policy can stay usable
  until recovery. A `diverged` result can't come from a lagging replica,
  so it marks a rewrite as detected for the current generation. The
  fence is checked before any compare, so a fenced SHA never sets the
  mark. From then on, every refresh in that generation is a failed read,
  whatever SHA it observes (the held one, or a lagging read of `C` from
  an abandoned `A → B → C` history, which would compare as `ahead`). The
  instance serves only snapshots it already held, as `fallback`, with
  the largest `readAt` it had accepted for each revision at detection
  frozen across memory and store, so a later `readAt` that another
  instance stores is ignored; `commit` is withheld and every snapshot
  ages out once more than 60 s old. The instance records the mark on the recovery-state
  record (a conditional, majority-acknowledged update on the same
  generation and no existing mark; an instance whose write loses adopts
  the stored cutoff) together with an immutable cutoff, its detection
  time, and
  every instance that reads it stops accepting refreshes in that
  generation too and ignores any snapshot of that generation, stored or
  in its own memory, whose `readAt` is later than the cutoff minus the
  1 s clock-skew allowance ("The policy read fails or is too old"), so a
  peer whose clock runs up to 1 s behind the detecting instance's can
  stamp a read sent after detection before the raw cutoff, but never
  before the adjusted one, so that read is ignored; a
  peer whose clock runs ahead only drops more snapshots. Every detected
  rewrite sends an operator alert, at once and within the same
  invocation, because a request-driven function can be frozen or retired
  before any later retry: it goes straight to the operator alert channel
  that F-LAUNCH adds (the frontend has no error monitoring today: FE
  e905229's `package.json` has no monitoring or logging SDK and the tree
  has no instrumentation file), and the function is kept alive until
  delivery settles (below). If delivery fails, the instance writes the
  alert to the function log, which F-LAUNCH forwards to a monitored
  destination that doesn't depend on the alert channel (on Vercel, a
  log drain to a different provider; Vercel's docs list Drains on the
  Pro and Enterprise plans and state no delivery guarantee, so drain
  delivery is best effort), so a failed
  channel and a failed mark write together still reach the operator by
  a second path. If both destinations fail together, the alert is
  lost, a disclosed residual. Any other instance whose refresh compares
  `diverged` against the revision it holds detects the rewrite too and
  sends its own alert; one holding only a common ancestor sees the new
  history as `ahead` and detects nothing. A delivered test alert
  through each path is a release
  step (section 12, F-LAUNCH). A detection whose mark publication fails is
  flagged as the more urgent case, because other instances can keep
  accepting refreshes until the mark is published; the instance retries
  the write at every refresh and recovery-state re-read it still runs,
  best effort. With a published mark, each instance refuses refreshes
  from the time it reads the mark (within about 19 s of publication,
  below) until an operator recovers, so `commit` and, once held snapshots age
  out, launch-token quotes stay withheld; the alert is how the operator
  learns of it. Once an instance has the mark, whether it detected the rewrite or
  read the mark, it serves current-generation snapshots, its own or the
  stored one, only as `fallback`, never reused as `read`, with each
  revision's `readAt` frozen at the value it first saw after the mark.
  A re-read that shows no mark in the same generation doesn't clear a local one. Only a
  new generation clears the mark. The operator's hold mark (below) is
  the exception: it is stored with kind `hold`, an instance applies it
  (refreshes fail, `commit` withheld) only while its latest
  recovery-state read shows it, never latches it, and accepts
  refreshes again at the first re-read that shows it cleared. Confirmed recovery
  (below) ends the abandoned policy everywhere: once an instance reads
  the new generation, it stops serving the abandoned snapshot. Recovery is an operator step, started only after the rewrite is
  confirmed independently (from the Lists repository's own history and
  the ref changes in GitHub's repository activity API, below), never
  from a 404 alone:
  1. first, before anything else, the operator reads the record's
     generation and mark. If the record has no mark (a plain reset
     compares `behind` and sets none, and a detection's mark write can
     fail), the operator first publishes one on the current generation,
     with the same conditional majority write and a cutoff of now, so
     `commit` stays withheld and refreshes keep failing in that
     generation for the whole recovery, whether or not the evidence
     turns out complete; if that write isn't majority-acknowledged, the
     gate fallback below runs instead. If the record already has a mark
     or hold, the operator first sends the fencing write on it (section
     8, "the write ID"), conditional on it still being present, and
     publishes a mark as above if it is gone. If that fencing write is
     refused, times out or isn't majority-acknowledged and confirmed
     (the broker or MongoDB unavailable, or record writes still held
     during break-glass closing), the existing mark or hold counts as
     unconfirmed (a delayed clearance from an earlier attempt can still
     remove it), so the gate fallback below runs at once, as for a
     failed mark write, and nothing relies on that mark or hold (while
     the broker is down the fallback is started and logged, and its
     deploy waits for the broker or the break-glass path). The operator
     re-reads the record every 10 s until a fencing write or a
     replacement mark is confirmed; the re-read needs neither the
     broker nor the lease. A mark or hold still present gets the fencing
     write again once the broker answers, and one found gone gets a
     replacement mark at once, published through the mark writer as
     above. Until a fencing write or replacement mark is confirmed and
     the readers' propagation allowance (about 19 s, T17) has passed, or
     the gate's drain is certified, whichever is first, a clearance
     landing late can let refreshes, and so `commit`, run under the old
     policy (T17); after that point a snapshot an instance already holds
     stays usable as `fallback` for quotes and signatures (above) while
     its `age ≤ 60 s` and `elapsed ≤ stateValidFor`, unless the
     gate's drain or a new generation ends it sooner; with the broker
     down, every instance also fails closed once the last refresh time
     passes the freshness bound plus the skew allowance (below). Protection therefore never waits
     for the freeze. Then the operator pauses publication to the Lists
     repository's `main` until the hold is released after the update
     below, with the ref freeze (below), repairing the ruleset until it
     verifies; once it is verified the operator logs a reserved entry
     with the new generation (one above the highest the recovery log,
     below, shows as ever issued) and the freeze's ruleset ID and
     version (after the gate fallback, it adds them to the gate's
     entry). The operator then reconciles every ref change since the
     activity checkpoint (below), not only this rewrite's, so a removal
     nobody noticed (an unseen `A → C → A`) is fenced too, then writes
     to that entry (or to the gate's, when the gate fallback ran)
     the full cumulative fence, including every
     commit about to be fenced, each newly fenced commit's factory list,
     the starting floor, the IDs it reconciled and its checkpoint (as
     defined below) to the recovery log, marks that entry finalized, and closes the rewrite's
     open incident when the hold is released after the update
     below. If the activity
     record doesn't reach back to the start of the lookback window (or
     `main`'s creation entry, if that is later), the entry is logged as
     provisional, marked incomplete, and the operator doesn't update the
     record or finalize the entry until the removed revisions are
     verified another way; the mark (or gate) put in force at the start
     stays meanwhile. Gate fallback: if the operator's mark write isn't
     majority-acknowledged (for example MongoDB still serves reads but
     rejects the write), the operator reserves a strictly higher
     generation, above every generation ever issued, as the recovery's
     generation, with any fence logged so far (logged first), logs the
     promotion interlock's intent and prior states, deploys
     the restore's gate build with that generation as its minimum
     at once (a stalled hook revocation or run cancellation never
     delays it), completes the interlock with its deployment monitor
     (under the interrupted restore below) in parallel or right after,
     and relies on the gate only once the interlock's Vercel half is
     complete (its GitHub half may still be pending, above) and a
     full listing shows only the gate; it
     removes every earlier production deployment as in restore step 1
     (promoting a deployment doesn't disable the one before it), and
     waits the 20 s drain before going on, so every instance answers
     factory-only for the whole recovery. The update below then
     publishes that generation, step 3's redeploy uses it as the
     build's minimum, and that entry is the one finalized with the
     fence, floor and checkpoint. Logging comes before the database update, so an
     interruption between the two can only leave a logged generation
     that was never published, which is harmless because generation
     numbers can be skipped; it never leaves a published generation the
     log doesn't know. Then, in one atomic update of the store's
     recovery-state record, which holds the generation number, the
     fence (every commit removed from `main`), the generation's starting
     floor, the rewrite mark and the executor epoch (below), the
     operator sets the fence to the whole logged cumulative fence
     (which includes the abandoned tip, any commits between it and the
     new history, and every other removed commit the reconciliation
     found, in this attempt or an interrupted earlier one), sets the
     generation to the entry's current logged generation (the gate's,
     when the gate fallback ran), sets the generation's starting
     floor to the new history's tip as confirmed (also logged), and
     replaces the mark with a hold mark: the operator's own mark in the
     new generation, with a cutoff of the update's time, logged before
     the update together with the generation's publication intent
     (which, after the gate fallback, disqualifies the gate's record). So refreshes keep failing and `commit` stays withheld
     in the new generation until the hold is released. The update is conditional on the record still
     holding the generation and mark (with its cutoff) the operator read
     before reconciling, or the mark and cutoff the operator itself
     published at the start, and on the record's executor epoch being
     the operator's own lease epoch; if the record changed
     (for example a mark published by a second detection), the update
     matches nothing and the operator restarts from reconciliation. The
     condition can't detect every second rewrite, because a mark write
     requires no existing mark and a plain reset publishes none, so the
     operator also re-reads the activity API and `main`'s tip just
     before the update, with the mark from the start still in force: a
     ref change after the logged checkpoint starts another recovery with
     a higher generation, and a failed re-read is retried. After the
     update the operator releases the hold ("Releasing the hold",
     below), which keeps the publication pause and closes the incident
     only once the hold is cleared and confirmed. Fence and
     generation are always read together from this one record, so no
     reader can pair an old fence with a new generation;
  2. every snapshot record carries the generation it was read in, and a
     snapshot from an older generation than the current one is never
     served or used as a revision floor. So a write still pending from
     an invocation that started before the reset (old invocations keep
     running after a deployment is promoted) can land, but is ignored
     instead of restoring the abandoned revision. Snapshot writes are
     also conditional on the stored snapshot's generation not being
     newer than the writer's. An instance that sees a newer generation
     discards its in-memory snapshot, revision floor and mark (below).
     The factory union stays, because factories are never removed;
  3. redeploy with the new generation as the build's minimum
     generation. This is releasing the hold's step (e) final redeploy,
     which owns it: it runs inside step (e), before any promotion
     interlock is released, never after step (e).

  The next read is then accepted as the first in the new generation,
  provided it is identical to or ahead of the generation's starting
  floor: an instance that reads a new generation takes that floor as
  its revision floor, so a lagging replica's older revision compares
  `behind` and is a failed read. The fence is checked on
  every new read, on the in-memory and stored snapshots before they are
  served, and on every write: a fenced SHA is never served or stored, so
  a delayed observation of an abandoned commit (which a lagging replica
  returns exactly) can't restore its policy, even when it would compare
  as `ahead` of the new history (for example `A → B` reset to `A`, with
  `B` fenced). Each instance caches the recovery state it last read, and
  re-reads it at the start of every refresh, in parallel with the
  registry read and within the same deadline. Re-reads are also driven
  by requests, because a Vercel function can be frozen between them: a
  request that finds the cached state 8 s old or more starts a re-read
  in the background, independently of the refresh backoff and of any
  GitHub wait (the state lives in MongoDB), and a failed re-read may be
  retried on the next request. Each instance shares one in-flight
  re-read between the background trigger, refreshes and awaiting
  requests, and keeps the function alive until it settles (`waitUntil`
  or `after()`, as for the writes below). A refresh whose recovery-state
  re-read fails is a failed read: it isn't served as `read` and doesn't
  renew `readAt`. A cached recovery state is valid for 15 s from the time
  its re-read was sent, not when the reply arrived: MongoDB guarantees
  that a linearizable read reflects every majority-acknowledged write
  completed before it started, and it may or may not reflect one that
  completes while it runs, so the send time is the latest moment the
  read is known to cover;
  with overlapping re-reads the latest send time wins, so a reply that
  arrives late (for example after the function was frozen) never
  extends validity past 15 s from when it was sent. `stateValidFor` is
  measured from the same send time and computed when the response is
  chosen, not when the request arrived: if a refresh crosses the expiry
  and none is left, the instance awaits one re-read as above or answers
  factory-only, never a snapshot with no validity left. A request that finds it expired awaits one re-read
  (with the 1 s store timeout) before answering, and only if that fails
  does the instance serve no snapshot at all, only factory-only
  responses, until a re-read succeeds. The recovery-state record is
  provisioned explicitly, with generation 0, no mark, and a fence and
  starting floor from a reconciliation of `main`'s whole activity
  record, from its creation through the confirmed tip: the fence holds
  every SHA that was ever `main`'s tip and isn't an ancestor of that tip
  (none today: read live, Vinuchain-Lists' record has no `force_push`),
  and the floor is that tip. This is a release step of F-LAUNCH's policy
  route before policy reads are enabled (section 12, F-LAUNCH), and
  generation 0 with that fence and floor is the recovery log's first
  entry, finalized. The record is installed by the provisioning
  operation's generation-0 bootstrap (section 8, the broker's
  allowlist), and by nothing else, in two writes. First an insert, with
  the record's fixed `_id`, generation 0, executor epoch 0, that fence
  and floor, `lastWrite` set to its journal entry ID and `active`
  false; an instance treats a record without `active: true` as a failed
  read, so an inactive record is never served. The insert is settled by
  a linearizable read: a record whose `lastWrite` is any journaled
  bootstrap insert's entry ID counts as landed (so a resend never
  strands an earlier insert that landed first); an absent record means
  the insert is sent again under a new entry (a duplicate key then
  means re-read); any other record is alerted on and never adopted.
  Then one activation: a majority-acknowledged update conditional on
  `active` false and on the `lastWrite` that read found, setting
  `active: true` and a new `lastWrite`, confirmed by a linearizable
  read. Generation 0 is logged provisional before the first insert and
  finalized only once the activation is confirmed (a resume that finds
  the record active with the activation's `lastWrite` finalizes it),
  and the broker refuses both writes once the recovery log holds a
  finalized generation 0, so a record lost later is a recovery (below),
  never a second bootstrap. A bootstrap insert still in flight can land
  even after that, onto a record lost again, but it only recreates an
  inactive record, which every instance refuses, failing closed, and
  which the operator handles as record loss; no generation-0 record is
  ever served without the one activation. The operator counts an
  inactive record as missing in every decision (recovery step 1, the
  resume rules, step (c) and confirming a publication), so finding one
  leads to the restore procedure; the one exception is the restore
  write's form, chosen by whether the `_id` exists, so an inactive
  record present gets the conditional update, which sets `active:
  true`. The publication update and the check before a raise require
  `active: true` too. At runtime a missing record
  is always a failed read, never generation 0, because a cold instance
  can't tell a first deployment from a record lost after recovery (for
  example a database restore with an abandoned generation-0 snapshot
  still present). An instance never accepts a generation lower than one
  it already knows, nor one lower than its effective minimum: the
  higher of the minimum generation compiled into its build, which each
  recovery's redeploy sets to the new generation (recovery step 3
  above), and the runtime minimum, so a cold instance can't accept an old
  record either. The runtime minimum is one item in a Vercel Global
  Config store (formerly Edge Config) connected to the frontend
  project, read with every recovery-state read (Vercel: "updates
  propagate globally without a redeployment"; "An item update can take
  up to 10 seconds to reach all regions"). Vercel doesn't promise a
  fresh read: "When the header identifies a newer version, Global
  Config serves the local value and fetches the update in the
  background", and it advises against Global Config "when you need to
  read a change immediately"; the pinned SDK (`@vercel/global-config`
  1.5.1) also defaults to `staleIfError: 604800` and, on an error,
  serves a cached value: its check (`cachedResponseEntry.time <
  Date.now() + staleIfError * 1e3`) admits any cached entry from the
  past, so the configured seven days isn't even an upper bound. So freshness is proven, not assumed:
  the item holds the minimum together with a refresh time, which a
  scheduled refresher outside the frontend project rewrites every 5
  minutes, retrying within the run, without changing the minimum; an
  instance reads it with `staleIfError: false` and a timeout inside the
  1 s store budget, and accepts it only if its refresh time is no more
  than 15 minutes (the freshness bound) behind the instance's clock
  and no more than 60 s (the clock skew allowance) ahead of it, so any
  accepted value is at most about 16 minutes old. The refresher and the
  operator, like the server instances, run on clocks synchronized to
  within the skew allowance, and the bound is enforced where it can
  be: before every write each writer compares its clock with the
  `Date` header of the management API's answer to its digest read
  and doesn't write if they differ by more than 5 s (alerting), and
  the status route reports the instance's clock, which the
  minimum-verification check and the rehearsal compare with their own
  and alert on beyond the allowance (an instance clock off by more
  than the allowance between such checks is a disclosed residual,
  T17). A cached recovery state is also no longer valid once the
  runtime-minimum item it was read with stops being fresh (that
  item's refresh time plus the freshness bound, on the instance's
  clock), if that comes before its 15 s, so recovery state read just
  before the item expires can't outlive it. A read that fails, times out, finds the
  item missing or finds a refresh time outside those limits is a
  failed recovery-state read, so a stalled refresher makes instances
  fail closed to factory-only; one missed run is survivable within
  the bound (two in a row leave the next refresh at the bound itself,
  inside the skew allowance and propagation, so they aren't), and the
  refresher's heartbeat alerts when no successful refresh has landed
  for 7 minutes, so a single run whose retries all fail already
  alerts, well before the bound runs out. The refresher never makes a lowered value valid again: it
  keeps, outside the store, the highest minimum it has written or the
  generation of the latest raise the recovery log shows verified (0
  before any), whichever is higher (a reserved, provisional or
  finalized generation, or a raise intent not yet verified, doesn't
  count, so a recovery in progress never makes the healthy item look
  lowered), and if it finds the item missing or lower than that (a restored Global Config backup, a
  stray write), it doesn't refresh it, so instances fail closed once
  the stale refresh time passes the bound, and it alerts. Each instance
  also keeps the highest runtime minimum it has read, never accepting a
  lower one. Because every deployment reads it at runtime, whatever
  minimum it compiled, a build that captured an older minimum (a late
  hook build, a Staged build reachable by its unique URL, one first
  appearing after any check ended) still refuses a record below it once
  the freshness bound plus the skew allowance and the 10 s margin (the
  operator's wait) has passed since the raise, and a database
  restored to an older record is then refused by every instance at its
  next recovery-state read.

  Raising the runtime minimum is a logged step of releasing the hold,
  done after step (a) and before step (b) clears the hold mark (so for
  every ordinary recovery, restore and no-write resume), and only once
  a linearizable read confirms the record is active and shows the published
  generation, its fence and floor, and, until the clearance is logged, the
  hold mark still in place, on the first attempt and on every resume
  (a raise before an unlanded publication would put every instance on
  factory-only): the operator logs a raise intent for the generation,
  re-checks (as for deployment changes, below) that its recovery is
  the active one, its generation the selected one and its lease
  unexpired, and writes conditionally. Every writer (the operator and
  the refresher), the read-back and the minimum-verification check
  read through Vercel's management API at `api.vercel.com`, which
  "returns the latest version", never the SDK or
  `global-config.vercel.com`, and read the store's digest first and
  the item second, as Vercel's `If-Match` description gives ("Get the
  `digest` from `GET /v1/global-config/{edgeConfigId}` before reading
  the items you plan to change"), so an item read can't be older than
  the digest it is paired with. The operator sends the higher of the item's
  minimum and the generation, with a new refresh time, in Vercel's
  batch update with `If-Match` set to that digest (Vercel: "Use
  `If-Match` to avoid overwriting changes made since your read"; a
  stale digest is refused with 412 `precondition_failed`); on a 412, a
  409 or an uncertain outcome it re-reads the digest and the item and
  retries, never writing below the observed value. The refresher writes
  the same way, carrying the current minimum forward. Every batch, the
  provisioning create and re-create included, also sets a `writeId`
  item to a new random 128-bit value, and every batch is sent with
  `If-Match`: the minimum item is written with `create` when it is
  created or re-created and with `update` on a raise or refresh, and
  `writeId` always with `upsert`, so a batch works on an empty store
  and on one where only the minimum is missing; the broker refuses any
  other operation, any other item and any batch without `If-Match`, for
  every role that writes the item (provisioning, the executor, which
  makes the operator's raises, and the refresher; break-glass keeps the
  same form). The `writeId` is needed because the digest "covers item
  keys and values" only: without it, a store brought back to earlier
  contents (the item deleted twice, say) would match an old digest
  again and admit a delayed write. With it, no write, however
  delayed, can lower the minimum while the store keeps its `writeId`.
  A store deleted and replaced has a new ID that an old request can't
  reach. Any delayed write that does land carries its send-time refresh
  time, so instances reject it once that time is more than the
  freshness bound plus the skew allowance old; until then each instance
  still refuses a generation below its compiled-in minimum or one it
  already knows, and the refresher refuses to refresh a value below the
  logged minimum. The operator then waits the freshness
  bound plus the skew allowance plus 10 s, derived from those bounds:
  an older value carries a refresh time no later than the raise plus
  the writers' 5 s clock tolerance, an instance accepts it for at most
  the freshness bound plus the skew allowance after that, no cached
  recovery state outlives the item it was read with, and the 10 s
  covers that tolerance and Vercel's propagation; after the
  wait every instance that reads successfully has the new value. The
  operator reads the item back and logs the result (a resume that
  finds the raise for the same generation logged verified, with its
  wait logged complete, doesn't wait again, and only repeats the
  checks that follow); because that wait makes step (a)'s checks stale, it
  then repeats every step (a) check (activity, tip, freeze, restore
  jobs and the quiescence check, workflow runs and merge queue
  included; a ref change, a freeze change, an outstanding restore job
  or a run or queued pull request found then is handled as step (a)
  gives, with the hold still in place), and only then does step (b)
  run; it repeats that full pass again before every later attempt at
  step (b)'s conditional clear, reusing the verified raise for the
  generation. Every resume, and step (e), verify the item
  and redo the raise if it is missing or lower; the minimum-
  verification check's alert on a lower value, and the refresher's
  alert on a missing or lowered item at any time (after the 24 hours
  included), get the same repair. A repair after the clearance is logged
  is a minimum repair by the operator holding the executor lease: it
  requires a linearizable read showing the published generation, its
  fence and floor with no hold mark, and no newer recovery active; it
  publishes no hold, doesn't re-run step (a), and doesn't wait before
  anything (the hold is already clear), only reading the item back. A
  new hold wouldn't shorten the exposure: the record is already the
  published, verified one, a missing item already makes every
  instance fail closed, and a lowered item matters only together with
  an older record in the database, which whoever could write both
  could also write past a hold mark; the repair restores the bound
  as fast as possible instead. A recovery-state read that succeeds and finds no
  record, an inactive record, or a generation lower than one the instance knows or below
  its effective minimum, and that was sent later than the read behind the
  instance's cached state, discards the cached recovery state and every
  snapshot at once (an earlier-sent read answered late is ignored, as
  the latest send time wins; the discarding read's send time is kept as
  the latest, so a reply sent before it and answered after it is
  ignored too and can't reinstate the discarded state), so the instance answers factory-only until a valid
  read; a read that times out or errors keeps the cached state until it
  expires, as above. The operator keeps a recovery log outside this
  database, in the recovery runbook: every generation ever issued, its
  cumulative fence and its starting floor; each fenced commit's factory
  list, recorded when it is fenced; and every detected rewrite as an
  open incident, recorded from its alert and closed only by the
  recovery that fences its commits. A database restore, of any
  kind, is handled as a recovery, because a restored record can be
  stale (an older generation, a fence missing later recoveries, a lost
  mark, beside an older snapshot and factory union) as well as missing.
  Policy reads stay off from before the restore until the repaired
  record is in place:
  1. before restoring, and before anything else, the operator logs a
     new generation `G` (one above the highest the log shows as ever
     issued), takes the promotion interlock (below: in every restore only its
     Vercel half precedes the gate build; its GitHub half follows, and
     is logged complete before step 2 submits the restore job and
     before the release) and deploys a gate build whose minimum
     generation is `G` and whose compiled-in factory list also holds
     every `LaunchFactory` in the deployment record (below), without
     waiting for any evidence, and removes
     every earlier production deployment as below: from then on every
     instance answers factory-only, whatever the record holds. The
     operator waits at least 20 s, so any recovery state an instance
     cached before the gate (15 s validity plus one 4 s refresh in
     flight) has expired; from then on every refresh fails, so no
     instance stores a new factory, and the operator copies the stored
     factory union to the log, if the store can still be read. Only
     then, with the gate live and drained, does the operator pause
     publication to the Lists repository's `main` with the ref freeze
     (below) until step 3 completes, so the registry can't move while the
     procedure captures it; it repairs the ruleset until it verifies, so
     a slow repair never delays the gate, and adds the freeze's ruleset ID
     and version to `G`'s entry before reconciling. The
     operator then reconciles the log's open
     incidents, and any reset or rewrite that no incident or recovery
     covers, and reads `main`'s tip from the Lists repository directly.
     The current history can't show what a reset removed (`C` reset to
     `A` leaves no trace of `C`, and the route saw only `behind`, so no
     incident exists), so the evidence is every change to `main`'s ref
     after the activity checkpoint (below), from GitHub's
     repository activity API (`GET /repos/{owner}/{repo}/activity` with
     `ref=refs/heads/main`, which lists each change with its `before`
     and `after` SHAs and its type, such as `push`, `pr_merge` or
     `force_push`; read live on Vinuchain-Lists, it reaches back to
     `main`'s creation on 2025-11-23 with no `force_push`). Every SHA
     that was ever `main`'s tip and isn't an ancestor of the current tip
     is fenced. The operator then logs for `G`, before any database
     write or further deployment, its fence (the cumulative fence plus every
     commit removed by such an unrecovered reset or rewrite), those
     commits' factory lists and its starting floor (that tip). If the
     activity record doesn't reach back to the start of the lookback
     window (or `main`'s creation entry, if later), the fence is logged as provisional, marked
     incomplete, and the procedure continues through step 2, but step 3
     doesn't publish `G` until the removed revisions are verified
     another way and the final fence is logged; policy reads stay off
     meanwhile, because the deployed build's minimum is `G`. The
     operator then deploys the restore build, also with minimum
     generation `G`, whose compiled-in factory list holds every factory
     listed at that tip (an append-only list, so it holds every factory
     `main`'s current history has listed), every factory in the log's
     lists for fenced commits (the abandoned histories), the union copy,
     and every `LaunchFactory` in this repository's deployment record
     (`docs/deployments/vinuchain-207.json`, where BE#49 records each
     factory it deploys, section 12). The registry lists only recorded
     factories (section 12, Lists#119), so the deployment record covers
     every legitimate factory even when the store can't be read (no
     union copy) and the activity record doesn't reach back: a factory
     the route learned from a removed commit nobody has identified stays
     classified. Only a factory that a removed commit listed in breach
     of that rule, absent from the record, can't be reconstructed then;
     its tokens get F-LOCKS' flow with F-LOCKS' own import warning, like
     any token whose `launchOf` read fails before a positive result, a
     disclosed residual (T17). The operator removes every earlier
     production deployment of the frontend (through the broker, by
     deployment ID with Vercel's "Delete a Deployment",
     `DELETE /v13/deployments/{id}`, metered within Vercel's deletion
     limit and carried across runs until a complete listing shows them
     gone, below): promoting
     a deployment doesn't disable the one before it, and Vercel's skew
     protection serves a request for a deployment that no longer exists
     from the current one. Every instance that can still serve the route
     now treats the record (generation below `G`) as a failed read and
     answers factory-only, with its build's factories (which every
     response carries, also to a tab on an older bundle) and those of
     its registry read, so classification is kept and policy fails
     closed. Once every earlier deployment (the gate build included) is
     verified gone, the operator waits the 20 s drain again and logs the
     gate record as carried over to the restore build's deployment ID
     and minimum ("Gate live and drained", under the interrupted restore
     below);
  2. only once that carry-over is logged, and the promotion interlock's
     GitHub half is logged complete, the operator logs the restore's intent (the backup, the target
     cluster, the time and, where the provider offers one, the
     idempotency key the submission will carry), starts the restore job, logs the job's ID
     once the provider returns it, and the job restores the database.
     If a resume finds step 2 not logged complete, the operator checks
     with the backup provider, outside the restored database: with an
     intent logged but no job ID, it looks the job up in the provider's
     restore jobs for that target since the intent's time and logs its
     ID. It waits for a pending or running job to reach a terminal
     state, logs step 2 complete if the job succeeded, and logs a new
     intent and starts a new restore only once the provider confirms
     that the earlier submission can't still create or complete a job:
     the job is in a failed terminal state, a definite rejection of the
     submission is logged, or the provider's support confirms that the
     submission didn't and can't create a job; or the intent is logged
     "not submitted" because the pre-submission check failed before the
     provider call; or the resubmission
     carries the same provider-enforced idempotency key as the first,
     taken from the logged intent and only within the provider's
     documented validity period for that key. Empty lookups, however many and
     however late, are never that confirmation, because the submission
     may still be in flight before acceptance or its job not yet
     listed. Before restore
     step 3 and at step (a) of releasing the hold (below), before the
     hold is cleared, the operator also lists the target's restore jobs
     since the first intent and resolves every outstanding submission:
     a job that appears late is waited for only with the gate in force
     (the hold alone isn't enough, because the job can roll it back): if
     the gate isn't in force, the operator re-gates first as the
     interrupted restore below gives, and if it changed the database, the database counts as
     restored since, so the resume rules switch to a higher generation.
     A resume (or step (a)) that finds the gate not in force (as
     defined under the interrupted restore below: "gate live and
     drained" logged for the deployed build's own minimum generation,
     with no publication intent logged), whether or not the hold is, and
     a job pending or its outcome uncertain first publishes the hold
     mark if it is absent and then re-establishes the gate, as the interrupted restore
     below gives (with its disclosed interval) (a strictly
     higher generation reserved, the gate build deployed with it as the
     minimum, earlier deployments removed, the 20 s drain), then waits,
     and the restore procedure resumes with that generation, whatever
     the job's outcome (it may fail or leave the database unchanged):
     once a re-gate has reserved or deployed a generation above the
     record's, the no-write branch below and the release resume are
     unavailable, because instances reject the record's generation as
     below the deployed minimum, and the operator always finishes restore
     step 3 at the higher generation (publishing it with the hold)
     before releasing the hold. While the outcome is
     uncertain (the lookup fails, or a job's state is unknown), the gate
     or restore build the gate record names stays in place, nothing is published and the operator
     retries the lookup. It never starts a second restore while one is
     pending or running or after one succeeded, and restore step 3 never
     starts while a restore job for that target is pending or running;
  3. before any database write, the operator re-reads the activity API
     and `main`'s tip, because a reset or a new listing between steps 1
     and 3 can't open an incident (every refresh fails, so nothing
     compares `diverged`), and the final tip can equal step 1's tip
     after changes in between (`A → C → A`). So, whether or not the tip
     moved, the operator reconciles every ref change after the
     checkpoint and every open incident again, and logs the IDs it
     reconciled and its checkpoint (as defined below):
     every removed commit joins the fence, its factory list is logged,
     and the starting floor is the final confirmed tip. The final fence
     and floor for `G` are logged and `G`'s entry is marked finalized. The pre-restore
     factory set is every factory listed at the new tip, every factory
     in the log's lists for fenced commits, the union copy from step 1
     and every `LaunchFactory` in the deployment record, so it holds
     every factory any registry read could have returned (outside the
     disclosed breach of the recorded-factories rule). The operator
     merges that set into the restored factory
     union (with the frontend's own `MONGODB_URI` credential: the union
     lives in the frontend's database, not the recovery-state
     database), and only once that merge has succeeded (the union and the
     recovery state are separate documents, and MongoDB makes a write
     atomic only within one document), in one write, never a MongoDB
     upsert (which inserts whenever its filter matches nothing, so a
     delayed one could insert onto a record that went missing after its
     read): an insert with the record's fixed `_id` when the operator's
     read found no record with that `_id` (an inactive record present
     gets the update), otherwise a plain update
     conditional on its `lastWrite` (section 8); a duplicate key or zero
     matches means re-read. This "restore upsert" is conditional on the
     record being missing or holding a generation below `G` (so a
     delayed `G` write after a crash and a restart at `G + 1` can't
     overwrite the newer record; on a conflict the operator re-reads and
     follows the resume rules) and its executor epoch being missing or
     not higher than the operator's, sets the executor epoch to the
     operator's, `active: true`, generation `G`,
     the logged final fence, the logged starting floor and, in place of
     any mark restored with the backup, the operator's hold mark (logged
     before the upsert, with a cutoff of the upsert's time, together
     with `G`'s publication intent, after which `G`'s gate record never
     counts again), so a
     restored mark doesn't outlive the procedure and no refresh is
     accepted before the hold is released. After the upsert the
     operator releases the hold ("Releasing the hold", below), which
     closes the reconciled incidents and resumes publication to `main`
     only once the hold is cleared and confirmed.
     Policy reads resume at each instance's next recovery-state re-read.

  A recovery-state record lost without a restore (deleted, or found
  missing) follows the same procedure, skipping step 2, because an
  unrecovered mark is lost with it.

  Each log entry has a state: reserved (the generation, the ref
  freeze's ruleset ID and version, the pinned lookback start, any
  triggering activity entries, any held promotion interlock with the
  two settings' logged prior states, the deploy workflow's prior state,
  the logged and revoked deploy hooks and open expected-deployment
  intents, any unfulfilled catch-up or minimum-verification obligation, the cumulative list of workflows
  disabled and not yet re-enabled, of workflows logged as ambiguous
  and not yet resolved and of workflows marked "earlier attempt
  unresolved", each with its original prior state,
  and any fence inherited from an earlier entry; in a restore the
  generation is logged before the gate build and the ruleset ID and
  version are added once the freeze verifies, before reconciliation,
  and in an ordinary recovery all of it is logged before
  reconciliation),
  provisional (a fence and floor from restore step 1's evidence,
  complete or not, until restore step 3 finalizes them, or an ordinary
  recovery's from incomplete evidence; incomplete evidence is marked
  so) or finalized (the final fence and floor,
  published or about to be). Every entry also holds the ref freeze's
  ruleset ID and the version logged before reconciliation (and any
  newer version restore step 3 logs), and, once releasing the hold
  passes step (d), the release confirmation with step (d)'s activity
  cursor and the disable intent, and then the release audit's
  completion. A finalized entry also records its checkpoint: the
  newest activity entry its complete read covered (its ID, time and
  `after` SHA), whether or not that entry needed reconciling, or the
  previous checkpoint carried forward when the read returned no entry
  newer than it, so the checkpoint never moves backward and is always
  defined (a late entry older than the checkpoint is reconciled and
  added to the entry's reconciled IDs, which are logged separately,
  without moving the checkpoint); generation 0 records the newest
  activity entry its provisioning reconciliation covered. An entry is finalized only when the activity record it used
  is continuous from the start of its lookback window (or `main`'s
  creation entry, if later) through the confirmed tip;
  otherwise, in ordinary recovery and in restore step 3 alike, including
  when restore step 3's re-read fails after restore step 1 succeeded,
  the entry stays provisional, nothing is published, and policy reads
  stay gated (the restore's gate build, or, in ordinary recovery, a
  mark the operator publishes if none is in force) until the missing
  evidence is recovered or verified another way. The checkpoint in
  force is the one in the last finalized entry, never
  a reserved or provisional entry or when an entry was written, so a
  ref change that lands after a re-read but before the entry is
  finalized is reconciled by the next recovery provided GitHub lists it
  within that recovery's lookback window (one listed more than 24 hours
  late can be missed, the T17 residual), and retries and
  provisional entries never move the checkpoint. Because GitHub doesn't
  document how soon a ref change is listed, a late entry can be
  timestamped before the checkpoint, so every activity read in a
  recovery, a restore and releasing the hold (evidence gathering, the
  pre-update re-read, restore step 3's re-reads and steps (a), (d) and
  (e)) covers the lookback window: from at least 24 hours before the
  checkpoint's time to now. Each recovery pins its window's start when
  it begins, logged with its reserved entry: the earlier of 24 hours
  before the checkpoint it started from and the pinned start of every
  earlier recovery whose release audit isn't logged complete (a
  recovery's completed audit is logged complete under its own ID and
  under every earlier recovery ID whose start it inherited, so a clean
  release ends the inheritance; so a
  recovery started by step (a), (d) or (e), or a higher generation
  reserved after an earlier one was finalized, keeps its predecessor's
  start). It keeps that start through its last release read,
  even after its own entry is finalized and the checkpoint moves. A
  recovery started because of a specific activity entry logs that
  entry's ID and `before`/`after` SHAs as its trigger; the next
  recovery reconciles every logged trigger not yet in any finalized
  entry's reconciled set, whatever its timestamp, and its entry isn't
  finalized until each such trigger is in its reconciled set. Each finalized entry logs the IDs of the
  activity entries it reconciled, and any entry in the window that no
  logged set contains is an unreconciled ref change ("a ref change
  after the checkpoint" means exactly that throughout this section). An entry GitHub
  lists more than 24 hours late, after a later checkpoint has passed
  it, can be missed for good, a disclosed residual (T17). The restore also logs each step's
  completion under a restore operation ID, shared by every generation
  reserved during that restore, so a higher generation reserved on a
  resume inherits the completions already logged (except "gate live and
  drained", which is logged per generation and never inherited): union copied (or skipped because
  the store can't be read; either counts as complete), restore build
  live,
  database restored (or skipped, for a lost record).

  An interrupted restore resumes from the log. The operator first reads
  the record only to see whether the hold mark is in force, then, if a
  restore intent is logged, lists the target's restore jobs since the
  first intent (with no intent logged, such as a crash right after the
  reservation or a lost record that skips step 2, there is nothing to
  look up). If a job is pending or its outcome uncertain and the gate
  isn't in force, whether or not the hold is (the job can roll the
  hold back), the operator first publishes the hold mark in the
  current generation if it is absent (a majority-acknowledged write,
  logged; refreshes fail and `commit` is withheld at each instance's
  next recovery-state read, within about 19 s), then re-establishes the
  gate (as in restore step 1) before waiting on or resolving that job;
  only then does it resolve every outstanding job. The protection
  boundary is therefore the hold mark's arrival at each instance, not
  the moment the job is found: until then an instance can still serve
  the published generation's policy, the same policy that was in force
  before the job was found, and after it the hold stops refreshes and
  withholds `commit` but snapshots the instance already held are still
  served as `fallback` while each is at most 60 s old (and, at the ticket,
  while `elapsed ≤ stateValidFor`), so quotes and signatures under that
  published policy stay possible for up to about 19 s plus 60 s after
  the mark is written. A job that completes while the gate is
  being established leaves a restored record that is either below the
  deployed build's minimum (instances discard their state and answer
  factory-only at their next read) or, from a backup taken after that
  generation's publication, that same published generation without
  the hold mark, which instances can serve until the gate is drained;
  both are disclosed in T17. If the hold-mark write is rejected, the
  gate is established without it and the same interval runs until the
  drain. The gate counts as in force only if "gate live and drained" is logged
  for the generation that is the deployed build's minimum (never
  inherited from an earlier generation) and that generation must have
  no publication intent logged in the
  recovery log (outside the target database; the operator logs the
  intent before the upsert, and once logged it permanently disqualifies
  that generation's gate record, whatever the record later shows) and
  the record is missing or below that minimum. A missing or older
  record alone never proves `G` unpublished, because publication can be
  followed by record loss.
  "Gate live and drained" means the gate build promoted, every earlier
  production deployment removed and verified gone, and the 20 s drain
  waited; it is logged with the gate deployment's ID and minimum
  generation. When restore step 1 then replaces the gate build with the
  restore build of the same minimum generation, every earlier
  production deployment (the gate build included) is verified gone
  again and the 20 s drain is waited again, the record is logged as
  carried over to the restore build's deployment ID and minimum, so the
  protection holds through step 2 and step 3 until publication; the
  higher-generation redeploy on a resume logs its own record the same
  way. Every deployment relied on as the gate is therefore one whose
  own ID and minimum are logged with removal and drain verified. That
  generation isn't published, and the record keeps counting, until
  every restore submission is definitively settled (restore step 3
  and step (a) of releasing the hold both resolve them first), so a
  gate independent of the target database is in force whenever a
  submitted job can still complete; the hold mark lives in the target
  database and a completing job can roll it back, so it only ever
  bridges until such a gate is drained. The
  record stops counting once that generation's publication intent is
  logged or any
  deployment other than the logged one (the gate build, or the restore
  build it carried over to) becomes the current production deployment.
  Restore step 2 doesn't submit a restore job until the carry-over is
  logged and, immediately before the provider call, the full gate
  predicate is re-checked (the logged deployment is the current
  production deployment, every other deployment gone, no publication
  intent logged, and the record missing or below that minimum); a
  promotion or a record at or above the minimum in between voids the
  record, the operator
  logs the restore intent already written as "not submitted" (which
  settles it, so a crash while re-gating doesn't leave an intent with
  no job ID to block later restores), re-establishes the gate first,
  and logs a new intent for the later submission. The gate deployment then stays current
  until every submission is settled (no other deployment is promoted
  meanwhile), so the gate is in force, bound to the deployment that is
  current, whenever a job can be pending. The promotion interlock
  keeps it current and alone. Before the gate build the operator
  reconciles any unfinished promotion phase (below) and then logs
  the prior state of two frontend project settings and then changes
  both: "Auto-assign Custom Production Domains" turned off (Vercel:
  "Future deployments from the production branch now wait for manual
  promotion") and an Ignored Build Step that cancels every Git build
  (Vercel: "Exit code `0` cancels the build and sets the deployment
  state to `CANCELED`"). Auto-assign alone isn't enough, because a
  Staged build is still a live production deployment outside the gate
  (Vercel: "The staged build uses production environment variables",
  and the generated production URL "can serve green before you promote
  it"). The frontend doesn't deploy production from Git: its
  `vercel.json` sets `"git": {"deploymentEnabled": false}` (FE e905229
  and `main` at afcdb38, read 2026-12-24), and production deploys come from the
  `Vercel Production Deploy` workflow
  (`.github/workflows/vercel-production-deploy.yml`), which on a push
  to `main` or a `workflow_dispatch` runs a `quality` job (timeout 25
  minutes) and then POSTs to a Vercel deploy hook held in the
  `VERCEL_DEPLOY_HOOK_URL` secret. Vercel documents neither whether the
  Ignored Build Step applies to a hook-triggered build nor whether
  `git.deploymentEnabled` blocks hooks, and a hook URL "allows anyone
  with the URL to deploy your project". So the interlock also covers
  that path, in this order (in a restore, only its Vercel half precedes
  the gate build, which is deployed at once even when GitHub writes are
  allowed, and neither restore step 2's submission of the restore job
  nor the release goes on until its GitHub half is logged complete too;
  in an
  ordinary recovery's gate fallback, or a re-gate that finds the
  interlock not held, right after the gate is deployed, which isn't
  delayed for it; in every case the gate is deployed and earlier
  deployments removed at once, and the gate record (its drain
  certified) is logged only once the
  interlock's Vercel half is complete: every hook revoked, both
  settings held, the monitor running and a complete listing. Its
  GitHub half, the workflow's disable and its runs' cancellation,
  follows as soon as GitHub writes are allowed and is logged pending
  until then (during break-glass closing, or before a replaced broker's
  old host is confirmed terminated); meanwhile a run posts only to a
  revoked hook, and the release requires the GitHub half complete):
  the operator
  lists every deploy hook on the project (a project can have several:
  "Hobby and Pro accounts have a limit of 5 deploy hooks per project"),
  logs each with its consumers (the deploy workflow's secret, or any
  other integration the frontend maintainers name, such as a CMS) and
  revokes each through the broker (`vercel deploy-hooks delete`, with
  the operator's logged approval for each hook ID; Vercel: "you can
  revoke it and create a new one"), so a run already past `quality`
  posts to a dead URL;
  logs the workflow's prior state and disables it (GitHub's "Disable a
  workflow"), so it can't be dispatched; then cancels its queued and
  in-progress runs and confirms each `completed`. The Ignored Build
  Step stays as a second layer for any Git build. The same workflow is
  the frontend's only CI (its `quality` job also runs on
  `pull_request`), so while the interlock is held pull requests get no
  checks and their runs are canceled, a disclosed availability cost
  that can last through a long provisional wait. At step (e), after
  the release audit and the final redeploy (with the recovered
  minimum generation persisted in the production build input), and
  after stopping the monitor and confirming it stopped (so it can't remove
  the next legitimate deployment if the operator crashes part-way),
  the operator recreates the hooks still needed, updates the
  `VERCEL_DEPLOY_HOOK_URL` secret, restores the workflow's prior
  state, and logs each. Hook creation isn't idempotent, so before
  creating each hook the operator logs a non-secret rotation intent
  (the hook name, unique to this rotation, and its branch); a resume
  lists the project's hooks, matches them to logged intents by name,
  revokes any extra or abandoned one, and verifies exactly one intended
  replacement per needed hook, and installs each replacement's URL in
  every consumer logged for the hook it replaces (re-installing the
  workflow secret, since GitHub secrets can't be read back, and
  confirming each other consumer with its maintainer), before restoring
  the workflow; then it fulfils the logged catch-up obligation (step (e)): if
  the workflow was enabled before, it gets `main`'s tip (or a later
  one) deployed and verified (a canceled `main` run isn't otherwise
  redeployed; that build carries the recovered minimum generation like
  every build after the recovery), and it brings every open pull
  request lacking a `quality` check to a logged end state. The
  operator tells the frontend maintainers that nothing is
  merged to or deployed from the production branch, and nothing
  promoted, until the interlock is logged released. While it is held,
  the gate, restore and recovery builds are deployed from the CLI
  without domain assignment and promoted explicitly (`vercel promote`);
  after every such promotion, and in each check below, the operator
  re-reads both settings and restores the interlock values if either
  changed (undoing an Instant Rollback "re-enables auto-assignment of
  production domains", per Vercel). The same holds for every operator
  promotion with no interlock held (an ordinary recovery's final
  redeploy, a minimum repair), as a durable phase of the promotion: the
  operator logs "promotion started" with the auto-assignment setting
  before promoting (a `vercel promote` that times out doesn't stop the
  promotion: Vercel says "it does not affect the actual promotion which
  will continue to proceed"), re-reads it after, restores the logged value if it
  changed and logs "setting restored"; the intent isn't closed before
  that entry, and a resume that finds "promotion started" without it
  (a lost promotion response, a crash) first waits until `vercel
  promote status` shows no pending promotion, then re-reads and
  restores the setting, whether or not the build became current; the
  same check follows every "promotion started" before the setting is
  logged restored, so a promotion completing late can't change the
  setting after its check. Deployment
  changes (deploy, promote, remove) are made only by the active
  recovery, the one whose reserved entry is the latest, and only
  through a single executor: one operator session at a time holds the
  recovery log's executor lease (with an epoch that increases each
  time it is taken), logs each provider call's intent before sending
  it and its outcome after, and every log append is conditional on the
  lease's holder and epoch, so a session whose lease has passed can't
  append. Before every provider call the operator re-reads the log and
  confirms its recovery is still the active one, its generation still
  the selected one, and that it still holds the lease with more time
  left than the call's own timeout, and otherwise abandons the step
  and closes that intent. Before its reserved entry exists (step 1's
  freeze, before the reservation) a recovery is in its pre-reservation
  phase: its first log entry, before any provider call, is a started
  entry with its recovery ID, and the lease it takes is bound to that
  ID. In that phase the pre-call check confirms it holds the lease and
  that no other recovery has logged a reserved entry since its started
  entry (that recovery would then be the active one), and the broker
  allows it only reads, the freeze ruleset's writes (create, update,
  and the history read), the logged disables of the Lists
  workflows that push to `main` (the writer quiescence, below, which
  runs even before any generation entry exists) and step 1's fencing
  write on an existing mark or hold (conditional on that mark or hold,
  the stored executor epoch and `lastWrite`, under the started entry's
  lease): no deploy, promote,
  removal, frontend workflow change, workflow enable, hook change or
  dispatch. The gate fallback reserves
  its generation before its deploy, as above, so it never needs more.
  A takeover in this phase continues the same recovery's phase,
  settling a journaled ruleset write by its marker (below). The
  deployment monitor, the post-release
  minimum check and the daily pruner are the only exceptions: as
  scheduled jobs that must keep working when the operator session is
  down, they remove deployments without the lease, each under its own
  run lock, but only after re-reading the log, the deployment's
  metadata and (for the monitor and the check) the logged monitor
  phase immediately before each removal (as above), the pruner only
  while the recovery log shows no recovery open, checked when the
  broker sends, and they never deploy or promote.
  Lease expiry alone can't fence a paused session, which could wake
  after its last check and still send a request, and a provider token
  handed to a session can't be fenced reliably either (a team-scoped
  Vercel token can mint more: "A team-scoped token can create only
  project-scoped tokens for projects in its team", and a sweep that
  lists and revokes them is never atomic with issuance). So no
  executor session or scheduled job holds a provider credential at
  all. Every Vercel and GitHub call goes through a provider broker: a
  separate component outside the sessions and jobs (in the recovery
  runbook's custody) that alone holds the credentials, namely one
  team-scoped token of a dedicated Vercel user used for nothing else,
  the GitHub App's private key, from which it mints its own
  installation tokens, narrowed per call to the repository and the
  permission the call needs (GitHub's table for GitHub Apps:
  administration, write, for the freeze ruleset and its history;
  actions, write, for workflows, runs and dispatch, and read for jobs;
  secrets, write, for the deploy-hook secret; contents, read, for the
  activity API and the checkout of the private frontend repository;
  checks, read, for `quality` check runs; pull requests, read, for the
  open pull requests; the App installed on the Lists and frontend
  repositories only), and the dedicated Protection Bypass for
  Automation secret for status-route reads, and the database
  credential that writes the recovery-state record for the executor
  (below). Those credentials never
  leave the broker. The CLI commands this section names (`vercel
  deploy`, `deploy wait`, `promote`, `promote status`, and
  `vercel deploy-hooks list`, `create` and `delete`) run inside the
  broker; removals never use `vercel remove`, whose agent rule ("agents
  can't approve removals with `--yes` and must pass `--confirm-name`
  after a person approves") would block the unattended jobs and whose
  project-name form removes a whole project, but Vercel's "Delete a
  Deployment" (`DELETE /v13/deployments/{id}`), and the broker refuses
  a removal request that names anything but one deployment ID; it
  builds the request itself and never passes the endpoint's `url`
  parameter (Vercel: "In case it is passed, the ID will be ignored").
  The CLI
  commands run from a checkout of the frontend at the commit the request
  names, always with `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` set to the
  team and the frontend project the broker is bound to (Vercel: "To
  use a project without a link, for example in a CI/CD pipeline, set
  both the `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` environment
  variables"), because a checkout carries no `.vercel` link and, in an
  unlinked directory, `vercel list` "lists deployments across all
  projects in the current scope". The broker takes inventories from
  Vercel's "List deployments" (`GET /v7/deployments`, filtered by the
  bound `projectId`, every item of which carries the required
  `projectId`) and leaves out any item whose `projectId` isn't the
  bound project. That listing is the only inventory, for every role:
  production listings pass `target=production` and request each further
  page with `until` set to the previous page's `pagination.next`, until
  none remains, and a page that fails makes the listing incomplete. The
  broker reads a single deployment (`GET /v13/deployments/{idOrUrl}`)
  only to resolve the URL `vercel deploy` printed to its ID, to read a
  build's state after a `deploy wait` that exited unsuccessfully, right
  before a promotion or removal, and, for every role that may make the
  rolling-release read, to supply the `readySubstate` of a `READY`
  production deployment the listing shows without one, through the
  substate sweep (below), each read fresh and metered against the
  retrieval budget like any other read, so an exhausted budget leaves
  the outcome unknown until the sweep completes; it caches only the
  immutable fields per deployment ID, and refuses one whose `projectId` isn't the bound
  project. So a second project in the same team is never inventoried,
  promoted or removed. A deployment is current only if the project read
  (`GET /v9/projects/{idOrName}`) names it as `targets.production`;
  `readySubstate` `PROMOTED` never shows it, since Vercel says that
  value "stays after a newer deployment takes production", and a
  `ROLLING` one ("a rolling release sends part of the production
  traffic to the deployment") counts as current. Every removal, by
  either job, the pruner or the executor, reads the project again right
  before it is sent, after the metadata re-read, and the broker refuses
  to remove a deployment that read names or that is `ROLLING`, and
  removes nothing when the project read fails. Vercel's schema makes
  `readySubstate` optional, in the listing and in a single
  deployment's read, so `ROLLING` alone isn't relied on: every removal
  also makes the rolling-release read (below) right before it is sent,
  and the broker removes nothing while that read's outcome isn't
  conclusive. The reads run in this order, each right before the next:
  the deployment's metadata, the rolling-release read, and last the
  project read, made with `rollbackInfo=true` (without it
  `lastAliasRequest` is "`null` in every other response, even if a
  request exists"), so a promotion that completed while the
  rolling-release read was answered shows in the project read that
  decides the removal. The broker removes nothing while that project
  read shows a rolling-release configuration (a new rollout can start
  only with one), or a running promote or rollback job: a
  `lastAliasRequest` (the last one, from any source, the dashboard
  included) whose `jobStatus` is `pending` or `in-progress` ("pending
  and in-progress mean a job is still running, while succeeded, failed,
  and skipped are final"). A final job blocks nothing by itself: its
  `toDeploymentId` is removable once the same read's
  `targets.production` doesn't name it, like any other deployment.
  `lastAliasRequest` `null` in a read made with `rollbackInfo=true`
  means no request was ever made, unless the recovery log records a
  promotion on the project, when it counts as a failed project read; a
  read without the key, or with a `lastAliasRequest` lacking a
  `toDeploymentId` or with a `jobStatus` outside those five, counts as
  failed too (the rehearsal records the answer before and after the
  first promotion). Vercel runs "only one such job per project at a
  time", and "A job that has not finished within 3 minutes of being
  requested is treated as stale and no longer blocks new requests": a
  job still `pending` or `in-progress` 3 minutes after its
  `requestedAt` is stale, keeps removals held and is alerted on; in a
  recovery the gate's own promotion supersedes it ("A new promotion
  supersedes a promotion that is still in progress"), and otherwise a
  named maintainer resolves it with a logged promotion. A promote
  answered `409 Conflict` was refused, not uncertain: the broker
  re-reads the project and sends it again, at least until 3 minutes
  past the blocking job's `requestedAt`, alerting if it is still
  refused. It sends no removal while a promotion it sent has no
  outcome or an uncertain one, and no promotion of a deployment whose
  own removal has no outcome or an uncertain one (a removal answered
  `429` was refused, and is queued for retry, not uncertain), so an
  unsettled removal of another deployment never delays a gate's
  promotion. Every production promote or rollback outside the broker
  (the named maintainers alone may make one; the rehearsal records
  which team roles can and that only they hold them) first takes the
  promotion fence: a recovery-log entry, after which the maintainer
  targets no deployment that a logged removal without a final outcome
  names, while the broker, which logs each removal before it checks for
  a fence and sends it, sends none until the maintainer logs the job
  final and releases the fence, so either the broker sees the fence or
  the maintainer sees the removal. Taking it is a log append, so it
  needs no provider call, and while the broker is down no removal is
  sent at all. A promote or rollback made without
  the fence, against that rule, can still race a removal, so every
  removal is followed by a project read made with `rollbackInfo=true`,
  repeated while a job is running or the read fails, which alerts as
  an availability incident if `targets.production` or a running job's
  `toDeploymentId` names any deployment removed (T17). Rollout
  evidence is shared, not rebuilt per removal: one substate sweep,
  journaled in the recovery log, takes a complete listing and then a
  fresh single read of each `READY` production deployment the listing
  shows without a `readySubstate`, at most 300 a minute (the other
  100 of the 400-a-minute retrieval budget are kept for reads right
  before a promotion, first, then for `deploy wait` results and
  removals' metadata reads), and resumes across runs and roles from its
  journaled results; later listings add only deployments not yet
  swept, and every entry last seen `ROLLING`, or whose read failed, is
  read again on each pass, and all of them whenever the rolling-release
  read's answer changes, so a `ROLLING` result never outlives the
  rollout. A sweep stays valid only while every project read since it
  started shows no rolling-release configuration; one that does
  discards it, and a new sweep starts, while a running promote or
  rollback job only pauses removals. Each removal still makes
  its own metadata, rolling-release and project reads in the order
  above, and counts a null rolling-release answer as conclusive only
  on a complete, valid sweep. A conclusive answer describes a finished rollout (or
  none), and the read returns the most recent release, so the
  deployments it names (v1's `canaryDeployment` and
  `currentDeployment`; v2's `baseDeployment`, "the deployment serving
  production traffic when the release started", and
  `targetDeployment`) are historical: they don't protect a deployment,
  whose removal the project read (`targets.production`) and the
  `ROLLING` check decide as for any other, so a gate's drain can remove
  them. A v1 answer naming a queued deployment (`queuedDeploymentId`)
  counts as known in progress (below) only while the project read shows
  a rolling-release configuration; once it shows none, with nothing
  `ROLLING` and no promotion pending (the broker's journal holding no
  unsettled promotion, and the project read's `lastAliasRequest` no
  job `pending` or `in-progress`; a missing or unreadable one makes
  the outcome unknown), a `COMPLETE` or `ABORTED` v1
  answer is conclusive whatever it queues, since Vercel documents no
  call that empties the queue, and the queued deployment is removed
  like any other non-current one (the rehearsal records whether v1
  keeps the field after a release ends). Vercel's schema makes
  `targets` optional and its entries nullable, so a read that answers
  `200` without `targets`, with `targets.production` missing or null,
  without an `id`, or naming a deployment the bound project's listing
  doesn't contain, while the project has a production deployment,
  counts as failed too: nothing is removed, no drain or gate is
  certified, and the job alerts. Rolling Releases must be
  off for the frontend project, with no rollout active, before policy
  reads are enabled (section 12), and the monitor and the post-release
  check alert when the project read shows a rolling-release
  configuration, or the rolling-release read (below) gives anything but
  a conclusive answer: during a rollout Vercel doesn't promote another
  deployment ("The active rolling release must be resolved (either
  completed or aborted) before starting a new one"), so a gate couldn't
  replace it. A recovery that finds Rolling Releases enabled, or a
  rollout active, logs it, and before the gate is promoted a named
  frontend maintainer aborts any rollout known in progress (or waits
  out one `PROMOTING`) and turns Rolling
  Releases off for the project, both logged, and a project read must
  then show no rolling-release configuration before the gate is
  promoted (otherwise the gate's own promotion could start a staged
  rollout, which an abort alone doesn't prevent while the setting
  stays on); an unknown outcome of the rolling-release read doesn't
  delay that promotion, only the gate's certification.
  The project read alone can't show the second: its `rollingRelease`
  holds only configuration (`target`, `stages`,
  `canaryResponseHeader`), so the rollout's state comes from Vercel's
  "Get the rolling release for a project"
  (`GET /v2/projects/{idOrName}/rolling-release`: "Return the project's
  most recent rolling release, from whichever rolling releases version
  owns the project"), whose answer names the owning `version`. Its
  answer has one of three outcomes. Positive evidence of a rollout
  decides first: any deployment seen `ROLLING`, on any listing page or
  single read, makes the outcome known in progress, whatever else
  failed. Otherwise: conclusive is `200` with, for `v1`, a `state` of
  `COMPLETE` or `ABORTED` (with a `queuedDeploymentId` only as above),
  or, for `v2`, a
  `status` of `COMPLETE` or `ABORTED`, or, for either,
  `rollingRelease` null together with a complete listing (above) in
  which every `READY` production deployment carries a `readySubstate`
  and none is `ROLLING` (v2's null means none "started in the last 90
  days", so it alone doesn't rule out an older rollout, and the
  optional substate is evidence only where it is present; a single
  deployment read may supply a substate the listing omits). Known in
  progress: `ACTIVE`, v2's `PROMOTING` ("the last stage passed and the
  target deployment is being promoted to production"), a v1 answer
  naming a `queuedDeploymentId` while a rolling-release configuration
  shows, or any deployment seen `ROLLING`; a named frontend maintainer
  aborts it and turns the configuration off (logged), or waits it out,
  before the gate is promoted. A `COMPLETE` or `ABORTED` v1 answer
  naming a queue has nothing to abort (Vercel's abort acts on an
  active release): the maintainer only turns the configuration off,
  logged, and the project read, the rolling-release read and a
  complete listing are repeated before the gate is promoted. Unknown: an error, a
  timeout, any other version, or a null with the listing incomplete or
  a `READY` production deployment whose substate no read shows; it
  delays only the gate's certification (and every removal), and the
  gate is promoted once a project read shows no rolling-release
  configuration. The rehearsal records whether Vercel returns
  `readySubstate` for `READY` production deployments; if it doesn't,
  a null stays unknown and policy reads aren't enabled (section 12)
  until a maintainer establishes a conclusive answer, logged. The
  monitor and the post-release check alert on any outcome but a
  conclusive one. The v1 read
  (`GET /v1/projects/{idOrName}/rolling-release`) isn't used, because
  it doesn't cover a project v2 owns. Vercel doesn't document the
  answer for a project with the feature off, so the rehearsal records
  it, and an answer other than a conclusive one is handled as known in
  progress or unknown, as above. A gate's drain is certified only once the project read shows
  the gate as `targets.production` and no deployment `ROLLING`, and the
  rolling-release read is conclusive. Vercel's limits bound
  every role together: "Deployments list per minute" (1,000 per 60 s
  per user), "Deployments retrieval per minute" (500 per 60 s per user)
  and "Deployments deletion per ten minutes" (200 per 600 s per owner,
  so shared with the team's other projects). The broker meters each
  across all roles below its limit (at most 800 list and 400 retrieval
  calls in any minute, and at most 150 deletions in any ten minutes for
  drains, cleanup and pruning, the rest kept for the monitor's and the
  post-release check's removals of unexpected deployments, which are
  prompt only while the team's deletion quota has capacity: another
  project can exhaust it, and then such a removal stays outstanding and
  alerted on, across runs, until the window resets, T17); a call over
  its budget waits, and a `429` keeps the call outstanding and retries
  it after the window resets (Vercel: once a limit is hit, "it will be
  reset after the Duration has expired"). Removals are resumable
  batches journaled in the recovery log: a run that ends with removals
  left carries them to the next, and a gate or restore step that needs
  earlier deployments gone isn't logged drained until a complete
  listing shows them gone. Production deployments of the frontend are
  pruned to at most 100 before policy reads are enabled (section 12)
  and brought back to at most 100 at the end of each successful run of
  the daily pruner (the current deployments, the project's
  `targets.production` and any `ROLLING` one, count toward the 100, and
  the newest non-current ones fill the rest), which has its own heartbeat alert after 26 hours
  without a successful run, with an alert whenever a listing counts
  more than 150. The cap holds only at the end of a run, not
  continuously: deployments accumulate between runs, the pruner pauses
  during recoveries, and a current deployment (an older Instant
  Rollback target included) is never removed, whatever its age. So the
  inventory and the removals are separate: the inventory is complete
  once a complete listing is, within the list budget, and the removals
  have no unconditional time bound. With the deletion quota free,
  removing N outstanding non-current deployments, N being the count the
  listing shows (not 100), takes one ten-minute window per 150 of them,
  once a valid substate sweep exists: a sweep costs one retrieval per
  `READY` production deployment listed without a substate, so S such
  deployments add about S / 300 minutes before the first removal (501
  add 2 minutes), and each removal then costs one retrieval for its
  metadata, taken from the kept 100 a minute, so retrievals don't
  bound it below the deletion quota;
  deletions by the team's other projects take from the same quota and
  lengthen that for as long as they continue (T17). A gate isn't
  logged drained meanwhile, so this costs time, not safety. Vercel says agents "must get a person's approval before
  passing `--confirm-name`" to `deploy-hooks delete`, so each deletion
  needs the operator's logged approval naming that hook's ID, which
  the broker checks before it sends. Sessions
  and jobs authenticate to the broker with their own identities (each
  scheduled job its own; each operator session one the broker binds to
  the lease epoch it holds), and for every request the broker
  enforces:
  - the role's operation allowlist: every role that may read the
    project (the monitor, the post-release check, the pruner and the executor) may
    also make the rolling-release read (above); the deployment monitor may list
    deployments, read the project, read one deployment's metadata and
    remove one; the post-release check may list deployments, read the
    project, read one deployment's metadata, read status routes, read
    the runtime minimum, `LAUNCH_MIN_GENERATION` and the filtered
    variable listing, and remove a deployment; a provisioning request,
    authenticated as a named maintainer the broker lists for it and
    logged, may make the filtered variable listing, the one `POST`
    that creates `LAUNCH_MIN_GENERATION`, a decrypted read of exactly
    one candidate ID (one the listing shows with that key, only the
    Production target, Config type and the request's intent ID in its
    `comment`; any other ID refused), read, create or re-create the
    runtime-minimum item (below, with `LAUNCH_MIN_GENERATION`'s
    provisioning; only in the batch form given with the runtime
    minimum), and make the generation-0 bootstrap's two writes
    (the bootstrap described with the recovery-state record: the inactive insert with the record's
    fixed `_id`, executor epoch 0 and `lastWrite` set to its journal
    entry ID, and the activation conditional on `active` false and that
    `lastWrite`, each majority-acknowledged and confirmed by a
    linearizable read, both refused once the recovery log holds a
    finalized generation 0), and nothing else; an executor
    whose recovery is open may make the same re-creations of
    `LAUNCH_MIN_GENERATION` and the runtime-minimum item under its
    lease, with the same provenance and floors, so a missing input
    never forces a recovery to be closed first; the refresher may read and conditionally write the
    runtime-minimum item (only in that batch form) and read `LAUNCH_MIN_GENERATION` and the
    filtered variable listing (below); the daily
    pruner may list deployments, read the project and one deployment's
    metadata, and remove a non-current production deployment it doesn't
    keep (it keeps 100 in all: every current deployment, then the
    newest non-current ones), only while no recovery is open in the recovery log
    (checked when the broker sends); the executor may, once its recovery has a
    reserved entry, make every call the recovery names: `vercel
    deploy`, `deploy wait`, `promote`, `promote status`, the
    project-bound listing, the project read, a deployment's metadata read, a removal by deployment ID, status-route
    reads, the runtime minimum's read and conditional write,
    `deploy-hooks list`, `create` and `delete`; the frontend project's
    read and exactly two settings writes
    (`PATCH /v9/projects/{idOrName}` with only
    `autoAssignCustomDomains` and `commandForIgnoringBuildStep`); for
    exactly one environment variable, `LAUNCH_MIN_GENERATION`
    (Production), its decrypted read by its bound ID
    (`GET /v1/projects/{idOrName}/env/{id}`; the project's list
    endpoint returns `encrypted` values still encrypted), its edit
    through `PATCH /v9/projects/{idOrName}/env/{id}` with a body
    carrying only `value` (the endpoint also accepts `key`, `target` and
    `type`, which the broker refuses), sent only after that read and
    only to a value not lower, and, while its recovery is open, its
    re-creation as the provisioning operation makes it (the filtered
    listing, the one `POST` carrying the executor's intent ID in its
    `comment`, and the decrypted read of exactly one candidate ID),
    plus the runtime item's create and re-create with `create` and
    `If-Match` (every runtime-minimum write only in that batch form);
    the recovery-state record's
    conditional writes (the epoch raise, the publication update, the
    restore upsert and the hold clear), each conditional on the
    record's executor epoch and `lastWrite` (below);
    and the GitHub calls above (ruleset writes and history, workflow
    disable and enable, runs, jobs, run cancellation, re-runs of
    `quality` and dispatch, the deploy-hook secret, activity, check runs
    and open pull requests), the jobs' calls all included; before that,
    only the pre-reservation calls above. A write to any other project
    field or variable is refused. Anything else is refused, so role
    boundaries don't rest on Vercel's token scopes (a team token
    reaches every project in the team); the rehearsal runs the whole
    allowed and refused matrix for each role;
  - for the executor, that the request carries the current lease
    epoch, that the lease's holder is the requesting session, and that
    the lease is unexpired with more time left than the call's own
    timeout, all checked against the recovery log when the broker sends
    the call, not when it was asked (so a session paused after its own
    check that resumes after its lease expired is refused, even before
    any successor takes the lease); for a scheduled job, that the request
    carries the job's current run number, likewise checked when it
    sends.
  Each scheduled job runs one run at a time: a run starts only by
  taking the job's lock in the recovery log, which carries an
  increasing run number and expires (within 50 s for the monitor and
  the post-release check, inside their one-minute cadence and the
  monitor's two-minute missed-check limit; within 4 minutes for the
  refresher, inside its 5-minute cadence; within 30 minutes for the
  daily pruner), so a crashed run doesn't
  block the next one. At send the broker requires the request's run
  number to be the job's current one and its lock unexpired (checked
  against the recovery log when it sends), and every log append a job
  run makes is conditional on the same, so a run paused past its
  lock's expiry can't act, whether or not the next run has started,
  and the re-reads before each removal stay. At
  send the broker also checks the job's logged phase still allows the
  call, so no removal is sent after the monitor is logged stopped. A
  new run, before its first removal, settles every journaled call of
  an earlier run that has no outcome or an uncertain one (from a
  complete listing), so a replacement never starts on top of a removal
  whose result it doesn't know. Stopping a job (the monitor at
  release) invalidates its current run number at the broker and waits
  for any call already sent to return, journaled, before it counts as
  stopped; a removal that timed out or whose answer was lost stays
  outstanding across the stop and is settled from a complete listing
  before the release goes on.
  The broker journals durably, in the recovery log, never on its own
  host: before each send it writes an entry
  (role, epoch or run number, request, "sending") and after it the
  outcome, so a broker that crashes and restarts treats every entry
  without an outcome as uncertain. Both journals, the broker's and
  break-glass's, hold only an allowlisted schema: the operation's name,
  the role, the epoch or run number, resource IDs (deployment, project,
  variable, hook, ruleset, workflow and run IDs, a token's non-secret
  name and ID, a key's SHA-256 fingerprint), the entry's own ID (which
  ruleset markers name), the expected-deployment intent ID, the
  intended non-secret value of a variable or setting write
  (`LAUNCH_MIN_GENERATION`'s generation, the two settings' values) or a
  record write (its generation and epoch), a digest of the request
  body, and the outcome's status, IDs, timestamps and `expires_at`;
  never a token, key, bypass secret, database password or connection
  string, hook URL, `Authorization` or
  `x-vercel-protection-bypass` header, or a token-issuing response
  body. A hook is journaled by its ID and a digest of its URL; the URLs
  themselves, which are credentials, stay in the broker's secret store,
  and a hook whose URL is lost is rotated. The build's project-level
  minimum, `LAUNCH_MIN_GENERATION`, is a Config variable, Production
  only, since the broker reads it before every write (Vercel: Secret
  values "are write-only after saving", and "You cannot convert a saved
  Secret to Config in place"). It is created at 0 in F-LAUNCH's release
  steps, before the first production build that needs it, by a
  provisioning operation the broker accepts outside any recovery (an
  open recovery's executor makes the same re-creation under its lease;
  no
  reserved entry or lease needed, and no bound ID yet): a named
  maintainer's logged request, which the broker sends
  (`POST /v10/projects/{idOrName}/env` with `type` `encrypted` and
  `visibility` `config`, Vercel's form for a readable Config value, a
  `comment` naming the request's intent ID, and
  never `upsert`, which would "Allow override of environment variable
  if it already exists") only after a complete listing of the project's
  variables (`GET /v10/projects/{idOrName}/env`, whose metadata names
  every key; the broker passes the operation and the alerting jobs only
  this key's entries' ID, type, target, visibility and comment) shows the key
  absent, and it binds the returned ID. A
  create whose answer is lost is settled by the same listing: exactly
  one variable with that key, only the Production target, Config type,
  the intent ID in its `comment` and the intended value (read by its
  ID) is bound; none means the create is sent again; anything else is alerted
  on. A `201` reply settles the create only when its `created` names
  the variable's ID and `failed` is empty: Vercel's schema requires only
  `failed`, so any other `201` is settled by the listing like a lost
  one. The same provisioning operation creates the runtime-minimum
  item at generation 0, with a fresh refresh time, once a
  management-API read shows it absent, before the first production
  build, with Global Config's `create` operation ("The `create`
  operation needs a new key"; "If any operation fails, the entire
  batch fails") and `If-Match` set to the digest it read, never
  `upsert`, so a delayed create can't overwrite a newer raise; a lost
  answer is settled by re-reading the digest and then the item; and if the item is later found missing, it re-creates it at
  the highest minimum the recovery log records as raised, never lower,
  so the refresher (which never creates a missing item) can resume.
  Until then instances fail closed (a missing item is a failed read)
  and the refresher alerts, while the operator's gate, restore and
  re-gate builds still build (above), so losing the item and the
  record together still leaves the gate deployable. If `LAUNCH_MIN_GENERATION` is ever found missing, ordinary production builds fail closed (an operator build goes on with its operator minimum, above) and the
  same operation restores it at the highest value the recovery log
  records as persisted, never lower; one found with another
  type or target, or a second variable with that key, is alerted on and
  never adopted, and a maintainer deletes it in the dashboard before the
  create runs. Writes to it and to the two project settings are
  serialized per resource like GitHub writes (below): while one has no
  outcome or an uncertain one, the broker sends no other write to it
  until the call timeout has passed and a read has settled it. Vercel
  documents no precondition for the edit, so a write that lands even
  after its timeout could still lower the value: the refresher reads
  the variable on every run, and the post-release check every minute
  while it runs, and each alerts when it is below the highest value the
  recovery log records as persisted; the operator then raises it again
  through the broker. The build doesn't rely on the variable alone: a
  production build also reads the runtime-minimum item's minimum
  (through the same SDK with `consistentRead: true`, which "will bypass
  all caches and hit the origin directly", and `staleIfError: false`,
  so a cached older generation never stands in for it; its refresh
  time ignored) and compiles in the highest of the three
  values (the variable, the operator minimum and the runtime minimum).
  An ordinary production build fails if that read fails or the item is
  missing; a gate, restore, re-gate or recovery build, which carries a
  valid `LAUNCH_OPERATOR_MIN_GENERATION` (its recovery's own
  generation), logs the failed read, or a missing or invalid
  `LAUNCH_MIN_GENERATION`, alerts, and goes on with the inputs it has,
  so a missing item, a missing variable or a Global Config outage never
  blocks the gate. The
  item is created at generation 0, with the refresher running, before
  the first production build (section 12), by the provisioning
  operation above. The runtime minimum is raised
  before the variable is persisted and only ever upwards, so a late
  write that lowers the variable never lowers the compiled-in minimum
  of a build whose origin read succeeded; an operator build that goes
  on without that read carries its recovery's own generation instead.
  The compiled-in minimum is defence in depth, not the guarantee:
  every instance also reads the runtime minimum with every
  recovery-state read, with its freshness proven, and refuses a record
  below it (above). Only one broker instance is live at
  a time, fenced by its own instance number in the recovery log: a new
  instance takes the next number and waits out the previous
  instance's longest call timeout before sending, and the broker
  refuses to send under a number that isn't the latest. That check
  alone can't fence an old instance suspended between its check and
  its send, and it holds the credentials, so unless the old process or
  host is confirmed terminated, the new instance replaces the old
  credentials and gates each provider separately, so a slow one never
  holds up the others: Vercel calls once a new Vercel token is created
  and the old one deleted and proven refused (the rotation rule below),
  and status-route reads once the old instance's bypass secret is
  revoked and a new one created; record writes once the broker's
  database user is re-created, in order: deleted (on Atlas through the
  Atlas UI or Administration API, which manage database users there),
  Atlas's cluster status showing the change applied ("Atlas returns
  **Applied** if it completed adding a user to, or removing a user from,
  your cluster. Atlas returns **Pending** if it's still making the
  requested user changes"), a login with the old password refused, then
  created under the same name with a new password and shown applied
  again (the new instance writes with the new password); and GitHub writes once a new App key
  is generated and the old one deleted (its fingerprint gone from the
  App's key list) and the old host is confirmed terminated: if it can't
  be stopped, it is deleted at its hosting provider and shown gone by
  that provider's API. Re-creating the user, not only changing its
  password, matters: MongoDB re-checks a connection's user at the start
  of every request and drops it only when the user is gone or its ID
  has changed, and an updated user keeps its ID (MongoDB r7.0.14
  source: `authorization_session_impl.cpp:177–202, 734–741`,
  `authorization_manager_impl.cpp:472–476`), so a password change alone
  leaves the old instance's open connections authenticated. Even a
  re-created user is credential retirement, not the fence, and nothing
  here claims it makes record writes exclusive: an open connection
  loses its authority at its next request only once that node's user
  cache drops the old user (`reacquireUser` returns a valid cached
  user without comparing IDs, `authorization_manager_impl.cpp:451–457`;
  a `mongos` checks for stale users every
  `userCacheInvalidationIntervalSecs`, "the interval (in seconds) at
  which the mongos instance checks to determine whether the in-memory
  cache of user objects has stale data", default 30,
  `user_cache_invalidator_job_parameters.idl:37–47`), and a node that
  can't refresh keeps the old privileges (on an unrecognized error
  MongoDB will "assume that it's transient, and continue working with
  the out-of-date privilege data", `authorization_session_impl.cpp:765–775`).
  So the re-creation is logged as the old password's retirement, never
  as proof that the old sender has stopped, and a late record write of
  the old instance is kept out by the write ID (below) alone, whatever
  connections it still holds. No waiting period can stand in for the termination on the
  GitHub side: a token request is authenticated by a JWT signed with an
  App key ("You can remove a lost or compromised private key by
  deleting it"), a JWT's `exp` is "no more than 10 minutes into the
  future", after which it "can't be used to request an installation
  token", and a token "will expire after 1 hour", but GitHub documents
  no bound between a request's authentication and the token's issue,
  so a request the old instance sent before the key's deletion could
  still yield a token later. Only the old host's termination ensures
  no such token reaches a sender (a token is returned only on the
  connection that requested it).
  The broker carries out each takeover itself, as one serialized step:
  it stops forwarding the old epoch's requests, waits until every call
  it already sent has returned or timed out, journals each call with
  its originating epoch, request and outcome (a timeout or a lost
  answer is journaled as uncertain), and only then appends the new
  lease epoch and accepts the successor's requests. A request from a
  superseded session that arrives later is refused, and every call
  sent before the takeover is in the journal (with an outcome, or as
  uncertain if the broker restarted meanwhile), so the successor
  settles it (below) instead of discovering it; a journaled dispatch
  with an uncertain outcome counts as a possibly accepted submission
  (the catch-up's rules, below). The recovery
  log fences the broker's sends, but a write can reach MongoDB after
  its send was checked, so the recovery-state record carries the
  executor epoch and a write ID too. Every
  lease holder, the first included and the break-glass epoch too, sets
  the record's executor epoch to its own before its publication
  update or hold clear, and before its restore upsert when the record
  exists (a majority-acknowledged write conditional on the stored epoch
  being missing or not higher and on `lastWrite`, below, confirmed by a
  linearizable read; at an equal epoch it only renews `lastWrite`, so it
  is also the fencing write below). When the
  record is missing an update matches nothing, and an epoch-only insert
  would create a record without the generation the restore upsert's
  condition needs, so the complete restore upsert is itself the write
  that installs the epoch, atomically with the generation and the rest
  of the record, confirmed by the same linearizable read. Logging and
  the gate fallback don't wait for any of it, so a takeover while
  MongoDB rejects writes still reserves and gates. The publication update and the hold's clearance are both
  conditional on the record's executor epoch being the writer's own
  (and the publication update on `active: true` too, so it never
  rewrites an inactive record, which the restore procedure handles),
  and the restore upsert sets it to the writer's own and requires the
  stored one to be missing or not higher (a backup brings back an
  older epoch, and a missing record has none), so a predecessor
  paused before any of them matches nothing once the successor's epoch
  is stored (an insert can land only onto a record lost again, below), unless a restore brings back the predecessor's own epoch
  (a backup taken while it held the lease). The write ID closes that case. Every
  write to the record (the executor's four, the bootstrap's two and a
  mark publication)
  sets `lastWrite` to its own journal entry ID (the mark writer, which
  keeps no journal, uses a random 128-bit ID it generates), which is
  unique and never reused, and every executor write is also conditional on
  `lastWrite` still holding the value of the linearizable read it acts
  on (for the restore upsert's insert, which only follows a read that
  found the record missing, on its fixed `_id` being free). A write of an earlier epoch, even one MongoDB admits
  long after its `maxTimeMS` (which, like `killOp`, stops an operation
  only "at the next interrupt point"), one still in transit, or a
  retry, therefore matches only a record whose `lastWrite` is the value
  that writer read: so it lands either before the successor's next
  record write, which then fails its own condition, re-reads and
  treats the landed write like any other (a clearance by step (c)'s
  rules), or never, since the successor's write leaves a `lastWrite` no
  earlier writer read. That holds for updates; an insert matches
  whenever the record is missing, so a delayed one can land only onto a
  record that was lost again, which the settlement rule below covers. A restore can bring back an old `lastWrite`
  together with the predecessor's own epoch, so a late write can still
  match a restored record, but only until the operator's first record
  write after the restore, which every restore requires before the
  hold is relied on, and only while policy reads are off (the restore
  runs behind the gate); that write then fails its condition and the
  operator re-reads. The fence therefore needs no proof that earlier
  writes have ended, no listing or killing of operations, which Atlas
  doesn't offer on every tier, and no database user or role
  management, which Atlas doesn't offer as database commands. The
  broker's driver runs with retryable writes off, and a retry is a new
  journaled send under the current epoch. The executor's record writes
  (the epoch raise, the publication update, the restore upsert and the
  hold clear) go through the broker, which alone holds a database
  credential that can change the record other than through a mark
  (below), checks the epoch at send as for any executor call, and
  journals them. Its takeover step appends the successor's epoch at
  once, so the successor can reserve, log and gate even while MongoDB
  is unreachable; its record writes wait only for MongoDB. A journaled
  record write without an outcome is settled by a linearizable read:
  `lastWrite` equal to its entry ID means it landed; otherwise the
  record's contents decide, a record showing the write's effect (a
  cleared hold, a published generation) counting it as landed and
  superseded, and anything else as not landed, which the write ID makes
  safe for an update (it can land later only before the successor's
  next record write, which then fails and re-reads). A late insert
  isn't fenced that way: it matches whenever the record's `_id` is
  free, so a delayed restore insert of `G` can land after `G + 1` was
  published and the record was then lost a second time. It creates a
  record at `G`, below the runtime minimum (raised to `G + 1` before
  `G + 1`'s hold is released), which every instance refuses as below
  its effective minimum, failing closed, and which the operator
  handles as record loss (the restore procedure without step 2, above),
  never as a valid state; if it lands while `G + 1`'s procedure is
  still open (before the raise to `G + 1` and its freshness wait
  complete, which precede the hold's clearance), the record it creates
  carries `G`'s hold mark, so instances stay factory-only, and that
  operator's next conditional write fails, and the re-read finds a
  generation below its own and follows the resume rules. So no guarantee here rests on a late insert being impossible. After any restore job completes or is found,
  the operator's first record write is that fencing write, raising
  the executor epoch again (or, when the backup already holds the
  operator's own epoch, only renewing `lastWrite`), and the gate stays
  in force until it is read back. The operator also sends the fencing
  write before relying on a mark or hold it didn't write in this
  attempt: at the start of a recovery that finds the record already
  marked (recovery step 1), and after any of its own record writes
  whose outcome was uncertain. It is then conditional on that mark or
  hold still being present too, so a late write of an earlier attempt
  (a hold clear that timed out, say) can't remove it afterwards; if it
  is already gone at a recovery's start, the operator publishes a mark
  (step 1) before going on. After an uncertain hold clear, step (c)'s
  read decides first: a hold gone with no newer mark is the clearance,
  logged as step (c) says, with no fencing write and no new mark; only
  a hold still present is fenced, and if that fencing write then
  matches nothing, the operator returns to step (c)'s read. Break-glass sends record writes with
  the database credential it set (below), under its own epoch, under
  the same conditions. A successor that takes over a restore before its upsert
  is logged done first settles that upsert by the restore resume rules
  (below): after its fencing write, a record that is active and shows
  the logged generation `G` with the logged fence and floor, with no
  restore since, means `G` was published, and the successor keeps `G`,
  writes the record no further and releases the hold. Only when that
  isn't confirmed, or another restart condition of those rules applies,
  does it reserve a strictly higher generation for its own upsert (the
  resume's restart at `G + 1`), so a paused predecessor's update for
  the old generation never matches after the successor's write, and its
  insert can land only onto a record lost again, as the settlement rule
  above describes. If step (c) finds the hold mark with
  a lower executor epoch (a restore job replaced the record), the
  operator raises its epoch again before retrying step (b). A write of
  the predecessor's that landed before the successor's epoch was
  stored is read by the successor's resume like any other (a
  clearance by step (c)'s rules).
  Marks are published through a separate mark writer, so neither the
  frontend's instances nor the operator hold a credential that can
  change anything else in the record: a small service outside the
  frontend project and outside the broker, holding the only other
  credential that can write the recovery-state collection, with one
  operation, publishing a mark with the conditional update defined
  above, which sets only the mark and `lastWrite`. It checks no lease
  or epoch, so publishing a mark (detection, recovery step 1) still
  needs neither the lease nor the broker. Instances and the operator
  call it with their own credentials. The recovery-state collection
  lives in its own database, and the frontend's `MONGODB_URI` user has
  only `find` there and no database-wide or any-database write role
  (Atlas: "If you assign multiple roles to a user and those roles
  grant conflicting permissions for an object, Atlas honors the highest
  permissions within any role", so a narrower role can't subtract from
  a wider one); its write access is granted per database or collection
  for the frontend's own stores (an Atlas custom role, set through the
  Atlas UI or Administration API). Before policy reads are enabled
  (section 12) the frontend's production database user is shown to
  meet this (its effective roles read back), with Preview and
  Development on separate credentials that can't read or write the
  recovery database; a user that doesn't is replaced by a restricted
  one and its connection string retired from every environment.
  Every Atlas step in this section (the custom roles, the broker's and
  break-glass's user deletion and re-creation, the cluster status
  showing each applied, and the Activity Feed evidence) needs Atlas
  console or Administration API access for VinuChain, which is a
  prerequisite of policy reads too
  ([VinuSwap-Frontend #222](https://github.com/VinuChain/VinuSwap-Frontend/issues/222)). The mark writer has its own health
  check, covering its credential and its MongoDB reachability without
  publishing a mark, alerting within 2 minutes. A mark-writer outage
  is a failed mark write (the gate fallback above), and its credential, like the
  broker's, is outside the executor's fences (T17).
  GitHub writes are serialized per resource and journaled with their
  epoch: every write
  is attributed to the App ("API requests made by an app installation
  are attributed to the app"), so the App as actor can't tell one
  epoch's write from another's. Each ruleset write the broker sends
  therefore sets the ruleset's `name` to its base name plus a marker
  naming the lease epoch and the journal entry, and a history version
  records the ruleset's whole `state`, its `name` included, so every
  version is matched to exactly one journal entry by its actor (the
  App) and its marker, never by time, and each marker matches at most
  one version. A version whose actor isn't the App, or whose marker no
  journal entry holds or an earlier version already matched (a human
  edit keeps the previous name), starts another recovery. While a
  journaled write to a resource has no outcome or an uncertain one,
  the broker sends no other write to that resource, except a secret's
  corrective re-install (below), which is exempt from this rule and
  from the handback's reads-only phase. A ruleset write is
  decided when the history shows a version with its marker, or,
  failing that, once the broker's call timeout has passed since the
  send and a later history read still shows none; a workflow-state
  write is decided by a re-read after that timeout (a late workflow
  enable is found and reversed before publication, since the
  successor re-reads the workflow states first, below). A secret write
  can't be decided by reading: GitHub returns a secret's metadata, not
  its value. An uncertain secret write therefore stays uncertain, and
  the secret is logged pending re-install, a durable state in the
  recovery log. Once the uncertain write's call timeout has passed, the
  corrective re-install, under the current epoch (the successor's, after
  a takeover or handback), writes the currently intended hook URL
  idempotently and is retried until acknowledged. Acknowledgement
  settles the entry as installed; functional verification is a separate
  step that comes later, because GitHub doesn't run a disabled
  workflow: the release requires the acknowledged installation before
  it restores the workflow's state, and then, for a workflow it
  re-enables, the catch-up's dispatched run must post to the hook
  successfully (its `curl --fail-with-body` step) and produce a
  verified deployment of the tip. A workflow that was disabled before
  the recovery stays disabled and no run can verify the secret, so the
  release logs it installed but unverified, under the named
  maintainer's logged exception (below), and the first run after
  someone enables the workflow verifies it. A crash between installation
  and enablement resumes from the log: the installation is logged, so
  the resume enables and verifies. Any later deploy-workflow
  run whose hook POST fails alerts, and the operator re-installs the
  intended URL, so an earlier write that lands late is detected and
  repaired; and
  a version with that marker appearing even later is attributed to
  that entry and checked against the state the procedure needs before
  publication or the hold's clearance, never adopted as a fresh
  disable. The broker
  uses one long-lived team-scoped Vercel token, so routine operation
  stays far below Vercel's limit on token creation ("Token creation per
  hour", 32 per 3,600 s); a burst of failed attempts that reaches it
  waits for the window, alerted. A named maintainer, signed in as the dedicated
  user, creates it through Vercel's "Create an Auth Token"
  (`POST /v3/user/tokens` with the team's ID), sent with a temporary
  Full Account token bound and retired as below, and rotates it the
  same way, on a schedule or on suspicion, deleting the old token
  (each creation and rotation logs the token's non-secret name, unique
  to that creation, its ID and its expiry in the recovery log, bound as
  below, and each App key
  generated or deleted logs its SHA-256 fingerprint, which GitHub shows
  for each key in the App's settings, so a later absence check has
  something to match); the rotation counts as done only once a probe that
  succeeded with the old token before the deletion (the same in-scope
  read) returns Vercel's token-specific refusal, `403` with
  `"invalidToken": true` ("The token is wrong, expired, or deleted"),
  logged. A `429`, a `403` with `"missingToken": true`, a scope denial,
  a timeout or any other answer leaves the rotation outstanding.
  Every Vercel token issued here (the broker's, break-glass's, their
  replacements and each temporary one) is bound at issue, before it is
  used or its logged ID is relied on. A temporary Full Account token is
  bound by its own `GET /v5/user/tokens/current` and `GET /v2/user`
  reads (below). Every creation carries a finite `expiresAt` (Vercel's
  creation body makes it optional, and a token without one would never
  expire): for the broker's token at most 90 days, and for
  break-glass's the longer of the expected break-glass and 25 hours
  (the 24-hour acceptance floor plus an hour for issuance), retired at
  handback whatever remains. The broker's health check
  alerts 14 days before the broker token's returned `expiresAt` (the
  one in its creation answer, not the requested one), so it is rotated
  in time. Before each attempt the maintainer logs the
  attempt with its unique name and intended expiry; an attempt whose
  answer is lost or uncertain is never resent but closed as possibly
  issued, and the next attempt uses a new name. A possibly issued
  token is tracked and alerted on: the maintainer looks for its unique
  name on the Account Tokens page daily, deletes it there if it shows,
  and confirms it gone; the tracking closes only then, or once its
  requested expiry has passed, the rehearsal has shown that Vercel
  honours a requested expiry, and a lookup after that expiry finds no
  token with that name. A team-scoped token is bound by its creation: that
  call's answer carries the token's metadata and its value together
  (`token` and `bearerToken`, both required; "The `bearerToken`
  property is only provided once"), so the escrow tooling stores the
  value with the `token.id` from the same answer and logs that ID,
  never a typed one, and accepts the token only if the same answer's
  `token.scopes` holds exactly one scope, of type `team` with the
  team's ID, its `token.expiresAt` is present, no later than requested
  and far enough ahead (for the broker's token at least 30 days, so
  the 14-day alert is never already due at acceptance; for
  break-glass's at least 24 hours and covering the expected
  break-glass), and an in-scope read made with it succeeds, logged as
  its probe baseline; this holds for every team-scoped token, the
  first broker and break-glass tokens included, and a working token is
  retired only after its replacement passes. A token whose answer is lost is handled as possibly issued
  (above); one whose answer fails these checks is never used and is
  retired: it deletes itself (`DELETE /v3/user/tokens/current`, where
  "current" "invalidates the token that the HTTP request was
  authenticated with"), or, if that is refused (`401`, `403` or
  `404`), the bound temporary Full Account token deletes it by the
  `token.id` from the same answer (never typed, so never a working
  token's); either way its retirement is confirmed by the metadata read
  of that ID (`404`, or `revokedAt` set, made with the temporary token,
  below), which needs no earlier successful probe, so a token that
  could never make an in-scope read is still shown retired, and a
  working token is never deleted in its place. A `429`, a `5xx` or a
  timeout on a read or a deletion is retried and never counts as a
  mismatch; a creation is never retried (above). The rehearsal shows
  that this call with the team's ID yields a team-scoped token with the
  requested expiry, and records whether a team-scoped token can delete
  itself; if the first fails, policy reads aren't enabled (section 12)
  until it doesn't. Every permission boundary
  between roles is the broker's own allowlist, not a provider scope:
  the team token itself reaches every project in the team. While the
  broker is unavailable no deployment change or GitHub write proceeds,
  and the refresher can't write, so in normal operation every instance
  fails closed to factory-only once the last refresh time passes the
  freshness bound plus the skew allowance (about 16 minutes); the
  broker has its own health check, alerting within 2 minutes of an
  outage, ahead of the refresher's 7-minute heartbeat. Publishing a
  mark (recovery step 1, a MongoDB write) needs neither the lease nor
  the broker, so a broker outage never delays it. The broker has a
  rehearsed break-glass path, which is itself a logged takeover: a
  second named maintainer, using an escrow that holds the dedicated
  Vercel user's full sign-in (its sign-in method, not only recovery
  codes, which Vercel describes as letting "you sign in if you lose
  access to your authenticator app or passkey") and the GitHub App's
  settings (an App manager's sign-in) and the database's administrative
  sign-in (for Atlas, a project owner's), first disables the broker: it
  stops the broker's host, deletes and re-creates the broker's
  database user under the same name with a new password (through the
  administrative sign-in, the old password shown refused by a
  connection attempt, or, when that password was lost with the
  broker's disk, the deletion and re-creation shown in the project's
  Activity Feed, where "Atlas audits the creation, deletion, and
  updates of both temporary and non-temporary database users", each
  step shown applied in Atlas's cluster status before the next, in the
  order above; while the database is unreachable this is logged
  pending, and break-glass sends no record write until it is logged
  done, but nothing else waits for it), deletes its Vercel token on the Account
  Tokens page and confirms it refused by the probe rule, or, when the
  old token's value isn't available (it never leaves the broker),
  confirms it gone by its logged ID: Vercel's "Get Auth Token Metadata"
  (`GET /v5/user/tokens/{tokenId}`, for "an authentication token
  belonging to the currently authenticated User") answers `404`
  ("Token not found with the requested `tokenId`") for a deleted token,
  or returns it with `revokedAt` set. A listing doesn't stand in for it:
  "List Auth Tokens" (`GET /v6/user/tokens`) lists only `kind` and
  `status` as parameters in the API reference, while Vercel's
  access-token guide says to "pass its value as the until query
  parameter to request the next page"; with the two documents
  disagreeing, the per-ID read stays the acceptance rule, and a
  listing is at most a cross-check. Both answer for
  the authenticated user's own tokens, and the only standing token
  here is the one being retired, so the maintainer,
  signed in as the dedicated user, creates a temporary Full Account
  token on the Account Tokens page with the shortest expiration
  offered, logs its name, ID and expiry, first confirms it with `GET /v5/user/tokens/current` (the
  `tokenId` "current" "returns the metadata for the token that the
  current HTTP request is authenticated with") returning its logged
  ID and `GET /v2/user` ("Retrieves information related to the
  currently authenticated User") showing the dedicated user, uses it
  only for the reads, the token creation and the deletions it was made for, and accepts the old token as
  retired only on a `404` or a returned `revokedAt`; any other answer
  (a `200` without `revokedAt`, a `429`, a timeout) leaves the
  retirement outstanding. The temporary token is then deleted and
  confirmed refused by the probe rule, or, if its value was lost
  before the probe (a session crash right after its deletion), shown
  retired by the same metadata read of its logged ID, made with a
  further temporary token retired the same way, or by its logged
  expiry passing; and it generates a new App
  private key and only then deletes the broker's (GitHub: "you must
  regenerate a new key before you can delete the existing key"); GitHub writes wait until the broker's
  host is confirmed stopped (if it can't be reached, deleted at its
  hosting provider and shown gone by that provider's API), for the
  reason above. For its
  own calls the maintainer, signed in as the dedicated user, creates a
  break-glass Vercel token scoped to the team, through the same
  creation call as the broker's, with
  an expiration covering the expected break-glass (replaced by a new
  one, the old deleted and refused, if it runs longer), logs its name, unique to
  that creation, and the ID from the creation answer, bound by the rule above, and keeps its
  value only in the escrow session; break-glass's
  GitHub calls use the App key it generated, and its record writes the
  database password it set when re-creating the user. It then takes the next broker
  instance number for itself and a break-glass lease epoch directly in
  the recovery log, a path that doesn't need the broker, so a broker
  that restarts meanwhile finds its instance number superseded and
  sends nothing (and its credentials are deleted anyway); it makes the
  needed calls and journals each as the broker would, in the recovery
  log, which also holds the broker's journal (so the broker's last
  installation token and its unsettled calls are known with its host
  gone). Break-glass is exclusive: no automated provider write
  proceeds until job authority is transferred (below), so the
  maintainer also does the jobs' work until then: the refresher's write first (aiming to land within the
  freshness bound) and then every 5 minutes, and, while a gate is
  relied on, the monitor's check at least once a minute, and, while a
  minimum-verification obligation is open, the post-release check at
  least once a minute (or, if the maintainer can't, logs it
  interrupted, and the obligation's 24 hours are extended by the
  interruption), each logged as the job would log it. The broker's
  bypass secret was on the lost host too, so the maintainer creates a
  new dedicated Protection Bypass for Automation secret (Vercel allows
  "multiple bypass secrets per project") for those status-route reads,
  and the broker's is revoked; at handback the broker gets its own
  fresh bypass secret (below) and the maintainer's is revoked.
  When the broker returns, both senders are fenced before it writes,
  in two logged phases, and the jobs' work never lapses between them.
  First, while break-glass still runs, the broker's fresh credentials
  are prepared: a new Vercel token, a new App key generated before the
  break-glass key is deleted (GitHub requires another key first), a new
  bypass secret and a new instance number, each logged by name, ID or
  fingerprint (the database user is handed over later, at closing, by
  re-creating it with a new password for the broker, which retires
  break-glass's password in the same step; its open connections may
  keep their authority until each node's user cache drops the old
  user, and the write ID, not the re-creation, keeps their late writes
  out). The maintainer then logs job authority transferred: from
  that entry the returning broker's jobs (the refresher, the monitor,
  the post-release check and the pruner) run with the fresh
  credentials, each new run settling earlier runs' calls (break-glass's
  included) as usual, and the maintainer stops doing their work, so no
  job lapses while break-glass credentials are retired. From that entry
  the broker's new instance number is valid for the job roles, and the
  break-glass epoch stays valid for its own calls; executor calls
  through the broker wait for closing (below). Only then, and
  only at a resting point (no break-glass call without an outcome, and
  either no recovery open or its gate logged drained with no recovery
  step part-way; break-glass first carries the recovery to such a
  point), does the maintainer log break-glass closing: from then on the break-glass
  epoch makes no provider write except retiring its own credentials,
  and its log appends of retirement evidence are still accepted.
  During closing the broker accepts executor calls under a new epoch
  provider by provider, after settling that provider's entries in both
  journals: Vercel calls once the break-glass Vercel token is retired,
  record writes once the database user is re-created for it, and GitHub
  writes only once break-glass ends. So a gate can still be deployed
  and drained while closing is still retiring credentials; GitHub-side
  steps (a hook rotation, workflow and ruleset changes) wait, which T17
  discloses. The break-glass credentials are retired with evidence per
  provider: the break-glass Vercel token is deleted and its probe (the
  maintainer holds its value) returns `403` with `"invalidToken":
  true`, or, if that value was lost in a crash, a metadata read of its
  logged ID answers `404` or shows `revokedAt`, made as above (a
  temporary Full Account token, then retired as above); the
  break-glass App key no longer appears in the App's key list (its
  fingerprint logged); the maintainer's bypass secret is revoked; the
  database user is re-created for the broker, break-glass's password
  shown refused by a connection attempt, or, when the maintainer
  session lost that password (a crash right after the deletion or
  re-creation), the deletion and re-creation shown in the project's
  Activity Feed and each shown applied in Atlas's cluster status, as
  for the broker's lost password above; and
  every installation token minted during break-glass is revoked with
  GitHub's "Revoke an installation access token"
  (`DELETE /installation/token`, `204`: "Once an installation token is
  revoked, the token is invalidated and cannot be used"). A revocation
  whose `204` was lost to a crash before its log entry is settled by a
  probe with the token answered `401` (GitHub: "Authenticating with
  invalid credentials will initially return a `401 Unauthorized`
  response"); a token whose recorded `expires_at` passed before its
  revocation was attempted is settled by that expiry; a token whose
  value or issuance answer was lost is settled once the maintainer
  session that requested it is logged ended (a token is returned only
  on the connection that requested it, so no one else can hold it),
  and in any case it expires within an hour of its issue. A crash
  during closing resumes from the log, which shows exactly which
  credentials are retired. The maintainer logs break-glass ended once
  every piece of evidence is logged; that supersedes the break-glass
  epoch, so its appends are refused from then on. The returning broker,
  with its fresh credentials and its jobs already running, settles
  every entry in both journals (the broker's own and the break-glass
  one) without an outcome or with an uncertain one, per provider, from
  complete listings, history reads and the record's `lastWrite`; an
  uncertain secret write is the one exception, settled by its
  corrective re-install (above) under the broker's new epoch. It
  accepts a provider's executor writes only once that provider's
  entries are settled (above); since the jobs already run under it,
  the settlement delays only the executor's and GitHub writes. Once a successor has settled its
  predecessor's journaled calls, and before it publishes or releases
  the hold, it re-reads the workflow states and the freeze ruleset.
  While an interlock is held it verifies the workflow still disabled
  and every hook revoked except a replacement matching one of the
  release's logged rotation intents (exactly one per needed hook; any
  other is revoked). A successor within the same recovery continues
  that logged release with it; a superseding recovery re-applies the
  interlock instead, revoking every hook, those replacements included,
  and rotates afresh at its own release. A replacement hook's URL is
  installed as the deploy-hook secret only during the release: its
  installation is acknowledged before the workflow is re-enabled, and
  it is verified afterwards, by the catch-up's run posting to the hook
  (a workflow left disabled is logged installed but unverified, as
  above); with no interlock held it
  re-installs the secret from the listed live hook's URL. Before it logs or relies on its own
  gate record, or sends any removal, it settles every predecessor
  deployment call (Vercel) logged without a final outcome; its gate's
  promotion may go first, once the project read shows no running
  promote or rollback job, unless a predecessor removal of that same
  deployment is unsettled (the exception above);
  a predecessor's uncertain record write is settled separately, before
  the successor's own first record write, by the `lastWrite` read
  above, and its GitHub calls before the successor's GitHub writes, so
  neither delays the gate. For each of them, no outcome, a
  timeout (a `vercel promote` that times out keeps running) or an
  uncertain answer all stay open until reconciled. It first waits
  until `vercel promote status`, which Vercel documents as "Show the
  status of any current pending promotions", shows none, and only then
  takes a complete listing (each such deployment's state and the
  current deployment) and re-reads both settings, so a predecessor
  promotion accepted by Vercel just before the handover is either
  seen and handled (removed, or as an unexpected current deployment
  in the successor's gate phase) or caught by the monitor afterwards
  like any unexpected deployment; while any of those calls stays
  indeterminate, the successor's gate isn't certified. It also
  reconciles every unfinished promotion phase it inherits (a
  "promotion started" with no "setting restored", whether or not the
  promote call's own outcome was logged) before it captures any
  setting's prior state or retires an inherited intent: it waits until
  `vercel promote status` shows none pending, restores the setting to
  the value logged in "promotion started" and logs "setting restored",
  so a value a predecessor's promotion changed is never captured as a
  prior state. With no
  interlock held (an ordinary recovery's final redeploy, a minimum
  repair) there is no monitor, so after settling the successor itself
  restores the auto-assignment setting from the predecessor's logged
  "promotion started" entry, verifies the current deployment's status
  route shows at least the recovered minimum, and deploys a fresh build
  with it only on deployment-specific evidence, judged exactly as the
  minimum-verification check judges it: a valid answer reporting a
  lower or missing minimum at once, a malformed answer or a wrong
  commit only after three consecutive such answers over at least three
  minutes; an
  unavailable read (a 5xx, a 429, a platform error, a transport or
  authentication failure) keeps the verification outstanding and
  retried, and the successor doesn't certify or release anything on
  it. An inherited minimum-verification finding is
  routed through the active recovery's monitor phase rather than
  repaired on its own: while a successor holds a gate (its gate or
  publication-pending phase), the inherited check only alerts and its
  repair waits, and the successor's own builds, whose minimum is
  higher, satisfy it. Before each of its own CLI deploys
  (the gate build, a restore build, a re-gate, a recovery build) the
  operator logs an expected-deployment intent (its purpose,
  generation and a unique intent ID), deploys with `vercel deploy --prod
  --skip-domain --no-wait --meta intent=<ID> --build-env
  <operator minimum>=<generation>` (Vercel: `--no-wait` "does not wait
  for a deployment to finish before exiting"; `--meta` data can be
  filtered with `vercel list --meta`; `--build-env` provides
  "environment variables to the build step"; section 12 defines the
  operator minimum, `LAUNCH_OPERATOR_MIN_GENERATION`, a separate
  variable the build combines with the project-level minimum,
  `LAUNCH_MIN_GENERATION`, and the runtime minimum it reads at build
  time, by taking the highest, so no precedence between them is relied
  on), resolves the deployment URL the command
  prints to its ID (Vercel's "Get a deployment by ID or URL",
  `GET /deployments/{idOrUrl}`) and logs that ID at once, before
  waiting for the build, so a slow or queued build is identified long
  before any expiry; if the CLI's answer is lost, the operator, the
  monitor or a resume recovers the ID from the project-bound listing
  (above) filtered with `meta-intent=<ID>` (Vercel: "To filter by a
  metadata key, add `meta-<key>=<value>` to the query string"). Before promoting any of its own builds the operator
  runs `vercel deploy wait <ID>` (Vercel: "Use this after `vercel
  deploy --no-wait`. Waiting doesn't create another deployment") and
  promotes only once the build is ready, shown either by that wait
  succeeding or by an authoritative state read showing `READY` after a
  wait that exited unsuccessfully (below), and in both cases only if
  the build's status route (section 12) shows the intended minimum and
  the operator still holds the lease as above. A wait that exits unsuccessfully
  isn't a failure by itself (Vercel: "If the wait times out, the
  command exits with code `1` and the deployment can continue"): the
  operator re-reads the bound deployment's state, keeps the intent and
  waits again while it is `QUEUED`, `INITIALIZING` or `BUILDING`, goes
  on to the status-route check if it already shows `READY` (the wait
  timed out just before), keeps the intent open on a state read that
  fails, and treats the build as failed only once it shows `ERROR`,
  `CANCELED` or `BLOCKED`. Every status-route read, by the
  operator or the post-release check, goes to the deployment's own URL
  with the `x-vercel-protection-bypass` header: the frontend's unique
  and generated URLs sit behind Deployment Protection (on 2026-12-24
  unauthenticated requests to two unique URLs and the generated URL
  were each answered with a 302 to `vercel.com/sso-api`), and Vercel's
  Protection Bypass for Automation lets "monitoring tools" reach
  protected deployments and allows "multiple bypass secrets per
  project". Status-route reads, the operator's and the check job's,
  go through the provider broker (above), which holds a dedicated
  secret, not the one Vercel exposes to deployments as
  `VERCEL_AUTOMATION_BYPASS_SECRET`, outside the frontend project;
  a read counts only if it is a 200 with the status route's schema
  and the deployment's own source commit, so a redirect or a sign-in
  page is a failed read, and a missing or revoked secret is alerted on
  as a failed read; a failed build, or one showing a
  different minimum, is logged, the deployment removed, its intent
  closed only once that terminal state or removal is verified, and a
  new intent opened. After each promotion the operator
  verifies the current deployment's status route shows that minimum,
  and "gate live and drained" is logged, or carried over, only once it
  does. Binding the ID and the intent's expiry are both log
  entries, and the log's order decides between them: the operator, after
  logging the ID, and the monitor, after logging an expiry, each re-read
  the log; if an expiry precedes the ID, the binding is void (the
  operator doesn't promote that deployment, the monitor removes it, and
  the operator opens a fresh intent), and if the ID precedes the expiry
  the expiry is void and the deployment is spared. The monitor lists
  through the broker with the project-bound production listing (above),
  following every page until none remains, so an older deployment still
  reachable by its unique URL isn't missed; a page that fails makes the
  whole listing incomplete. Immediately before removing any deployment,
  it re-reads
  the log and the deployment's metadata (Vercel: "To see the meta values
  for a deployment, use GET /deployments/{idOrUrl}"), so a deployment
  whose metadata names an intent opened after the monitor's earlier
  log read is spared, while metadata naming no open intent, or an
  expired one, gives no exemption. A gate handoff
  (the restore build replacing the gate build, or a re-gate) therefore
  runs in logged phases: the replacement's intent and ID are logged
  before it is promoted, so the monitor spares both the deployment the
  gate record names and the replacement; the operator promotes the
  replacement, removes the old deployment, verifies a complete listing
  shows only the replacement, waits the 20 s drain, logs the gate
  record against the replacement and only then closes the intent. No
  submission, step 3 or publication happens until that final
  single-deployment listing and drain are logged. Every new recovery,
  before its monitor starts, retires inherited intents of other
  generations as described next. A resume first makes
  the recovery's generation decision (the resume rules in this
  section, which may require a strictly higher generation) and only
  then looks at open expected-deployment intents: an intent whose
  generation differs from the selected one is retired (its deployment
  removed once it isn't current, kept while it is current until the
  replacement for the selected generation is verified current, and
  the intent closed), and only an intent for the selected generation
  is continued, its deployment's status route having to show that
  generation. A resume then finds the
  phase from the log: an intent with a logged ID continues from the
  next phase; for an intent with no logged ID (a crash between the CLI
  deploy and the log write) the operator first looks it up in the
  project-bound listing filtered with `meta-intent=<ID>`: if the intent hasn't expired and
  exactly one deployment matches, it binds that ID (subject to the
  log's order against an expiry, above) and continues from the next
  phase; otherwise (no match, several, or an expired intent) the
  intent's deployments are unexpected. Outside an interlocked phase (an
  ordinary recovery's final redeploy, a minimum repair after release,
  when unrelated legitimate builds can exist) the operator removes
  only the deployments whose metadata names that intent, keeps every
  other conforming build, closes the intent and deploys again under a
  new one. In an interlocked phase the operator
  removes every non-current production deployment that is neither the
  gate record's nor under another logged ID, keeps the current one
  (the live site, or an unexpected current deployment awaiting its
  re-gate) until the new replacement is promoted and then removes it,
  closes that intent and deploys again under a new one. The first gate
  build's intent is logged before the monitor starts, together with the
  ID of the deployment current before it (the live site); the monitor
  spares that pre-gate deployment, and doesn't treat it as an
  unexpected current deployment, until the first gate is promoted. The interlock is a reserved-entry
  field (both settings' prior states, the deploy workflow's prior state,
  the logged and revoked hooks, and open expected-deployment intents): every later entry, ordinary recoveries
  included, inherits it with the logged prior states until a release is logged. Releasing it logs
  an "interlock release started" phase before stopping the monitor,
  so a partly released interlock is recognizable: any recovery with a
  different recovery ID that relies on an inherited interlock (and
  every such one whose inherited interlock shows that phase) first
  re-applies and verifies the interlock's Vercel half (both settings,
  every hook revoked, recreated ones included, and the monitor
  running) before relying on its gate, and its GitHub half (the
  workflow disabled with its runs completed) as soon as GitHub writes
  are allowed, logged pending until then and required before restore
  step 2 and the release, keeping the original
  logged prior states, while a successor session of the same recovery
  continues its own logged release instead, keeping the one
  replacement per needed hook that matches its logged rotation intents
  (above); and whichever
  recovery reaches step (e) restores the prior states, also on a
  resume, and logs the interlock released. The gate predicate covers
  every production deployment, Staged included: the logged one is
  current and no other exists. Vercel documents no lock against a
  manual promotion or CLI deployment by someone whose effective Vercel
  permissions allow production deployments (which roles and extended
  permissions, such as Full Production Deployment, grant that is
  Vercel's access-role configuration; the rehearsal records who holds
  it on the frontend project), and a deployment can also come from
  anyone holding a hook URL that wasn't revoked or anyone with write
  access to the frontend repository who re-enables and dispatches the
  workflow. So for as long as the gate is relied on, from the gate
  build until the generation is published with the hold and that
  publication is confirmed, including while restore step 3 waits
  provisionally for evidence and while an ordinary recovery's gate
  fallback is in force (not only while a submission is pending), a
  deployment monitor lists every production deployment, Staged
  included, at least once a minute, and the operator runs the same
  check immediately before submission, before step 3 and before
  publication. The monitor runs independently of the operator's
  session (a scheduled job outside the frontend project, calling
  through the provider broker with its own identity, limited to the
  monitor's allowlist above: listing deployments, reading the project
  and its rolling-release state, reading one deployment's metadata and
  removing one, started and verified before the gate
  record is logged); it logs each check's result and spares the
  deployment the gate record names and any deployment whose ID is
  logged under, or whose metadata names, an open expected-deployment
  intent. Only a deployment whose metadata names that intent gets an
  allowance before its ID is logged; every other non-current
  deployment is found, journaled for removal and alerted on at the
  first check, and removed in that check while the deletion quota has
  capacity and a valid substate sweep exists (a sweep still running,
  carried across checks, delays the removal by about S / 300 minutes,
  alerted; the removal's own metadata read comes from the kept share,
  so a sweep never starves it), otherwise as soon as both hold. An intent with no matching
  deployment expires 5 minutes after it was logged (the monitor
  enforces this; with `--no-wait` the deployment, and its metadata,
  exists as soon as the command returns, whatever its build time), and
  a deployment naming an expired intent gets no allowance; the resume
  then reconciles the expired intent as an intent with no logged ID
  (below). Any other production deployment that isn't current it removes;
  an unexpected current deployment it alerts on and doesn't remove; in
  the gate phase the operator voids the gate record, publishes the
  hold mark if absent and re-gates at once, and the monitor removes the
  unexpected deployment once it is no longer current (the
  publication-pending and post-publication phases, below, have their
  own remedies, which govern there). It alerts through the operator alert
  channel on any change, on a failed or incomplete listing, and on a
  missed check (no complete, successful listing within two minutes,
  which a separate heartbeat alert detects). The monitor's remedies
  depend on a phase the log shows, and a resume takes the phase from
  the log. In the gate phase (until a publication intent is logged),
  after an extra deployment is removed the 20 s drain is waited and the
  gate record logged again before anything continues, and an
  unexpected current deployment is handled by the re-gate below. In
  the publication-pending phase (from the publication intent's entry
  until the upsert is reconciled), the gate is already disqualified, so
  no drain or gate record is waited for: an extra non-current
  deployment is removed, and on an unexpected current deployment, or a
  resume from the intent's entry, the operator reconciles the upsert
  exactly as the restore resume does (below), with the same generation
  decision: it first resolves every outstanding restore job (restore
  step 2); if that resolution re-gated, reserving or deploying a
  higher generation, the higher generation takes precedence whatever
  the record shows (restore step 3 runs at it, as restore step 2
  gives, even when the job failed and left the record matching the
  logged one); otherwise it reads the record with a linearizable read:
  only if it is active and shows the logged generation, fence and floor, and the
  database wasn't restored since, does the post-publication phase
  begin with its remedy; if the intent is
  logged "not submitted", or the record is missing, below that
  generation or different from the logged fence or floor, or the
  database was restored since, the publication is unconfirmed (it may
  never have landed, or landed and been lost), and the operator re-gates at a strictly higher generation (as
  below; the generation is never republished) before any further
  publication; a failed or indeterminate read keeps the finding open
  and is retried. Once the publication is confirmed, the operator
  logs the monitor's post-publication phase, which lasts until the interlock
  release stops it (through the release audit and the final
  redeploy): the monitor spares the logged expected deployment (the
  gate or restore build, replaced by the final redeploy only once that
  redeploy's promotion is verified) and any deployment logged under or
  named by an open intent, removes every other non-current deployment
  with no drain or gate record needed, and alerts on an unexpected
  current deployment. A deployment that was current before can't be
  promoted again (Vercel: "If a deployment has already been promoted
  in the past, you can't promote it again"; going back needs a
  rollback, after which Vercel "turns off auto-assignment of
  production domains"), so the operator never uses a rollback, which
  would also have to be re-checked against both settings: it deploys
  a fresh build with the recovered minimum under a new
  expected-deployment intent, waits for it and promotes it as above,
  re-reads both settings, verifies it current with the recovered
  minimum and logs it as the expected deployment (with no interlock
  held, or for a repair after the release, its intent is closed once
  that is logged), and the monitor then
  removes the unexpected one; a replaced deployment's intent is closed
  once its removal is verified, so no later recovery inherits an
  intent that would spare it.
  The same outstanding-finding and failed-check rules hold in every
  phase, each with its own completion condition. A finding stays
  outstanding until its remedy is verified: a removal that fails is
  retried and alerted on; in the gate phase an unexpected current
  deployment stays outstanding until the re-gate is drained and the
  deployment removed; in the publication-pending phase until the
  upsert is reconciled and that outcome's remedy is verified; and in
  the post-publication phase until the fresh build is verified current
  with the recovered minimum and the unexpected deployment removed,
  with no drain or gate record. While any finding is outstanding
  nothing proceeds (no submission, step 3 or publication, and after
  publication nothing in step (e)),
  and that delay is part of the interval disclosed in T17. After any failed, incomplete
  or missed check, nothing proceeds (no submission, step 3 or
  publication) until a complete, successful listing follows and any
  deployment it finds is handled. The gate record is logged only after
  a complete listing taken after every hook's revocation (the
  interlock's Vercel half; a workflow run still going posts only to a
  revoked hook, so the workflow's last run reaching a terminal state
  belongs to the GitHub half, required before restore step 2 and the
  release, not before the gate record); a hook request accepted
  just before revocation returns only a pending job (Vercel's example
  response has `"state": "PENDING"`) and Vercel doesn't say when its
  deployment appears, so such a deployment is caught by a later monitor
  check rather than necessarily by that listing (the interval from such a deployment to
  its removal and drain, extended by any period in which listings fail
  or the monitor is down, is disclosed in T17). Because the check lists
  deployments rather than only the current one, a promotion followed by
  a rollback between two checks still leaves the promoted deployment
  listed, so it is found and removed; only a deployment that someone
  both creates and deletes between two checks escapes detection, a
  disclosed residual bounded by one check interval plus the drain. The rehearsal before policy
  reads are enabled checks that a direct POST to the revoked hook
  creates no deployment, that a `workflow_dispatch` of the disabled
  workflow is refused, that a run already in `quality` when the
  interlock is taken is canceled (or, if it reaches its deploy step,
  posts to the revoked hook and deploys nothing), that a Git push
  creates no build, that every hook on the project is listed and
  revoked, that a POST accepted just before revocation whose
  deployment appears only after the first listing is removed by a
  later monitor check, that the monitor removes an unexpected CLI staged build and
  alerts but spares a deployment under an open expected-deployment
  intent, that an operator-session crash leaves the monitor running and
  a failed listing or stopped monitor raises its alert, that
  requests to the custom domains, the generated production URL and the
  staged build's own URL (the last two sent with the bypass header, so
  the sign-in redirect doesn't hide what the deployment serves) are
  answered only by the gate (factory-only) or refused after its
  removal, and that at release the monitor is
  stopped first and then both settings, the hooks, the secret and the
  workflow's state are restored. A
  gate build promoted without it has its unfinished steps finished
  first. A job that changed the database
  counts as a restore since. Then it re-reads the record to choose the
  branch. If the database hasn't been restored since `G`'s entry
  was finalized (which is logged before the upsert, together with
  `G`'s publication intent) and the record
  is active and already shows the logged generation with the logged fence and floor,
  `G` was published: unless a re-gate has since reserved or deployed a
  higher generation (then restore step 3 runs at that generation, as
  restore step 2 gives), the operator doesn't write the
  record again (a repeated upsert could clear a mark set since in `G`),
  only releases the hold ("Releasing the hold", below), from the step
  that procedure gives for a resume. Otherwise (the record is missing or older, or the database
  was restored since) the operator can't
  rule out that `G` was published and then lost, which would make a `G`
  snapshot stored meanwhile eligible again, and the database may have
  been lost or restored again, rolling back the union merge too, so `G`
  is never republished: the operator reserves a strictly higher
  generation, with a fence at least the logged one when `G`'s entry has
  one, and resumes by the last completed step, deciding each step on
  its own: if restore step 1 isn't complete, or restore step 2 is
  neither logged as done nor skipped, the operator restarts from
  restore step 1 with the new generation (keeping a union copy already
  logged), so the gate build, the removal of earlier deployments, the
  drain and the restore build all use the new generation as the
  minimum before anything else; then runs restore step 2 only if it is
  neither logged as done nor skipped (a logged intent or job ID is
  checked first, as in step 2); then restore step 3. Whether restore
  step 1 is complete is judged from the completions logged under the
  restore operation ID by the earlier generations (union copied,
  restore build live, and that generation's own "gate live and
  drained"). If restore step 1 is complete and step 2 is
  done or skipped, the operator redeploys the restore build with the new generation as
  the minimum, removes every earlier production deployment as in
  restore step 1, waits at least 20 s, logs a new "gate live and
  drained" for the new generation with that restore build's deployment
  ID, and reruns restore step 3 from its
  start (a fresh activity and tip re-read, which catches a reset during
  `G`, then the final fence and floor, the union merge and the upsert).

  An interrupted ordinary recovery resumes by checking, in this order:
  1. if the record is missing, or the database was restored since the
     entry was logged, the operator switches to the restore procedure
     with a strictly higher generation and a fence at least the logged
     one, because only the restore has the gate, the drain and the
     union merge (and its upsert works on a missing record); restore
     step 2 is logged as already done when the database was restored
     before the switch, and skipped when only the record is missing.
     This branch wins even when a restored record matches the logged
     one, because the restore can have rolled back the union, a newer
     same-generation snapshot or a mark set since;
  2. otherwise, if the record already shows the logged generation,
     fence and floor, the operator doesn't rewrite the generation, fence
     or floor. It releases the hold ("Releasing the hold", below), from
     the step that procedure gives for a resume (closing incidents is
     idempotent), whose step (e) runs step 3 (the final redeploy, with
     that generation as the build's minimum) unless it is logged done;
  3. otherwise the operator reruns its steps from step 1, whose single
     reservation logs a strictly higher generation (one above every
     generation ever issued) inheriting the logged fence.

  In every case a published generation is never reused and its fence
  never shrinks.

  The ref freeze. Both procedures pause publication with a repository
  ruleset on the Lists repository's `main` that enables GitHub's
  "Restrict updates" rule ("only users with bypass permissions can push
  to branches or tags whose name matches the pattern"), with an empty
  bypass list, and blocks force pushes and deletion. The operator
  confirms it is active with GitHub's branch-rules API (`GET
  /repos/{owner}/{repo}/rules/branches/main`, which returns only active
  rules; every page is collected before attribution is checked), and reads the exact ruleset (`GET
  /repos/{owner}/{repo}/rulesets/{ruleset_id}`) with credentials that
  have write access to it, because GitHub returns `bypass_actors` "only
  ... if the user making the API request has write access to the
  ruleset". The freeze counts as verified only if that response has
  `target` `branch`, `enforcement` `active`,
  `conditions.ref_name.include` covering `refs/heads/main` and no
  `conditions.ref_name.exclude` pattern matching it (GitHub: "The
  condition will not pass if any of these patterns match"), rules of
  type `update`, `non_fast_forward` and `deletion`, and a
  `bypass_actors` array that is present and empty; a
  missing field, a bypass actor, or a history version that changes
  between the reads before and after this check fails verification,
  and the operator fixes the ruleset and verifies again. Because the
  history's latest version is the same before and after the full read,
  that read shows the logged version's own state, so a bypass added
  before the version was captured fails verification instead of
  becoming the baseline. The operator also reads that version (`GET
  /repos/{owner}/{repo}/rulesets/{ruleset_id}/history/{version_id}`);
  GitHub documents its `state` only as an object, so it is compared
  with the full read where it carries the same fields, as a second
  check. The binding to the logged ruleset ID comes from this read by
  ID and, where supplied, from the branch-rules response: GitHub's
  OpenAPI description gives each rule an optional `ruleset_id` ("The ID
  of the ruleset that includes this rule"), and each of `update`,
  `non_fast_forward` and `deletion` must appear with the logged ruleset
  ID. A required rule attributed only to other rulesets, or returned
  without a `ruleset_id`, fails verification; because the schema marks
  the field optional, the freeze rehearsal confirms GitHub returns it
  for the freeze's rules before policy reads are enabled. The read by
  ID is required as well. Other rulesets on `main` can't remove the freeze's
  rules, because GitHub aggregates the rules of every ruleset targeting
  a branch and "the most restrictive version of the rule applies". GitHub
  doesn't document whether a bypass granted in another ruleset exempts
  its holder from the freeze's rules, so verification also lists the
  repository's rulesets (`GET /repos/{owner}/{repo}/rulesets`, every
  page, since it returns 30 per page by default, and with
  `includes_parents` at its default `true`, so rulesets "configured at
  higher levels that apply to this repository" are included), reads
  every other active one targeting `main` by ID with write access, and
  fails unless each returns a `bypass_actors` array that is present and
  empty; a ruleset whose response omits the field (no write access to
  it, for example one set at a higher level) fails verification too. Only then
  does it start reconciling. GitHub documents who may push under the
  rule, not when an update already in progress at activation finishes,
  so the procedure doesn't assume one is rejected: a push in flight
  when the freeze was enabled may still land, and the activity record
  lists it, so the reconciliation or a later activity and tip re-read
  (at the latest step (e)'s second activity read, if GitHub lists it by
  then; otherwise the next recovery within its lookback window, as T17
  discloses) catches it and reconciles it like any other ref change
  after the checkpoint; one landing after
  step (a) is caught only at step (d) or (e), after the hold is
  cleared, and can be served meanwhile (the residual below). To make
  that unlikely, the operator also quiesces the writers with the
  freeze: it tells the Lists maintainers that only the recovery
  operator changes those workflows until the recovery ends, logs each
  workflow that pushes to `main` with its prior state and, before calling GitHub, a disable intent for each enabled
  one, then disables them and logs their IDs (not ones already
  disabled). These go to the recovery log under the recovery's own ID,
  even before any generation entry exists (an ordinary recovery can
  still be repairing the ruleset), and a new entry inherits them too. A resume that finds an intent without a logged result
  reads the workflow's state: enabled means the disable hasn't landed
  yet, so the intent stays pending and the disable is retried until a
  logged response settles it (it is idempotent, and the freeze wants it
  disabled anyway); because the earlier, unacknowledged request can
  still land after the retry, even after step (e) re-enables the
  workflow, such a workflow is marked "earlier attempt unresolved":
  step (e) re-enables it, then re-reads its state at the release
  audit's second activity read (at least 10 minutes after the
  disable) and again before logging the audit complete, and if it is
  disabled again it isn't re-enabled automatically: it is logged as
  ambiguous (carried by every later entry until answered, as above) and
  listed in the release record for the operator; the mark is carried
  across recovery IDs by every later entry, a successor that inherits
  it runs both re-reads itself, and "re-enable complete" is logged for
  such a workflow only after both re-reads find it enabled, so a
  recovery superseded between the successful retry and the second
  re-read passes it on. Step (e)'s re-enable of such a workflow is
  logged per workflow (intent before the call, then its outcome),
  apart from the audit's completion; a resume that finds a re-enable
  intent or result logged for it and the workflow now disabled logs it
  ambiguous instead of enabling it again, because the delayed request
  may have landed after the re-enable. Because GitHub gives no bound on when a
  request that timed out can still land, the release record lists
  every workflow that ever had an unresolved attempt, and the operator
  re-reads its state again 24 hours after the audit, telling the Lists
  maintainers and logging it ambiguous if it is found disabled (it
  first checks the log for a logged deliberate leave-off, which ends
  the check (after a maintainer-confirmed re-enable the check still
  runs), and for any newer disable intent for that workflow:
  if a later recovery owns the disable, the check is deferred to that
  recovery's release and its step (e) re-enables it normally, so its
  deliberate disable isn't mistaken for the delayed request; and
  because a newer recovery can log and complete its disable between
  that log read and the GitHub read, the operator reads the log again
  after reading the workflow's state and records ambiguity only if
  neither a newer disable intent nor a deliberate leave-off appeared in
  between: a newer intent defers the check the same way, and a
  leave-off ends it; the ambiguity record is written conditional on
  the log still showing neither); one
  that lands later still is a disclosed availability residual (T17); disabled is ambiguous, because GitHub's workflow state
  doesn't say who disabled it, so the workflow is logged as ambiguous,
  not added to the automatic re-enable list, and step (e) lists it in
  the release record for the operator to re-enable by hand only after
  the Lists maintainers confirm nobody else disabled it on purpose
  (publishing through it stays off until then, a visible availability
  cost, never a re-enable of someone's deliberate disable); an
  ambiguous workflow stays ambiguous, carried with its original prior
  state by every later entry, until the operator logs the maintainers'
  answer and the resulting re-enable or deliberate leave-off; a
  deliberate leave-off is a terminal disposition, logged under every
  originating recovery ID that holds the workflow: it settles that
  workflow's obligation there (it counts toward "re-enable complete"
  without the enabled re-reads), is never inherited for automatic
  re-enable, and later checks don't reopen it; a new entry also inherits the workflow IDs and
  original prior states from every earlier recovery ID whose re-enable
  isn't logged complete, with or without a generation entry, so a
  superseded recovery's workflows aren't lost, and step (a)
  of releasing the hold ends with the quiescence check (below). Step
  (e) re-enables the cumulative logged list after the freeze is
  disabled, with GitHub's separate "Enable a workflow" operation,
  idempotently and also on a resume, and only workflows with a logged
  disable result, then logs the re-enable complete under every
  originating recovery ID whose workflows it inherited (its own, every
  earlier generation entry's, and every record logged under a
  recovery's own ID before it had a generation entry), so no later
  recovery inherits them again; "re-enable complete" never covers an
  ambiguous workflow, which stays listed in the release record and
  inherited until its answer is logged, and covers one marked "earlier
  attempt unresolved" only once both of its re-reads (above) find it
  enabled. GitHub provides no drain
  for an update already accepted before activation, so one still
  outstanding after step (a)'s 10-minute quiescence wait is the
  disclosed residual, and one landing after
  the operator's disable is reconciled by the next recovery if GitHub
  lists it within that recovery's lookback window (the T17
  residual otherwise). A
  release-step rehearsal before policy reads are enabled runs the full
  freeze verification on the real Lists repository with the GitHub
  App's token, through the broker (including `ruleset_id` on all three rules and a readable,
  empty `bypass_actors` on every other active ruleset targeting `main`),
  and holds an update across freeze activation and confirms it is
  either rejected or listed by the next activity read. It logs the
  ruleset's ID and latest version (from its history
  API, `GET /repos/{owner}/{repo}/rulesets/{ruleset_id}/history`) in
  the recovery log entry before reconciliation starts, and keeps it in
  place until the procedure resumes publication. Every activity re-read
  in the procedure before the operator's disable at step (e) also
  re-checks the ruleset the same way against the logged version (step
  (e)'s audit reads after the disable use its disable verification
  instead): a ruleset that fails verification (including a bypass
  actor), or a history version newer than the one logged, is handled
  like a ref change after the checkpoint. At
  restore step 3's re-read before the upsert, the operator re-enables
  and re-confirms the freeze, logs the new version and repeats the
  re-read and reconciliation within step 3, keeping `G`, so the union
  merge still precedes any publication. At ordinary recovery's
  pre-update re-read and at steps (a) and (d) of releasing the hold, it
  starts another recovery with a higher generation. Someone allowed to
  edit rulesets can still lift the freeze; a change to the ruleset shows
  in its history, so the checks catch it, but a ref change landed that
  way, or a push in flight at activation that lands late, between the
  hold's clearance and the operator's own disable at step (e) below can
  be served until step (d) or one of step (e)'s checks, the last of
  them the second activity read at least 10 minutes after the disable,
  starts another recovery and instances read its mark, within about
  19 s of its publication, or, if that mark write is rejected, until
  the gate fallback is in place and drained; a change listed only after
  that second read can be served until the next recovery: a disclosed
  residual (T17).

  Releasing the hold. Ordinary recovery's step 1, restore step 3 and
  both no-write resumes end the same way, with the ref freeze still in
  place. The operator:
  a. re-reads the activity API and `main`'s tip, and re-checks the ref
     freeze; after a restore it also lists the target's restore jobs and
     resolves every outstanding submission (restore step 2) before going
     on, re-gating at a higher generation first if one is pending or
     uncertain, because the gate stopped counting when `G`'s publication
     intent was logged
     and the hold alone can be rolled back by the job. It ends with the quiescence check: every run of every workflow
     that pushes to `main`, whether this recovery disabled it or not,
     has status `completed` (GitHub Actions API; a run that is queued,
     in progress, waiting, pending or requested keeps the hold), no pull request to
     `main` is in a merge queue, and at least 10 minutes have passed
     since the later of the freeze's activation and the last activity
     entry (a change already reconciled restarts the 10 minutes, it
     doesn't block for good); until then the hold stays, and after the
     wait the operator repeats step (a)'s activity, tip and freeze
     checks before step (b). A ref change after the logged checkpoint, or a change to
     the freeze, starts another recovery with a higher generation; a
     failed re-read is retried. Either way the hold mark and the pause
     stay;
  b. once the runtime minimum's raise for the generation is logged
     done and verified ("Policy source and freshness", above), clears
     the hold mark with a majority-acknowledged write
     conditional on the record holding the generation, that hold
     mark and the operator's own lease epoch as its executor epoch;
  c. confirms with a linearizable read of the record, which also
     decides a write that matched nothing or whose acknowledgement was
     lost. The generation with no mark means the hold is cleared, and
     the operator appends the clearance to the log (idempotently, so it
     is recorded even when step (b)'s acknowledgement was lost before
     its entry), then verifies the runtime minimum, repairing it as
     above if it is missing or lower, before step (d). The
     hold mark still there means step (b) is retried, after a fresh
     pass of every step (a) check (the verified raise is reused). A mark other than
     the hold comes from a `diverged` detection after the hold was
     cleared (every earlier removed tip is fenced, and the fence is
     checked before any comparison) or from the start of another
     recovery that was interrupted; either way the operator keeps it,
     starts another recovery with a higher generation and leaves
     publication paused. A missing record or
     another generation goes through the resume rules above (the
     restore procedure or a higher generation), with publication
     paused;
  d. re-reads the activity API and `main`'s tip once more, and
     re-checks the ref freeze. A ref change, a change to the freeze, or
     a failed re-read now finds no hold in force, so the operator
     starts another recovery, whose step 1 publishes a mark first (or
     runs the gate fallback), and publication stays paused;
  e. only then logs the release confirmed for that generation, step
     (d)'s activity cursor (the IDs of every activity entry its read
     returned in the lookback window, and the last one's time) and the disable intent (its time, the
     expected GitHub actor, which is the GitHub App, since the disable
     uses its installation token and GitHub says "API requests made by
     an app installation are attributed to the app", by `actor.id` and
     `actor.type` as the freeze rehearsal recorded them for the App,
     kept separate from the human operator and the lease epoch, which
     are also logged),
     closes the reconciled incidents and resumes publication to `main`
     by disabling the freeze's ruleset and re-enabling the logged
     workflows (a held promotion interlock, its own or inherited, is
     released only after the audit and the final redeploy, below), then reads the ruleset's history
     and the activity API. The history entries carry `actor` (`id`,
     `type`) and `updated_at`; the first version after the logged one
     must be the App's (its `actor.id` and `actor.type` the logged
     ones, its `updated_at` not before the intent, and its `name`
     carrying the marker of this recovery's journaled disable, matched
     by that marker, never by time; sessions aren't told apart by the
     actor, all being the App, but by the marker's epoch and journal
     entry, and a human's edit shows another actor and starts another
     recovery), and the activity record must
     show no entry in the lookback window, timestamped up to that
     version's time, that neither step (d)'s read nor any logged
     reconciled set already contains (compared by entry ID against the
     logged cursor's entry set, whatever the timestamp), so an entry for
     an earlier `A → C → A` that GitHub lists late, even one timestamped
     before step (d)'s read, also starts another recovery.
     That version is shown to be the disable by a bracketed read:
     it is the history's latest version before and after a full read of
     the ruleset by ID that shows `enforcement` `disabled` with the other
     freeze fields unchanged except `name`, which carries the disable's
     marker (the operator logs it); if a later version
     exists or this can't be established, the operator starts another
     recovery. If the first version is anyone else's, or the ruleset was
     already disabled by anything but this recovery's journaled
     disable (the App's) when the operator went to disable it, or a ref change precedes the
     operator's disable, someone edited the
     freeze in that interval, and the operator handles it like step
     (d)'s findings: it starts another recovery (which re-enables the
     freeze in its step 1), and reconciles every ref change since the
     checkpoint. A failed history or activity read here is retried, not
     taken as an edit, and if the activity around the disable can't be
     ordered reliably against it (for example an entry with the same
     time), the operator starts another recovery. Both reads must be
     complete: the history is read page by page back to the logged
     version, which must appear, and the activity page by page from now
     back past the start of the lookback window (or to `main`'s
     creation entry, if later), which must be reached; a read that
     doesn't reach its anchor is retried, and the operator starts
     another recovery if the anchor can't be reached. GitHub doesn't
     document how soon a ref change appears in the activity API, so the
     operator repeats the activity read at least 10 minutes after the
     disable and logs the release audit complete (under its own
     recovery ID and every earlier one whose lookback start it
     inherited) only after that second read passes; a ref change that appears even later is reconciled by
     the next recovery if it falls within that recovery's 24-hour
     lookback window, and can be missed for good otherwise, a disclosed
     residual (T17). Then, with any promotion interlock still held, the
     operator runs the final redeploy, after ordinary recoveries and
     restores alike: it persists the recovered minimum generation in
     the frontend's production build input (section 12, F-LAUNCH: a
     project-level production setting that the broker only raises; a
     late write that lands lower is detected and repaired, and builds
     also take the runtime minimum, so none compiles a lower one), so every
     later build carries it; unless the current deployment already
     carries that minimum (after a restore the restore build does), it
     deploys and promotes a build with it as an expected deployment
     (this is ordinary recovery step 3's redeploy); and, once every
     earlier write to `LAUNCH_MIN_GENERATION` is settled (above), it
     verifies both, the input persisted and the current deployment's compiled-in
     minimum, then logs the final redeploy done with that deployment's
     ID (a resume that finds it logged done re-verifies it and doesn't
     redeploy). That entry also logs a minimum-verification obligation,
     for every recovery whether or not it held an interlock (without
     one, hooks and the deploy workflow stayed live, so a `main` build
     that captured the old setting can finish after the final redeploy
     and become current). A post-release check covers it: a scheduled
     job outside the frontend project, calling through the provider
     broker (above) with its own identity, that at least once a minute
     reads `LAUNCH_MIN_GENERATION` (alerting when it is below the highest
     value the recovery log records as persisted) and lists every production
     deployment (all pages, Staged included, as the monitor does) and
     reads each one's compiled-in minimum from its status route by its
     unique URL. A non-current deployment with a lower minimum is
     removed, so it can't serve from its unique or generated URL; a
     current one with a lower minimum is alerted on, and the operator
     deploys a fresh build with the recovered minimum, verifies it
     current and removes the old one. Each listed deployment is judged
     by its Vercel state (`vercel list` names `QUEUED`, `INITIALIZING`,
     `BUILDING`, `READY`, `ERROR`, `CANCELED` and `BLOCKED`): an
     `ERROR`, `CANCELED` or `BLOCKED` one serves nothing and is logged
     terminal and removed; a `QUEUED`, `INITIALIZING` or `BUILDING` one
     is pending, re-checked each minute, and must settle before the
     obligation closes; a non-current `READY` one whose status route
     answers a 404 that is about the deployment through the bypass
     (its own application 404, or Vercel's `NOT_FOUND`, which Vercel
     "returns ... when the requested URL doesn't match a file, function,
     or route in your deployment"; but not `DEPLOYMENT_NOT_FOUND`:
     Vercel says "a missing deployment and a missing route can both
     return 404", and on 2026-12-24 its platform errors came back with
     the code in an `X-Vercel-Error` header; `DEPLOYMENT_NOT_FOUND` is a
     provider failure, resolved by the listing) or reports no minimum (such as a
     build from before the route existed, which an ordinary recovery
     with no interlock never removed) is treated as below the minimum
     and removed (this also removes Instant Rollback targets that would
     serve without the minimum); a current `READY` one with no minimum
     is alerted on and replaced as above; and a deployment gone from a
     complete listing is resolved. Only deployment-specific evidence
     leads to removal or replacement. The status route (section 12)
     answers 200 with its schema even when the recovery state or the
     runtime minimum can't be read (it then reports that read as
     unavailable), so a shared outage doesn't look like a defect. A
     deployment-specific invalid response is a 200 from the
     deployment's own route that is malformed, names a source commit
     other than the deployment's own, or reports a build that isn't a
     valid production build; such a deployment stays outstanding and
     alerted on while it is retried, and after three consecutive
     invalid responses over at least three minutes is handled like one
     with no minimum: removed if non-current, replaced if current. A
     5xx, a 429, a platform error page, a reported unavailable read, a
     transport or authentication failure (kept separate, since none of
     them says anything about the deployment), a failed or incomplete
     listing, a failed read of the runtime minimum and a missed check
     (through a heartbeat, as for the monitor) stay outstanding,
     alerted on until a later check succeeds or a verified removal
     resolves it, and never lead to removal or replacement on their
     own; when several deployments answer with those failures in the
     same check, they are treated as a shared outage. A 404, a
     reported missing minimum or a lower minimum is always judged per
     deployment, however many deployments show it in one check. A deployment still answering only
     such failures when the obligation's deadline passes keeps the
     obligation open and is handed to a named frontend maintainer, who
     restores the check's observability (its credential, the bypass
     secret, the provider path), logged; the deployment is removed or
     replaced only on deployment-specific evidence, as above, never on
     those failures alone. It also
     reads the runtime minimum each minute and alerts if it is lower
     than the recovered generation (Global Config keeps backups that
     can be restored, which could lower it). Before stopping the
     deployment monitor (at once after the final redeploy when no
     interlock was held), the operator logs a check-start intent,
     starts this check, verifies that it is scheduled and that its
     heartbeat runs, and logs it started; a failure it meets is logged
     outstanding at once, whether a listing failure or a status-route
     failure, and is bound by the obligation's deadline. Its first
     complete inventory (a complete listing with every deployment
     judged or recorded outstanding) is a separate, logged milestone:
     with an interlock held, the interlock isn't released before it
     (status-route failures recorded outstanding don't block that, a
     listing that can't complete does); with none held, a listing
     failure stays outstanding and alerted until a listing completes; a resume finds a logged intent
     without "started", or a started check whose scheduler entry or
     heartbeat is missing, and starts or repairs it before anything
     else. The deadline is an absolute time logged in the entry it
     counts from: 24 hours after the "interlock released" entry, or
     after the final-redeploy-done entry when none was held. The
     obligation stays open until that deadline passes with every alert
     resolved and a last complete run finds nothing lower; it is a
     reserved-entry field inherited by a later recovery, and is logged
     fulfilled only then. Vercel documents no limit on how long an
     accepted hook job can stay pending, so a lower-minimum deployment
     first appearing after the deadline isn't caught by this check
     (T17); a later restore's step 1 removes every earlier production
     deployment anyway. When an interlock is held, that deployment's
     expected-deployment intent stays open until the monitor is
     confirmed stopped (with none held there is no monitor, and the
     intent closes once the deployment is logged as expected, above), so the monitor never treats
     it as unexpected. Only then does it release a held interlock: it logs
     "interlock release started", stops the deployment monitor and
     confirms it stopped, then takes one final complete listing itself
     and handles whatever it finds as the post-publication phase does,
     doing the removals and verifications itself now that the monitor
     has stopped (so a deployment that appeared between the monitor's
     last check and its stop isn't missed; an unexpected current one
     keeps serving until the operator's fresh replacement is verified
     current, and the operator then removes it and verifies a complete
     listing again), closes every open expected-deployment intent of
     this recovery (the final redeploy's and any fresh replacement's),
     restores both settings' logged prior states,
     recreates the deploy hooks still needed and installs their URLs in
     their consumers, restores the deploy workflow's prior state, logs
     the interlock released and tells the frontend maintainers. The
     catch-up obligation is logged in the "interlock release started"
     entry, before anything is released, so a crash anywhere in the
     release leaves it on record. Last, the operator fulfils the
     obligation, and each part is logged with its verified outcome:
     - `main`: if the deploy workflow's logged prior state was enabled,
       it logs a dispatch intent with the target commit (`main`'s tip
       then) and its deadlines, and applies the same
       reconciliation below on the first attempt and on every resume;
       before the first dispatch it applies the same
       outstanding-submission check as a re-dispatch (no active run,
       no run whose deploy step started, in any attempt, since the
       workflow was restored, no active production build), waiting for any such run under the rules
       below instead; it dispatches the workflow for `main`'s
       tip with the `X-GitHub-Api-Version: 2026-03-10` header pinned
       (requests without the header "default to use the `2022-11-28`
       version") and logs the run ID from the answer (GitHub's dispatch
       endpoint, as documented for `2026-03-10`, answers "200 -
       Response including the workflow run ID and URLs"); a successful
       answer with no run ID (an empty response) is handled like a lost
       one. The workflow takes no inputs, so a run can't be
       tied to the intent by its contents; the part is therefore
       judged by its outcome, not by which run produced it: if the
       answer is lost, or no run is visible yet, the operator doesn't
       guess among `workflow_dispatch` runs (a concurrent manual
       dispatch looks the same) but waits the workflow's own bound
       (at `afcdb38`, `timeout-minutes: 25` for `quality` and 5 for
       `deploy`, plus the hook's Vercel build, followed with `vercel
       deploy wait` once it is listed) for a ready deployment of the
       tip or a later one. Job timeouts bound
       execution, not queueing, and a repeated dispatch or hook request
       can cancel healthy work (GitHub cancels a pending run in the same
       concurrency group; Vercel: "If you send multiple requests to
       deploy the same version of your project, previous deployments
       for the same Deploy Hook will be canceled"), so it re-dispatches
       only on positive evidence that no submission is outstanding: the
       earlier dispatch's run is identified by its logged run ID and
       failed or was canceled before its deploy step started, in every
       attempt (read from the run's jobs and steps with `filter=all`
       through every page, since GitHub's default `latest` "returns jobs
       from the most recent execution of the workflow run" only, so an
       earlier attempt that posted to the hook isn't missed), the workflow has no run whose status
       isn't `completed` (GitHub lists `queued`, `in_progress`,
       `requested`, `waiting` and `pending` among run states, all
       treated as active), no run of the workflow, whatever its
       trigger, has started its deploy step in any attempt since the
       workflow was restored (a completed manual run may have an
       accepted hook job not yet listed, since the workflow's deploy job
       ends right after its POST, and an unrelated ready deployment
       doesn't settle it: such a run is waited for under the 30-minute
       rule below, after which the part either completes or hands off), and the project has no `QUEUED`,
       `INITIALIZING` or `BUILDING` production deployment. Two kinds of
       deadline are logged as absolute times and survive a crash: a
       visibility deadline, 10 minutes after each dispatch, by which its
       run must be listed; and one handoff deadline for the whole part,
       2 hours after the first dispatch intent, logged once and never
       reset by a re-dispatch. The part stops dispatching and hands off
       to a named frontend maintainer, logged, which it then awaits, at
       the earliest of: the handoff deadline; a dispatch whose
       acceptance stays indeterminate (its answer lost or without a run
       ID, or its run not listed by the visibility deadline) once its
       acceptance cutoff, a fixed time logged with the dispatch 45
       minutes after it (the workflow's 25 and 5 minute job timeouts
       plus 15 for the hook's build), has passed with no ready
       deployment of the tip or a later one; a run active for more than an hour; the
       need for a fourth dispatch (at most three in all, the first and
       two re-dispatches, each counted in the log before it is sent, so
       a crash just before sending still counts it and leaves its
       acceptance indeterminate); a run whose deploy step started with no deployment
       listed 30 minutes later; and a listed hook deployment that
       reaches `ERROR`, `CANCELED` or `BLOCKED`. A resume recomputes
       each limit from the logged times and fresh listings and hands
       off at once if any has passed. A run whose
       deploy step started may have sent its hook request (the workflow
       POSTs with `curl`, and the request can be accepted even if the
       run then fails, is canceled or loses the response), so such a run,
       whatever its conclusion, is indeterminate: if no deployment from
       it is listed 30 minutes after the step started, it isn't
       followed by a re-dispatch, which could cancel the accepted job,
       but by a logged handoff, and the minimum-verification check
       judges the deployment if it appears. Only a run that failed or
       was canceled before its deploy step started is retried. It
       logs the verified deployment's ID, source commit and compiled-in
       minimum, and requires a successful `quality` check on that exact
       commit (the workflow tests its checkout, then calls a
       branch-scoped hook that deploys the branch's tip then, which can
       be a later commit; a later commit counts only with its own
       successful `quality` check, waited for like a run; if that check
       fails, or never runs, the ready deployment can't complete the
       part: the operator logs it and hands off to a named frontend
       maintainer, and the part ends only when a ready build of a commit
       with a successful `quality` check is current with the recovered
       minimum, or the maintainer accepts a logged exception), with the run that produced it when that is known and
       otherwise the candidate runs (the deploy step only POSTs to the
       hook, so the deployment doesn't name its run). A run that
       failed or was canceled before its deploy step started is logged
       and retried, never counted; a listed hook deployment that reaches
       `ERROR`, `CANCELED` or `BLOCKED` is logged and never counted, but
       isn't retried: deployments don't name their run, so another
       accepted submission for the same tip may still be invisible, and
       a retry could cancel it under Vercel's same-version rule, so it
       goes to the handoff; a run whose deploy step started and
       whose deployment isn't listed goes to the 30-minute handoff
       above, not a retry (the workflow at `afcdb38` has `cancel-in-progress:
       true` for its per-branch concurrency group and its `deploy` job
       `needs: quality`, so a later push can cancel the dispatched run;
       a successful superseding run whose deployment is ready counts in
       its place); the part is done only when the current production
       deployment is a ready build of the dispatched tip or a later one
       (its status route reports its commit and compiled-in minimum,
       section 12) with the recovered minimum. If "Auto-assign Custom
       Production Domains" was off before the recovery, step (e)
       restores it off and the hook build is ready but Staged, which
       retrying won't change: with a named frontend maintainer's logged
       agreement the operator, holding the executor lease, logs an
       expected-deployment intent bound to that hook deployment's ID and
       promotes it explicitly (`vercel promote`) as a durable promotion
       phase (above): "promotion started" with the setting (off) is
       logged first; once `vercel promote status` shows no pending
       promotion it re-reads the setting, restores it to off if it
       changed and logs "setting restored", and a resume finding
       "promotion started" without that entry does the same; the part
       isn't done before that entry and a verification that the build
       is current with the recovered minimum; otherwise the
       maintainer accepts a logged exception (the build stays Staged
       and the prior setting is kept). If the workflow was disabled before, it stays disabled, and a named frontend
       maintainer accepts a logged exception that `main`'s tip wasn't
       deployed.
     - Pull requests: for every open pull request whose current head
       has no completed `quality` check (missing, canceled, or past
       GitHub's 30-day re-run window) it re-runs the check where GitHub
       allows a re-run of that head, and otherwise asks the author or
       maintainers for a fresh run (a new push, or closing and
       reopening the pull request). If the workflow stays disabled,
       neither is possible (GitHub: "you can't re-run those runs or
       their jobs while the workflow is disabled"), so each such pull
       request goes straight to a maintainer-owned exception. Asking
       isn't an end state: each pull request reaches one, verified
       against its current head when logged: a completed `quality`
       check on that head, the pull request closed, or an outstanding
       handoff that a named frontend maintainer accepts and owns (so an
       inactive author can't block the obligation).
     - Minimum: the minimum-verification obligation (above), started
       before the monitor stopped, keeps running after the release,
       because a hook job accepted before the minimum was
       persisted can first appear after the monitor stops and still
       carry the older minimum; it is logged fulfilled separately.
     Then it logs the catch-up obligation fulfilled. An unfulfilled obligation is
     a reserved-entry field, so a later recovery inherits it. A resume verifies it and runs whatever isn't
     logged done.

  After a restore with a restore intent logged, a resume first lists
  the target's restore jobs since the first intent, before choosing
  where to start: a job
  pending or its outcome uncertain re-establishes the gate (as in
  restore step 2, publishing the hold first only if it is absent)
  whenever the gate (in force only as defined
  above: "gate live and drained" logged for the deployed build's own
  minimum generation, with no publication intent logged) isn't in force, whether or not
  the hold is, and is resolved before anything else; once such a
  re-gate has reserved or deployed a generation above the record's,
  the release doesn't resume at all: restore step 3 runs at that
  generation first (restore step 2). Otherwise a resume starts at one of three steps. If the record holds the
  logged hold mark, at step (a). If the release is logged confirmed for
  the generation the record shows and the record has no mark, at step
  (e): it finishes step (e) (each part is idempotent), rerunning its
  checks (the history from the logged version and the activity over
  the lookback window, compared with the logged cursor's entry set) unless the release
  audit is logged complete, always against the logged cursor and the
  logged freeze version. When the audit is logged complete, the resume
  skips the history check and goes straight to any remaining step (e)
  work (closing incidents, re-enabling the logged workflows), the
  final redeploy, then releasing a held promotion interlock, and then
  the logged catch-up obligation if it isn't logged fulfilled (a
  dispatch is reconciled by its outcome, a verified ready deployment
  of the tip or later, not by a run ID). Otherwise, before any write, the resume settles
  every journaled write to the ruleset still without an outcome (the
  broker's rules, above) and reads the ruleset's history: if the first
  version after the logged one is the App's and carries the marker of
  this recovery's journaled disable (any epoch's), and the bracketed
  read shows it as the disable, it doesn't disable again and runs the
  checks; if the logged version is still the latest and every earlier
  disable is decided as not landed, it logs a fresh intent (the time,
  the App as the expected actor and its own epoch) beside the
  original, then disables under a new marker; otherwise, including a
  version whose marker no journal entry holds, it starts another
  recovery. Then, after a restore or an ordinary recovery alike, the
  final redeploy (above) unless it is logged done, then releasing a
  held promotion interlock unless it is logged released, and the
  catch-up obligation unless it is logged fulfilled; once the final
  redeploy is logged done no resume repeats it, so a legitimate later
  build that carries the recovered minimum isn't replaced; the
  minimum-verification obligation resumes on its own, whatever the
  interlock and catch-up state (starting or repairing its check, as
  above), and it does replace a current build whose minimum is lower,
  such as an older in-flight build that became current after a crash, because pushes after the operator's own
  disable are legitimate. Otherwise (an interruption
  between steps b and e before the confirmation), at step (c).

  Each refresh is bound to its own recovery-state
  read: its registry read is accepted, served and written only after that
  read succeeds (in either completion order), and only with that read's
  generation and fence, so a cold instance's first refresh can be
  accepted and written. If the recovery-state read shows a newer
  generation than the instance knew, the instance first discards its
  in-memory snapshot, floor and mark. A snapshot is served, or used in
  a floor comparison, only when its generation equals the generation of
  the instance's current recovery state; one from a newer generation
  waits for a re-read. The recovery state is one document with a fixed
  `_id`, always read by `_id`, because MongoDB's linearizable guarantee
  applies only to a filter that uniquely identifies a single document.
  Recovery-state reads use MongoDB's
  `linearizable` read concern on the primary, with `maxTimeMS` within
  the 1 s store timeout, and recovery-state writes use `w: "majority"`:
  a linearizable read reflects every majority-acknowledged write that
  completed before it started, so a successful read always sees an
  acknowledged recovery, and a read that can't establish this (a
  secondary, a timeout) is a failed read. A response from a refresh that started
  before the reset can still be served once with the old generation;
  the reset takes effect on every instance at its next recovery-state
  re-read, and an instance that can't re-read it stops serving
  snapshots once its cached state is 15 s old. Either way the abandoned
  snapshot is served for at most about 19 s after recovery (the 15 s
  validity of a state read just before recovery, plus one 4 s refresh in
  flight), also during a rate-limit wait
  or a MongoDB outage, a disclosed bound. The cost is availability: a
  MongoDB outage longer than about 16 s (15 s validity plus one 1 s
  re-read) puts every instance on factory-only responses. That withholds
  `commit` and launch-token quotes, and pages generated or regenerated
  then for a known launch token return 503 (token and launch pool
  pages) or show a graduated sale page without its label and swap link,
  unless the compiled-in blacklist already decides the token; a launch
  pool on F-LOCKS' pool-address blacklist gets F-LOCKS' 404 regardless,
  as that check needs no policy read. Pages
  already cached can still be served for up to 360 s (`s-maxage=60` plus
  300 s stale), as in "Cache lifetime". An instance that has never
  read the recovery state (a cold instance with the store down)
  treats every registry read as a failed policy read: it answers with a
  factory-only response carrying that read's factory list, so
  classification is kept and policy fails closed.

  If any of these steps fails (the ref read, the read at the SHA, the
  ancestry check, or the recovery-state re-read), the route may serve its last good snapshot only
  with that snapshot's own `readAt`, never a new one. It must keep that
  snapshot through an outage of any length, in durable storage shared by
  every server instance, so a cold instance or a redeploy starts with it.
  The frontend already has such a store: MongoDB through `MONGODB_URI`
  (database `vinuswap`, used by `src/pages/api/aliases.ts:40–44` and
  `src/pages/api/update_db.ts`, FE e905229). Writes must be safe when
  instances refresh concurrently and finish out of order:
  - the snapshot (verified list, blacklist, that revision's factory
    list, revision, `readAt`, generation) is one record, replaced
    atomically, ordered by generation first: a snapshot of a newer
    generation replaces one of an older generation whatever their
    revisions or `readAt`, with no compare call, so after recovery from a
    reset (`behind`) or a rewrite (`diverged`) the first accepted read
    replaces the abandoned record. Within one generation, ordering is by
    revision: a read whose revision is `ahead` of the stored one replaces
    it whatever the two `readAt` values (keeping its own true `readAt`),
    and for the same revision the later `readAt` replaces the earlier. A
    `behind` revision of the same generation never replaces it. The
    update is conditional on the stored generation, revision and `readAt`
    still being the ones checked; on a mismatch the route re-reads the
    record and checks again, within its deadline. So an older revision
    never replaces a newer one within a generation. A stored `readAt`
    more than 1 s later than the writer's own clock doesn't block the
    update, and no instance serves one;
  - the factory union is a separate record, merged with an atomic set
    union (such as `$addToSet` with `$each`), never a read-merge-write,
    so it never loses a factory that any instance has seen;
  - after a read, the route writes the union first and the snapshot only
    once the union write has succeeded, so every factory in a stored
    snapshot is also in the stored union.

  Every store call has a 1 s timeout (including the driver's server
  selection, whose default is 30 s). The frontend runs as Vercel
  functions (`vercel.json`, FE e905229), which can freeze or drop work
  left running after the response, so the route keeps the function alive
  until every write it started settles (the union and snapshot writes,
  and a mark write) and any alert it sent is delivered or logged
  (`waitUntil` from `@vercel/functions`; Vercel's
  docs point Next.js 15.1 or later to `after()` from `next/server`
  instead, and F-LAUNCH uses whichever of the two its Pages Router API
  route supports on the frontend's Next.js 16.4.5), or, on
  a platform without it, awaits those writes and the alert within their
  timeouts before answering. Alert delivery has a 1 s timeout, like a
  store call; past it the delivery counts as failed and the alert is
  written to the function log. The timeout keeps delivery and the log
  write well inside the function's time limit, which matters because
  Vercel gives `waitUntil` promises the function's own timeout and
  cancels them if the function times out. A failed store write doesn't fail a good registry read
  whose recovery-state re-read succeeded: the route still returns
  `source: read`, keeps the read in memory, and retries the write at its
  next refresh. A failed recovery-state re-read does fail the
  refresh (above). After a failed
  refresh it chooses between its own snapshot in memory and the stored
  one, resolving this in parallel with the refresh and within the same
  4 s response deadline, by revision, not by time: a descendant wins over its ancestor
  (the same compare check, cached), and for the same revision the later
  `readAt` wins. If the relation can't be determined (for example a
  GitHub outage that also takes down the compare API, with the pair not
  cached), or the two have diverged, it serves neither snapshot. Whenever
  the route has any factory list but no snapshot it can serve (that
  case, no snapshot record because the first snapshot write failed, or
  only a stored `readAt` in the future), it answers with a factory-only
  response: the union of the stored factory union, every snapshot's
  factory list it holds and the route's own compiled-in factory list,
  `servedAt`, `source: factories-only`, and no
  revision, verified list, blacklist or `readAt`. A comparison still
  unresolved at the deadline gives the same factory-only response. Every
  surface uses a factory-only response's factories for eligibility, so
  their tokens stay launch tokens, and treats the response as a failed
  policy read: the ticket withholds launch tokens' quotes and
  signatures, the token and launch pool pages return 503, and the sale
  page withholds `commit` and shows "status couldn't be checked" for a
  graduated launch. The compiled-in blacklist still takes precedence: a
  token it lists gets the blacklisted behaviour on every surface, never
  the 503 or the unknown label.

  Each instance also keeps a revision floor: the newest revisions it has
  served, written or read from the store, kept as a set while their order
  is unresolved. It serves, or reuses for the 15 s window, a snapshot
  only if its revision is `identical` to or `ahead` of every revision in
  the floor. So when memory holds `A` and the store returned `B` with
  their order unresolved, both stay in the floor, and if the store then
  fails the instance serves neither: it gives the factory-only response
  with both factory lists until their order is known. Each instance also
  keeps an append-only factory union in memory, separate from any
  snapshot: every factory it has served, read or written. Every response
  includes it, so a factory the instance once reported is never dropped
  when it later falls back to an older in-memory snapshot. When it
  serves a stored descendant, that snapshot replaces its in-memory one,
  keeping the snapshot's original `readAt` and its from-store provenance
  (so the 1 s skew allowance still applies). When its own background
  write loses to a newer stored revision, it drops its own read, adopts
  the stored one as `fallback` (so `commit` is withheld) and starts a
  refresh on the next eligible request (after any rate-limit wait)
  instead of reusing it for 15 s. So an instance never serves an older blacklist
  after a newer one, even if the store becomes unreachable again. A cold instance
  that can reach neither the store nor the registry has neither, so only
  the compiled-in list applies (T17). Past 60 s the snapshot never passes the policy age check, but its factory
  list stays usable, because that list is append-only.

  The ticket adds the time since its own request. It measures that with
  two browser clocks and takes the larger: `performance.now()`, which
  doesn't jump when the clock is set but can stop while the device sleeps
  on some browsers, and `Date.now()`, which keeps counting through sleep:
  `elapsed = max(perf at use − perf at request, Date at use − Date at request)`
  and `age = (servedAt − readAt) + elapsed`. Every response with a
  snapshot also carries `stateValidFor`, the seconds left on the serving
  instance's recovery-state validity at `servedAt`; the ticket treats
  the policy as expired once `elapsed > stateValidFor`, so the about
  19 s bound after a registry recovery holds at the point of use too,
  not only when the route serves. It checks `age ≤ 60 s` at the
  point of use: after the factory list and launch lookups have finished,
  immediately before it sends a quote request, and immediately before it
  opens the wallet prompt. If the policy expired during the lookups, it
  fetches it again and repeats them. Right before it asks the wallet to
  sign, it always fetches a new policy response, without reusing the
  quote's, and reruns the factory list and launch lookup, then checks the
  age again. A factory listed less than 15 s before signing can still be
  missed, within the route's reuse window, and while refreshes fail one
  listed after the last stored snapshot is missed until a refresh
  succeeds (T17). Whenever the age is over 60 s or `elapsed` passes
  `stateValidFor`, it fetches the policy again. It also discards the
  policy, so a fresh read is needed before signing, when:
  - the page becomes visible again or is resumed or restored
    (`visibilitychange`, `resume`, `pageshow` from the back-forward cache);
  - `Date` elapsed is negative (the clock went back), or the two clocks
    disagree by more than 5 s.

  Server times are compared only with server times, and browser times
  only with browser times, so the browser's clock offset doesn't matter.
  `readAt` and `servedAt` can come from different server instances, so
  the spec assumes instance clocks synchronised (NTP) to within 1 s. An
  instance serving a snapshot that another instance read (from the store)
  reports its `readAt` 1 s earlier than stored, so skew within that bound
  never makes the age look smaller than it is. A negative server age
  (`servedAt` earlier than `readAt`) counts as a failed policy read.
- **The policy read fails or is too old.** For a launch token, the ticket
  fetches no quote and submits nothing for signing. It says the token's
  status couldn't be checked, and retries. A token outside the launchpad
  keeps F-LOCKS' behaviour.

For every selected token, the ticket refreshes the factory list from the
policy response and repeats the launch lookup. For every launch token, it
also checks the blacklist and the verified status, and for an unverified
one its lock state. It does this:

- before every quote request;
- again right before it asks the wallet to sign the swap.

The ticket's factory list is always the union of the compiled-in list
and every factory list (both fields) it has received in this tab, kept in
`sessionStorage` under `launch-factories:207` so it survives a reload
(with "Storage unavailable" above, in memory for the current page only);
the list is append-only, so a later response that lacks a factory doesn't
remove it. When a policy read fails, the
ticket runs the launch lookup against that union. A token found to be a
launch token that way is treated as a launch token whose policy read
failed: no quote, nothing submitted. A failed policy read
leaves a token that isn't a launch token on F-LOCKS' behaviour.

What happens on a change:

- **Became a launch token** since the quote (for example, its factory was
  just listed): the ticket drops the quote. If the token is unverified, it
  shows the launch warning and fetches nothing until the trader
  acknowledges it.
- **Blacklisted:** blocked, and nothing can be submitted.
- **Lost its verified status** since the quote: treated as unverified from
  then on. The warning is shown, and nothing is submitted until the trader
  acknowledges it.
- **Gained verified status:** no acknowledgement is needed.
- **Lock state differs** from the acknowledged one (unverified tokens): the
  ticket drops the quote, shows the warning again, and fetches nothing until
  the trader acknowledges again.
- **A read fails:** the policy read, as in the previous list; a launch
  read, as under "Failure" above.

A token outside the launchpad keeps today's import warning, unchanged.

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
- the owners of the Controller and OverridableFeeManager (the Deployer EOA
  now, VinuSafe later), and whoever controls any other fee manager a launch
  snapshots (unknown);
- a scammer copying a real token.

| # | Threat | Mitigation | Test that proves it (BE#32 unless noted) |
|---|---|---|---|
| T1 | The creator withdraws the LP (rug pull) | The NFT sits in an ownerless vault, under an NPM-enforced `lock`: permanent by default, ≥ 365 days if timed | `decreaseLiquidity` reverts `Locked` up to `unlockTime`; there is no vault path to move the NFT early; a permanent lock has no `release` |
| T2 | The team dumps its allocation | `T` ≤ 20%; nothing before a cliff of ≥ 90 days; linear accrual over a total duration of ≥ 365 days, with the cliff shorter than the duration; no revoke and no owner (section 4.5) | `release()` reverts before `start()`; nothing releasable before the cliff; `vested(t)` matches section 4.5's formula at the cliff, the middle and the end; supply invariants hold |
| T3 | The token is minted, taxed, paused or blacklisted later | `LaunchToken` has no owner and no such code | the token's ABI has no privileged functions; transfers are exact |
| T4 | A sniper buys before others at a lower price | Fixed price, pro-rata fills | allocations are the same whatever the commit order |
| T5 | The launch pool is created early: at a bad price, with edge ticks filled to `maxLiquidityPerTick`, with many tiny ticks, or with liquidity just above `P` | Graduation only uses a candidate with no pool, and creates it itself at `P` (safety, unconditional). The candidates depend on the previous block's hash, and one block can take at most four of the five (liveness, given the ordering property, section 5.5) | **synthetic fork tests**, both token orders, with the fork's block gas limit raised so the setup fits: pools created for candidates 0–3 (by `createStandardPool` and by the owner's `createPool`), then graduation picks candidate 4 and mints at exactly `P`; all five taken makes `graduate()` revert, and a later block succeeds. **Production-limit checks**: the live pool runtime × 200 × 5 > `MaxBlockGas`, and `graduate()`'s measured gas limit fits beside at most three pool creations in a 20,500,000 block |
| T6 | The Controller's defaults change between `createLaunch` and graduation | Graduation requires the snapshot values when it runs, and reverts otherwise; refunds if they're still changed when the window closes (section 7) | each default changed to zero and to another valid value, then graduation reverts, then refunds work after the window; each default changed and then restored within the window, then graduation succeeds; two launches created on opposite sides of a fee-manager change, where only the later one can graduate |
| T7 | Standard pools are switched off, so graduation can't happen | Fail and refund after `endTime + 7 days` | defaults zeroed, then `Failed`, then `refund()` returns every commitment |
| T8 | The launchpad owner's key is compromised | The owner can only pause new launches and hand over ownership | every public function, called by the owner, can't move funds; the pause leaves existing launches working |
| T9 | Fee-manager or Controller owner abuse on a launch pool | Inherited trust, disclosed (section 7) and shown on the pool page (F-TRUST #129, F-LAUNCH) | F-LAUNCH shows these values, including the factory owner's `setFeeProtocol` and `collectProtocol` powers on graduated launch pools; a BE#32 fork test where, after `transferFactoryOwnership`, the new owner sets the protocol fee and collects accrued protocol fees to an address it chooses, while the Launch LP's liquidity and already-accrued LP fees stay untouched, and later swaps credit LPs the fee minus the protocol share |
| T10 | The vault's NFT is approved or `permit`ted away | The vault never approves anyone and has no ERC-1271 | `permit` for a vault-held NFT, with any signature, is rejected (it reverts: either inside the missing `isValidSignature` call or on `Unauthorized`) and `getApproved(tokenId)` stays zero; the vault has no approve path |
| T11 | Someone impersonates a verified token, before or after graduation | ASCII-only names; on the sale page and the token page, an "unverified" label, `noindex`, no sitemap entry, the collision warning, and a warning acknowledged before the first commit or quote | F-LAUNCH SSR, sale-page and selection tests (section 8) |
| T12 | Reentrancy through a token or a callback | Plain ERC-20, WVC only, `nonReentrant`, CEI; `LaunchSale` has no pool callback | reentrancy attempts through `commit`, `claim` and `refund` revert; calling a pool-callback selector on `LaunchSale` reverts |
| T13 | Donations or a forced balance skew the accounting | Internal accounting only | sending tokens or WVC to the sale doesn't change graduation or claims |
| T14 | Rounding drains or locks funds | Tokens round down; the oversubscribed charge rounds up; graduation spends exactly `R`; a buyer loses under 2,501 wei (section 5.2) | fuzz test: Σ payouts ≤ Σ commits; every buyer can claim or refund; an oversubscribed fixture (both totals at least `H`) where many buyers at the 0.001 WVC minimum, each plus a one-wei perturbation, don't change `R = H` or what graduation spends; an undersubscribed fixture where the same perturbations move `R = C` by exactly the wei added, and graduation spends exactly that `R`; a commit one wei below the minimum is rejected. The allocation arithmetic is also fuzzed alone, down to one-wei commitments |
| T15 | Graduation is griefed, runs out of gas, or funds are stuck forever | Graduation is permissionless and retryable; it uses at most 9,000,000 gas; the 7-day window, then `Failed` | no state lets funds stay unclaimable forever; `graduate()` gas at the costliest corner ≤ 9,000,000 |
| T16 | The deploy or handover goes wrong (wrong Safe, an early launch, the deployer unpausing) | The constructor makes VinuSafe the pending owner and leaves no owner; deployed paused; preflight reads, Safe hash validation | the deployer can't call `unpause`, `pause` or `transferOwnership`; fork rehearsal (BE#32) with the real Safe owners impersonated; then BE#49's reads |
| T17 | The token page reads fail and the page shows no warning | Section 8, "Failure", gives the full rules. In short: `launchOf` succeeds and a launch read then fails: an unverified launch token's token and launch pool pages return 503 `no-store`; a verified one's get F-LOCKS' pages without the launch section when F-LOCKS' scan contains them, otherwise 503. `launchOf` itself fails: F-LOCKS' output for the token's registry status, which is verified only for a registry-verified token. That case is a residual risk, disclosed: an unverified launch token's server page shows it as an unknown token (F-LOCKS' warnings, import flow or 404), without the launch section. The swap ticket keeps a positive `launchOf` in `sessionStorage`, so one failed read there, even after a reload, can't drop the launch checks. The ticket has the same residual whenever `launchOf` fails before it has seen a positive result, such as on the first load in a new tab or after a reload with storage denied: it gives F-LOCKS' flow, with F-LOCKS' own import warning. The same holds, while refreshes fail, for a factory newer than both the build and the last stored snapshot, unless the tab already received it: one listed after that snapshot was read, or any factory newer than the build when nothing was ever stored or a cold instance can reach neither the store nor the registry (section 8, "Which factory list"). Until a refresh succeeds, the ticket may quote and sign that factory's tokens with F-LOCKS' flow on a `fallback` at most 60 s old. Also disclosed: after a registry rewrite that breaks the fast-forward-only rule, a lagging replica can keep the abandoned policy current, with refreshes accepted and served as `read` (so `commit` stays available), until the operator recovers or, on each instance, until it detects the rewrite (a `diverged` result) or reads the published mark, within about 19 s of publication (while publication fails, other instances can continue; the detecting instance raises an alert at once). From then on that instance withholds `commit`, but snapshots it already held are still served as `fallback`, so launch-token quotes and signatures under the abandoned policy stay possible while each snapshot is at most 60 s old and, at the ticket, while `elapsed ≤ stateValidFor`. A database restore is handled as a recovery (section 8), with policy reads off from before the restore until the repaired record is in place, so it costs availability (factory-only responses); every legitimate factory stays classified through the deployment record, and only a factory that a removed registry commit listed in breach of the recorded-factories rule (Lists#119) can lose launch classification when the store can't be read and GitHub's activity record doesn't reach back; its tokens get F-LOCKS' flow with its import warning. A ref change made by lifting the recovery's ref freeze, or a push already in flight when the freeze was enabled that lands after the writer-quiescence check (section 8, "The ref freeze"), can be served from the hold's clearance until the operator's checks start another recovery and instances read its mark (a change listed at once is caught by step (d) or by the check right after the disable; one listed late, even timestamped before the checkpoint, is caught by the second activity read, at least 10 minutes after the disable, within the 24-hour lookback window), within about 19 s of its publication, or, if that mark write is rejected, until the gate fallback is in place and drained (the gate is deployed at once, not delayed by the promotion interlock, which completes alongside it). A ref change during the release that GitHub's activity API lists only after the release audit's second read (at least 10 minutes after the operator's disable) can be served until the next recovery, which reconciles it if it is listed within its 24-hour lookback; one listed later than that, after a later checkpoint has passed it, can be missed for good. When a resumed restore or step (a) of releasing the hold finds a restore job pending after the generation was published (with the hold cleared or still in force), instances can keep serving that published generation's policy until each reads the operator's hold mark (about 19 s, none when the hold is still in force) and then from `fallback` snapshots while each is at most 60 s old (and at the ticket while `elapsed ≤ stateValidFor`), and a production deployment someone promotes or deploys (Staged included, reachable at its unique and generated production URLs) during a restore, despite the promotion interlock, can serve whatever the record supports until the operator's once-a-minute check finds it and its removal or the re-gate drains, and one created and deleted between two checks can serve undetected for at most one check interval plus the drain, extended by any period in which deployment listings fail or the monitor is down (each of which alerts and blocks progress until a complete listing) and by any time a found deployment's removal or re-gate takes to verify; a deployment from a hook request accepted just before revocation can first appear after the gate record is logged (Vercel returns only a pending job), and is served until the next monitor check removes it, within the same bound; one that first appears after the monitor stops at release (the release's final listing catches one that appeared before the stop) is served after the generation is published, so it reads the published, recovered record and no gate is needed against it; but its first visibility doesn't show when its build input was captured, and Vercel doesn't document whether a job accepted before the build input changed uses the old or the new value (existing deployments "keep their original values"), so it may carry the older compiled-in minimum; it still enforces the runtime minimum, which every deployment reads at runtime with a refresh time proving it at most about 16 minutes old (the 15-minute freshness bound plus the 60 s skew allowance), so once the operator's 970 s wait has passed since the raise it refuses a record below the recovered generation, and the minimum-verification obligation's 24-hour check removes or replaces it as defense in depth; the same holds for a recovery that held no interlock, whose hooks and push builds stayed live, so a push build in flight when the setting is raised can become current with the older minimum; the check lists every production deployment, so one reachable only by its unique or generated URL is removed too (those URLs are behind Deployment Protection, so meanwhile, while it stays on, only those it admits reach it: team members, bypass-secret holders and any configured exception such as a shareable link or trusted source, which the rehearsal records); one that first appears after those 24 hours (Vercel documents no limit on how long an accepted hook job stays pending) keeps the older compiled-in minimum but still enforces the runtime minimum; what remains is the runtime minimum's own trust: a team member able to write the Global Config store, or to restore one of its backups, can lower it (the same trust as the project settings): a one-time lowering (a restored backup, a single stray write) carries a refresh time that ages out, and the refresher refuses to refresh the lowered item and alerts, so instances fail closed within the freshness bound rather than accept it; but the refresh time is stored in that same item, so a party that keeps writing the store with fresh refresh times can sustain a lowered minimum for as long as it keeps writing, and then only the refresher's alert at every run, the 24-hour check within its window, and the operator's minimum repair stand against it; and a Global Config outage, exhausted read quota or a stalled refresher (a refresh time outside the 15-minute freshness bound) is a failed read, so instances fail closed to factory-only rather than serve without it; and for the freshness bound after each raise (which the operator waits out before clearing the hold) an instance may still accept the previous value, longer if an instance's clock is off by more than the 60 s skew allowance (the status route reports its clock and the 24-hour check alerts on it, but a drift between checks is undetected); a party controlling the provider broker or the mark writer, or holding the dedicated Vercel user's sign-in, the GitHub App's key or the database credential either of them holds, isn't fenced by the executor (the mark writer's credential can change the whole record, since MongoDB grants `update` per collection, not per field); a broker outage blocks deployment changes, GitHub writes and the refresher's writes (not the mark) until it recovers or the break-glass path runs, so in normal operation every instance fails closed to factory-only about 16 minutes after the last refresh, and a broker outage together with a refused mark write leaves the abandoned policy served until one of them recovers or, if sooner, until instances fail closed that way; and, if the job completes before the gate build is drained or the hold-mark write is rejected, a record restored from a backup taken after that publication can be served without the hold until the drain; a record restored from an earlier backup is below the build's minimum and gives factory-only responses from each instance's next recovery-state read. A drain, cleanup or prune has no unconditional time bound: with the team's deletion quota free it takes one ten-minute window per 150 outstanding non-current deployments, the count a complete listing shows (more than 100 when deployments accumulated between pruner runs or during a recovery), and the team's other projects, which share the quota, can lengthen it for as long as they keep deleting; a gate isn't logged drained meanwhile, so this costs time, not safety. A write to `LAUNCH_MIN_GENERATION` that lands even after its call timeout can lower the persisted variable until the refresher's next read (within 5 minutes) alerts and the operator raises it again; a build started meanwhile still compiles in the runtime minimum, which is never lower, so only the defense in depth is weakened. During break-glass closing, GitHub-side recovery steps (a hook rotation, the interlock's workflow disable and run cancellation, workflow and ruleset changes) wait until break-glass ends, logged pending, while the gate can still be deployed, drained and certified on the interlock's Vercel half (a run meanwhile posts only to a revoked hook, but pull requests keep getting CI checks until the workflow is disabled); and after a broker failure GitHub writes wait until the old host is confirmed terminated, which an unreachable host makes a manual deletion at its hosting provider. While another project of the team exhausts Vercel's deletion quota, an unexpected deployment the monitor or the post-release check must remove stays reachable, alerted on, until the window resets. An unacknowledged workflow-disable request that lands even after the release audit's last workflow re-read can leave publishing through that workflow off after the audit completed, an availability cost only (no policy is served from it; likewise, while a promotion interlock is held the frontend's pull requests get no CI checks), caught by the 24-hour follow-up check the release record schedules if it lands before that check; one landing after the follow-up can stay unnoticed until someone sees publishing stopped. A restore insert delayed past a later recovery and a second loss of the record recreates it at an older generation, which every instance refuses as below its minimum (and a delayed generation-0 bootstrap insert recreates it inactive, which every instance refuses too), so instances stay factory-only until the operator's record-loss procedure completes, an availability cost only. A re-created database user doesn't cut the old instance's open connections at a known time (a router's user cache refreshes every 30 s by default, and a failed refresh keeps the old privileges), so retirement bounds the credential, not its open connections, and only the write ID keeps their late record writes out. While Vercel's rolling-release read has an unknown outcome (it fails, or answers null with the listing incomplete or a `READY` production deployment's substate unshown), the gate is still promoted but not certified and nothing is removed; while a rollout is known in progress the gate isn't promoted until a maintainer aborts it or it ends; either way a recovery waits on its certification. While a rolling-release configuration merely shows, even with a conclusive answer, or a promote or rollback job is pending or in progress, no role removes anything, so an unexpected deployment stays until a named maintainer turns the configuration off or the job ends; the monitor alerts throughout. A first substate sweep over many deployments without a listed substate delays the first removal by about one minute per 300 of them, and a sweep discarded by a rolling-release configuration starts again. A promote or rollback job still running 3 minutes after it was requested is stale: removals stay held and it is alerted on until the gate's promotion supersedes it or a named maintainer resolves it, and a promote Vercel refuses with `409 Conflict` is retried for at least that long. Dashboard promotes and rollbacks are kept to named maintainers behind the promotion fence; one made without it can race a removal and target the deployment being removed, which the repeated read after each removal alerts on as an availability incident. If a recovery's fencing write on an existing mark or hold fails, a delayed clearance from an earlier attempt can remove that mark, and instances can refresh, and offer `commit`, under the abandoned policy until a replacement mark is confirmed and has propagated (the operator re-reads every 10 s, plus about 19 s) or the gate's drain is certified, whichever is first, and quotes and signatures from a snapshot held at that point stay possible while its `age ≤ 60 s` and `elapsed ≤ stateValidFor`, unless the drain or a new generation ends them sooner; the gate isn't the boundary on deployment, since earlier deployments serve until they are removed and drained. The gate fallback starts at once (with the broker down its deploy waits for the broker or break-glass, and every instance fails closed about 16 minutes after the last refresh). After recovery an instance can serve the abandoned policy for up to about 19 s, including during a MongoDB outage; the ticket enforces the same bound at the point of use through `stateValidFor`. In exchange, a MongoDB outage longer than about 16 s puts every instance on factory-only responses: `commit` and launch-token quotes are withheld, and newly generated or regenerated pages for known launch tokens return 503 or lose the graduated sale label and swap link, unless the compiled-in blacklist decides the token or the launch pool is on F-LOCKS' pool-address blacklist (404 regardless); already cached pages can be served for up to 360 s (section 8, "Policy source and freshness"). Disclosed | F-LAUNCH SSR tests with a failing `launchOf` for a registry-verified, a blacklisted and an unknown token, each getting its F-LOCKS output; a test with a failing launch read; ticket tests where `launchOf` fails after a positive result, before and after a reload |
| T18 | A blacklisted launch token stays tradeable in the UI | Blacklist precedence (section 8) | F-LAUNCH test: a blacklisted launch token gets F-LOCKS' blacklisted output |
| T19 | The creator commits to their own sale to fake demand | Allowed: they pay the same price. The page shows the amount raised and the oversubscription ratio, not a buyer count, which is easy to fake with many addresses | — (residual, disclosed) |
| T20 | Validators manipulate timestamps | Every window is hours or days long, so a few seconds of drift doesn't matter | — |
| T21 | The chain's rules change after deployment so that one block can hold five pool creations, or the ordering property in section 5.5 doesn't hold | Section 6's preflight checks the rules before deployment. The ordering property is an unproven assumption, and its audit is a deployment gate (section 5.5). If either fails, an attacker who takes all five candidates in every block until the window closes can stop a launch from graduating. Buyers then refund in full. Running sales graduate or refund. The owner pauses new launches. If the gas rules changed, they stay paused until a factory with more candidates is deployed. If the ordering property fails, more candidates only raise the cost, because the attacker can spread pool creations over several blocks: new launches stay paused until a reviewed redesign, or the conditional-liveness amendment, is merged | a test of repeated failed graduations through `endTime + 7 days`, then `Failed` and full refunds; BE#49 re-runs step 0's chain reads; residual, disclosed |
| T22 | A validator or block producer reorders transactions to take every candidate | One block can't hold five pool creations, whoever orders it (T5). Taking candidates across blocks needs the ordering property to fail (T21) | covered by T5 and T21 |

## 10. Test obligations handed to LP-CONTRACT (#32)

`LP-CONTRACT` must have a test for every rule in sections 4–7 and every
threat T1–T16 and T21 above. At minimum:

- bounds: each bound in section 5.1 is accepted at its limit and rejected
  just beyond it, using limits that are jointly feasible with the other
  bounds. `S` has no bound of its own: test the `T` bound at its smallest
  value and at its largest valid value (accepted). Exactly `T = 20%` isn't
  always reachable: at 5,000 bps with a supply of 10^24, the largest valid
  `T` is 20% minus 1 token-wei (section 5.3's table), so test exactly 20%
  only with supplies that allow it. The smallest `T` depends on
  `lpQuoteBps`: at 5,000 it is 0, or 1 token-wei when
  `totalSupply ≡ 2 mod 3` (test a supply of each residue mod 3); at 10,000,
  `T = totalSupply − 2S`, so it is `totalSupply mod 2` (test an odd and an
  even supply). Also test the nearest `S` values that push `T` below 0
  or above 20% (rejected, without underflow), at `lpQuoteBps` 5,000 and
  10,000. The timed lock is accepted at 10 years and rejected one second
  beyond. A commit below 0.001 WVC is rejected;
- the parameter corners in section 5.3's table, in both token orders:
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
- the gas budgets: `createLaunch`, `graduate()` (including the full
  five-candidate scan) and the factory's deployment each succeed with a gas
  limit of 9,000,000 at their costliest corner, below the 9,944,672
  transaction cap (section 4);
- money in and out (section 4.3): `commit` with mismatched `msg.value`,
  with a failing `transferFrom`, and below the minimum; a second `claim` or
  `refund`; a mint on a fork where NPM holds a native balance, checking the
  WVC actually taken and the zeroed approvals;
- the Launch LP's `lockedUntil`, read back through the 11-field `positions()`;
- each time boundary in section 5.2, at the exact second on both sides;
- EIP-3860: every creation code, and every init code a contract deploys,
  at most 49,152 bytes with its arguments;
- the vault: no approve, no ERC-1271, fee collection, `setFeeRecipient`, and
  `release` only for a timed lock after it expires, including to a contract
  beneficiary that has no `onERC721Received`; `createLaunch` with a timed
  `lpBeneficiary`, a `feeRecipient`, a `proceedsRecipient` or (when
  `T > 0`) a `teamBeneficiary` equal to the factory's `LaunchLpVault`
  reverts, each case separately, and `setFeeRecipient` to the vault reverts,
  and so does each of those recipients equal to the launch's own new
  `LaunchSale` or `LaunchVesting` address (with both addresses
  predicted from the factory's nonce, each pairing separately), and
  `setFeeRecipient` to that launch's sale or vesting, and to that
  launch's pool (with fees accrued first: each refusal leaves them owed,
  a later `collectFees` pays them to the valid recipient, and the final
  collection at `release` pays the rest there),
  while release to a distinct beneficiary succeeds and moves the NFT out
  of the vault;
- vesting: the schedule at the cliff, at the middle and at the end, and
  `start(token)` callable only by the launch's sale;
- ownership: the constructor leaves `owner() == 0` and
  `pendingOwner() == VinuSafe`; the deployer can't unpause; two-step
  transfers; a mistaken but reachable pending owner can accept and
  unpause (the test shows why step 1's `pendingOwner()` check and the
  deployment record's exclusion are what protect against it); the pause
  scope; `renounceOwnership` reverting;
- the preflight's chain checks against rules fixtures: it stops when
  `MaxBlockGas` reaches 5 × 200 × the pool runtime size, when
  `MaxBlockGas` is below `MaxEventGas` (a reduced block limit with the event
  limit unchanged), and when the transaction cap is 9,000,000 or less;
- the section 6 rehearsal, with both Safe transactions executed through the
  impersonated owners, and the validation scripts' hash check;
- invariants and fuzzing:
  - token conservation, checked once in the state right after
    `graduate()`, from the amounts graduation itself moved:
    `token.balanceOf(LaunchSale) == sold`; when `T > 0`,
    `token.balanceOf(LaunchVesting) == T`, and when `T = 0`, no
    `LaunchVesting` was deployed (its address is zero) and `T` counts as 0; the dead address received exactly `(S − sold)` plus the LP
    allocation the mint didn't take, and `sold` + the launch tokens the
    mint took (its return value) + `T` + that burned amount
    `== totalSupply`. It uses the mint's own figures, not the pool's or the
    position's later balances, which trading changes; in the same state,
    before any buyer claims, `proceedsRecipient`'s WVC balance rose by
    exactly the proceeds `R − Q` plus the WVC the mint didn't take;
  - buyers stay covered after every `claim()`: the tokens still owed to
    buyers who haven't claimed are at most `token.balanceOf(LaunchSale)`,
    and `Σ tokens claimed + Σ tokens owed ≤ sold`;
  - WVC solvency: `Σ refunds + Σ charged == Σ commits`, and graduation pays
    out exactly `R ≤ Σ charged` (LP quote, proceeds, and the WVC the mint
    didn't take), so every buyer can always claim or refund, in every
    reachable state.

F-LAUNCH (FE#147) tests section 8:

- every precedence rule;
- the sale page, keyed by factory and launch ID, including its pre-commit
  acknowledgement and its 503;
- the launch pool page, including that the token page's pool link returns
  200;
- `T = 0`, and every lock display state;
- every failure case, including a failing `launchOf`, which leaves F-LOCKS'
  output unchanged (for a registry-verified token, both with a whitelisted
  pool, giving the verified page, and without one, giving 404), and a failing `LaunchVesting` read;
- a verified launch token with a failed launch read: its token page and
  launch pool page get F-LOCKS' pages without the launch section (200,
  `no-store`) when F-LOCKS' scan contains the launch pool, and 503
  `no-store`, not a 404, for a fixture where the scan succeeds and contains
  no pool with the token (for example, the whitelist cache predates the
  verification);
- with a launch token's `pool()` read failing, both its launch pool's URL
  and another non-whitelisted pool of the token get 503 `no-store`;
- a launch pool on F-LOCKS' pool-address blacklist, with both tokens
  verified: 404 and never routed, also when a launch read or `pool()`
  fails, and no pool link on the token page;
- a factory only in the policy route's last good snapshot, more than 60 s
  into a registry outage: its tokens stay launch tokens, and its sale page
  is served with `commit` withheld;
- a factory added between quote and signing while the quote's policy
  response is still at most 60 s old: with a successful refresh, the fresh
  response fetched before signing recognises it (when listed at least
  15 s before); with the refresh failing, the `fallback` doesn't, the
  token gets F-LOCKS' flow (the T17 residual), and after recovery the
  first `source: read` response recognises it, drops the quote and asks
  for the acknowledgement;
- the policy expiring while the factory and launch lookups run (slow
  RPC): the ticket refetches the policy and repeats the lookups before
  the quote request and before the wallet prompt;
- the route unreachable after the tab received a factory list: a token
  of a factory in the tab's union first selected after the failure is found as a
  launch token from the tab's list, and its quote and signature are
  withheld;
- the policy route unreachable after the ticket stored a positive: the
  token stays a launch token, and its quote and signature are withheld as
  for any failed policy read;
- a failed refresh served with a fallback snapshot at most 60 s old:
  `source: fallback`, so the sale page withholds `commit`, while the
  ticket still quotes on a snapshot exactly 60,000 ms old and not on
  one 60,001 ms old;
- a factory added to the registry after a tab opened: consecutive checks
  across the route's refresh boundary, where the check before the refresh
  doesn't see it and the first check after it does; from then the ticket
  treats its tokens as launch tokens, including a token
  first selected as an ordinary one, which drops its quote and asks for the
  acknowledgement before signing;
- a cold server instance during a registry outage starts with the durable
  last good snapshot, including a factory that a warm instance discovered
  before the outage; with nothing ever stored, or with the store also
  down, only the compiled-in list applies; after a first read whose union
  write succeeded and snapshot write failed, a cold instance during an
  outage uses the stored union's factories and withholds launch tokens'
  quotes and signatures;
- an instance whose snapshot read and write fail while its
  recovery-state reads succeed observes an ancestor at 11 s while
  another stores its descendant (adding a blacklist entry) at 10 s;
  when its snapshot reads recover and a refresh fails, the instance
  serves the descendant; when the relation can't be determined (compare API down,
  pair not cached) or the two have diverged, it returns a factory-only
  response with both snapshots' factories, and a new tab still classifies
  a token of a factory only in one of them as a launch token and
  withholds its quote and signature;
- N concurrent requests to one instance of the policy route cause one
  upstream ref read and at most one in-flight recovery-state re-read; a read is reused for at most 15 s with its original
  `readAt`; after a failed refresh the route retries at least 5 s later,
  doubling up to 10 s; with a first refresh failing by 19 s, recovery
  right after and a request every 5 s, quotes aren't interrupted and
  `commit` returns at the first successful refresh; with a read at 0 s, a
  first refresh failing at 58 s and recovery at 59 s with requests at 61 s
  and 72 s; refreshes failing at 47 s and 61 s with recovery at 59 s
  during the second; and a retry hanging from 59 s to 63 s with recovery
  at 59.5 s: in each case the first eligible request's refresh succeeds
  within 4 s, and quotes resume then; an off-phase cadence (requests every
  5 s, not aligned with the waits) gives refresh starts no earlier than
  the stated times;
- a cold instance after a partial write (the union write succeeded and
  the snapshot write failed, or the union write failed so the snapshot
  write was skipped): it serves the previous stored snapshot with that
  revision's own three lists, and every factory in any stored snapshot
  is in the union;
- two instances whose refreshes of the same SHA finish in reversed
  order: the store keeps every factory either saw and the snapshot with
  the later `readAt` (the descendant-with-earlier-`readAt` case is tested
  separately below); a
  store write that fails still returns `source: read`; a union write that
  fails leaves the stored snapshot unchanged;
- a hanging ref request or a hanging read at the SHA: the response comes
  within the 4 s refresh deadline, as `fallback` where a usable snapshot
  exists, and the refresh schedule above holds;
- a successful registry read and fence re-read, with the store write
  hanging: the response is `source: read`, and the write gives up after
  1 s; a successful registry read with the recovery-state re-read hanging: the
  response is `fallback` with the held snapshot's original `readAt` (or
  factory-only), and `readAt` isn't renewed;
- the first deployment: with the provisioned generation-0 record, the
  first refresh serves `source: read` and writes the first snapshot;
  without the record (not provisioned, or lost in a restore with an
  abandoned generation-0 snapshot present), every instance treats the
  missing record as a failed read and serves factory-only;
- a hanging store with the registry also failing: the instance serves
  its own snapshot in memory as `fallback` if it has one, while its
  cached recovery state is under 15 s old, then factory-only; with no
  snapshot the policy read fails;
- a warm instance idle past 60 s whose refresh fails while the store
  holds a 20-second-old snapshot from another instance, of the same
  revision or a descendant whose relation is cached: it serves the stored
  one;
- a stored `readAt` in the future (an instance clock ahead by more than
  1 s): not served and doesn't block newer snapshots; a response with
  `servedAt` earlier than `readAt` is a failed policy read; a snapshot
  served from the store reports `readAt` 1 s earlier than stored, and with
  two instance clocks 1 s apart the reported age is never smaller than
  the real one;
- two reads arriving in reversed order, where the later-sent one
  observes an older revision (an ancestor of the held one): it is a
  failed read, the newer revision and its blacklist stay, in memory and
  in the store; a rewritten `main` (`diverged`, or 404 for the held SHA)
  is refused; a compare call that returns 403, 429 or 5xx, or times out,
  is a failed read; a repeated SHA pair uses the cached status; a 404
  followed by `ahead` for the same pair: the first refresh fails, nothing
  is cached, and the second refresh succeeds;
- `main` reset to an earlier commit or rewritten: every refresh that
  observes the new history fails (`behind` or `diverged`, or 404 while
  the held commit is gone), while one that observes the held abandoned
  tip is accepted before detection or recovery, whichever comes first;
  after the operator confirms the
  rewrite, fences the removed commits and increments the generation in
  one update, and redeploys, the next read is
  accepted, and a later delayed observation of a fenced commit (`A → B`
  reset to `A`, then `B` observed) is a failed read;
- a rate-limited GitHub response (429 or 403 with `Retry-After`, or
  `x-ratelimit-remaining: 0` with `x-ratelimit-reset`): no refresh starts
  before that time, and the first one after it follows the schedule;
- an instance that served a stored descendant, then loses the store:
  while its cached recovery state is under 15 s old it serves the
  descendant from memory, then factory-only, and never its older in-memory
  ancestor; an instance whose background write loses to a newer stored
  revision doesn't reuse its own older read within 15 s;
- a snapshot write still pending from an invocation that started before
  a reset: it carries the old generation, is ignored by every reader,
  and the abandoned revision isn't restored;
- the recovery state updated between the start and end of a refresh:
  the refresh reads fence and generation together from one record, so
  it never pairs the old fence with the new generation;
- a registry request that uses its full 4 s while the memory and store
  snapshots need an uncached comparison: the response still comes within
  the deadline, as a factory-only response if the comparison is
  unresolved;
- before recovery from a reset, a refresh observing the held abandoned
  tip is accepted and renews `readAt` (the disclosed limitation); one
  observing the new history fails; after a `diverged` result, every
  refresh in that generation fails, including a same-SHA observation
  and a lagging read of `C` from the abandoned `A → B → C` history, held
  snapshots are served as `fallback` with their `readAt` frozen (so
  `commit` is withheld) and age out once more than 60 s old, also when another instance
  that hasn't detected the rewrite stores a later `readAt`; that
  instance stops accepting refreshes once it reads the mark; a new
  generation clears the mark; a lagging read of a fenced SHA never sets
  it; after recovery, a fenced SHA is refused as a new read, in memory,
  in the store and on write;
- a refresh that started before recovery and finishes after it: if its
  own recovery-state read observed the new generation, it applies the
  new fence (a fenced SHA fails) and writes with the new generation; if
  that read observed the old generation before recovery, its response
  may be served once, its write carries the old generation and is
  ignored, and the instance stops serving the abandoned snapshot at
  its next recovery-state re-read, within about 19 s of recovery, also
  during a one-minute rate-limit wait; a warm instance that loses
  MongoDB just before recovery, with a lagging replica returning
  abandoned `B`: no refresh succeeds, and once its cached recovery state
  is 15 s old it serves only factory-only responses, within about 19 s;
- a cold instance after recovery, with MongoDB unreachable, observing
  fenced `B`: it returns a factory-only response, never `source: read`;
- memory holds `A`, the store returns `B` with the comparison failing,
  then the store fails too: the instance serves neither snapshot and
  returns a factory-only response with both factory lists;
- a warm instance that served a factory found only in the stored union,
  then loses both MongoDB and GitHub and falls back to an older
  in-memory snapshot: its response still includes that factory, and a
  new tab classifies the factory's tokens as launch tokens;
- a secondary rate limit during a refresh: the compare call in the same
  refresh and the fallback-selection compare aren't sent until the wait
  ends;
- the store down while a refresh's registry read succeeds: its
  recovery-state read fails, so the read is never accepted or written;
  after the store returns with a newer generation, the old memory
  snapshot is discarded; a cold instance that has never read the
  recovery state returns a factory-only response from its registry read;
- memory holds `A`, the store holds its descendant `B`, compare(`A`, `B`)
  fails, and a lagging read returns `A`: the read fails;
- a factory only in the stored factory union, with a `source: read`
  response that doesn't list it: the sale page is served without
  `commit`, and the commit flow sends nothing;
- a successful response carrying `x-ratelimit-remaining: 0`: after 15 s
  the route serves `fallback` until the reset time; a rate-limited 403
  or 429 with no `Retry-After` and with `x-ratelimit-remaining` absent or
  not 0 (including one with `x-ratelimit-reset` and quota remaining): no
  refresh for at least one minute, then two minutes after a
  second consecutive one;
- after recovery from a reset (`behind`) and from a rewrite
  (`diverged`): the first accepted read of the new generation replaces
  the old record with no compare call against the old record (only
  against the starting floor, unless it is the same SHA), and a cold
  instance in a later
  GitHub outage serves it;
- a single recovery-state re-read timeout with GitHub healthy and a
  16-second-old snapshot: the request awaits one re-read; if that
  succeeds, quotes continue; a background re-read starts once the cached
  state is 8 s old;
- a missing recovery-state record while the instance knows generation 2:
  a failed read, and the fence isn't dropped;
- an instance that reads the mark set by another: it serves the stored
  snapshot only as `fallback` with `readAt` frozen, never reuses its own
  read as `read`, and keeps the mark when a later re-read in the same
  generation shows none;
- a stale recovery-state read after recovery (a secondary, or a read
  that can't establish linearizability within `maxTimeMS`): a failed
  read that doesn't renew the cached state; a generation lower than one
  already known is never accepted;
- a cold instance's first refresh, with the registry read finishing
  before and after the recovery-state read: accepted and written in
  both orders, with the read's generation; a warm refresh whose
  recovery-state read shows a newer generation discards the old memory
  snapshot first;
- a mark published with its cutoff: another instance ignores a stored
  snapshot of that generation with `readAt` after the cutoff minus 1 s;
  with the peer's clock 1 s behind and 1 s ahead, a read it sent after
  detection is ignored in both cases; every detection delivers an alert
  to the operator alert channel in the same invocation, flagged urgent
  when the mark write fails, and the test asserts the channel received
  it even when the detecting instance serves no further request; a
  failing mark write is then retried best effort, with no later alert
  required;
- a policy response received just before MongoDB fails, then slow
  launch lookups: the ticket treats it as expired once `elapsed` passes
  `stateValidFor`, before the 60 s age limit;
- the first request after an idle period with MongoDB unreachable: it
  awaits one re-read, which fails, and gets a factory-only response;
- an unknown launch ID under a factory only in the stored union: 404;
- `commit` with a `source: read` response received just before a
  registry recovery, then slow `saleOf` and state reads: the wallet
  prompt doesn't open once `elapsed` passes `stateValidFor`;
- a recovery-state re-read frozen between send and reply, with recovery
  in between: on thaw, validity counts from the send time and expires
  15 s after it; an earlier-sent read finishing after a later one
  doesn't extend validity;
- provisioning after a reset of `main` from `C` to `A`: the
  reconciliation fences `C` and sets the floor to `A`, so a cold
  instance's first read of a lagging `C` is refused;
- restore step 3's activity re-read failing after restore step 1
  succeeded: `G` stays provisional and unpublished, every instance stays
  factory-only, and the checkpoint doesn't move;
- a missing recovery-state record, whatever the snapshot read shows: a
  failed read, never generation 0; the operator follows the restore
  procedure without its restore step, publishing the logged `G` (one
  above the highest generation logged before the procedure started) with
  its fence and starting floor after the union merge;
- a fresh tab, and a tab still on the bundle from before step 1,
  between the restore and the union merge, with a factory listed only
  in a fenced commit and the registry healthy, and with a factory
  listed at step 1's tip but missing from the backup, with the registry
  down: both stay launch tokens, because every factory-only response
  carries the route's compiled-in list;
- a reset of `main` between steps 1 and 3, and a new factory listed
  between them: step 3's re-read fences the removed commit and moves
  the floor, so a lagging replica's removed tip is refused, and the new
  factory is merged into the union before `G` is published;
- an activity record that doesn't reach back: `G` is logged with a
  provisional fence, the minimum-`G` build is deployed and the restore
  runs, but `G` isn't published until the final fence is logged, and
  every instance stays factory-only meanwhile; a factory found only in
  the stored union (learned from a removed commit nobody has
  identified) stays a launch token for a fresh tab between the restore
  and publication, through the restore build's compiled-in union copy;
- an operator interrupted right after reserving `G`, before any
  reconciliation, and one interrupted while `G` is provisional before
  restore step 2 completes (also with restore step 1 logged complete,
  and with a restore intent or job logged): the resume reserves a
  higher generation,
  gathers evidence over its lookback window, and runs the gate, the drain,
  the union copy and the restore before publishing, with every build
  using the higher generation as its minimum before step 2, and checks
  a logged intent or job before restoring, so nothing is skipped; one interrupted while `G` is provisional after restore step
  2 completed: the resume doesn't restore again, and reruns restore
  step 3 with the higher generation;
- an ordinary recovery interrupted after finalizing its entry (with an
  unseen `A → C → A` and a noticed `A → B → A`) and before the database
  update: the retry installs the whole logged cumulative fence, so `C`
  is in the database fence although `C`'s entry is in a logged
  reconciled set, so the retry's lookback read doesn't treat it as
  unreconciled;
- a fresh tab after the gate build, before evidence gathering
  completes, with the store unreadable and a recorded factory listed
  only in a removed commit: its tokens stay launch tokens through the
  gate build's compiled-in deployment record;
- a factory recorded in step 3c and not yet listed, during a restore
  and after it: it stays classified through every build's compiled-in
  deployment record (also on a cold instance with MongoDB down and the
  registry excluding it) and the stored factory union, its sale page is
  served with `commit` withheld, and `commit` stays withheld until the
  registry lists it;
- an ordinary recovery switched to the restore procedure, with restore
  step 2 logged as done (database already restored) and with it
  skipped (record only missing), each interrupted before restore step 1
  finishes: the resume reruns restore step 1, doesn't run step 2, then
  runs step 3;
- an operator interrupted between the restore build and restore step
  2: the resume restarts from restore step 1, restores, and doesn't
  publish over the unrestored database;
- `A → C → A` unseen, then `A → B → A` noticed and recovered: the
  ordinary recovery reconciles every ref change in its lookback window
  that no logged set contains, so `C` is fenced too and a lagging `C` is refused although it would
  compare `ahead` of the floor `A`;
- an ordinary recovery interrupted after its database update and
  before its redeploy: without rewriting the generation, fence or
  floor, the resume releases the hold (it clears the hold mark after
  its re-read, closes the reconciled incidents and resumes publication
  to `main`), and that procedure's step (e) runs the final redeploy
  with the build's minimum raised;
- an unreadable store (the union copy fails) with an activity record
  that doesn't reach back, a backup older than a factory, and that
  factory listed only in a removed commit the evidence can't identify
  but present in the deployment record: a fresh tab between the
  restore and publication, and after it, still classifies its tokens
  as launch tokens; a factory absent from the record gets F-LOCKS' flow
  with its import warning (the disclosed residual);
- a ref change landing after restore step 3's activity re-read and
  before the entry is finalized: the next recovery reads its lookback
  window, finds the entry in no logged reconciled set, and reconciles
  it (and one GitHub lists more than 24 hours late is the T17
  residual);
- the database restored again after the union merge, before the
  upsert: resuming finds the record older, logs `G + 1`, reruns step 3
  (re-read, merge, upsert), and publishes over a merged union;
- an operator interrupted between the union merge and the upsert: no
  reader sees `G` before the merge has succeeded, and resuming finds the
  record not at `G`, logs `G + 1` with a fence at least the logged
  one, redeploys with minimum `G + 1`, reruns step 3 and publishes
  `G + 1`, never `G`; the same
  when `G` was published and the record then lost: a stored `G`
  snapshot is never served;
- an operator interrupted after the upsert, before closing incidents,
  with the hold mark still in place: resuming verifies the record
  without rewriting it, releases the hold from step (a), closes only the
  reconciled incidents and resumes publication to `main`; with a
  detection's mark set in `G` after the hold was cleared (and in the
  same way for an ordinary recovery's no-write branch): resuming keeps
  the mark, starts another recovery with a higher generation and
  leaves publication paused, even with an activity re-read showing no
  change;
- `main` at `A` during step 1, then advanced to `C` with a new factory
  and reset to `A` without an alert before step 3: step 3's activity
  re-read fences `C` and merges its factories, so a lagging `C` is
  refused although it would compare `ahead` of the floor `A`, and the
  new factory stays a launch token with the registry down;
- a fast-forward on `main` attempted during the procedure: publication
  is paused, so the captured tip stays current; if the tip moved anyway,
  step 3's re-read moves the floor and merges its factories, so a
  blacklist entry or factory it added survives the restore;
- a healthy record with an activity record that doesn't reach back:
  once the gate build is live and earlier deployments are removed,
  every new request gets factory-only, before any evidence is
  gathered, until `G` is published, and any policy response served
  before the cutover stops being usable within the 20 s wait (its
  recovery-state validity, 15 s, plus one 4 s refresh in flight);
- a restore of a pre-recovery backup that includes its record (older
  generation, shorter fence) and the abandoned snapshot: warm and cold
  instances of the build with minimum `G` both treat it as a failed read
  and answer factory-only; after the operator's upsert, the abandoned
  snapshot is never served;
- a restore of a same-generation backup taken before a blacklist
  addition, with a replica still returning the older revision: no
  instance serves it as `read`, before the upsert (below the minimum)
  or after it (behind the starting floor), and the blacklist addition
  holds;
- a restore that rolls back the factory union, with a factory learned
  after the backup, the registry then unavailable and a fresh tab: the
  operator's merge keeps that factory, so its tokens stay launch
  tokens; the same for a factory listed only in a fenced commit,
  absent from the current registry and the pre-recovery build: after
  publication the test reads the persisted union directly and finds it;
  for a factory a registry entry listed in breach of the
  recorded-factories rule (absent from the deployment record), a later
  build without it compiled in still classifies it through the stored
  union;
- a restore while a detected rewrite is still an open incident, from a
  backup taken before its mark: after the upsert, a lagging replica's
  abandoned tip is refused (fenced), in the new generation too;
- a warm instance with 10 s of recovery-state validity left when it
  reads a record below the build's minimum, and when it finds the record
  missing: it discards the cached state at once and answers
  factory-only; one whose read times out keeps the cached state until
  it expires; a read sent before a recovery and answered after a later
  read showed the new generation is ignored, not a discard; after a
  discard, a valid reply sent before the discarding read and answered
  after it is ignored and doesn't reinstate the discarded state;
- a recovery after a reset, with a lagging replica returning a commit
  older than the new history's tip: behind the starting floor, a failed
  read;
- a restore after a reset from `C` to `A` that the route only ever saw
  as `behind` (no incident), with a lagging replica returning `C`: the
  activity API's ref changes put `C` in the fence, so it is refused
  though it would compare `ahead` of the floor `A`;
- the alert channel and the mark write both failing, with no later
  invocation: the function-log alert reaches the independent monitored
  destination; the same with the alert channel's destination down;
- a rewrite marked but not recovered, then a restore of a backup taken
  before the mark: after the operator's upsert (fence including the
  unrecovered rewrite's commits), a lagging replica's abandoned tip is
  refused; a restored backup that contains a mark: the upsert replaces
  it with the hold mark, refreshes keep failing until the operator's
  clean re-read and confirmed conditional clear, and succeed after it;
- a restore interrupted between logging a new generation and the
  database update, and one followed by another database restore after
  the update succeeded: the resume publishes a strictly higher
  generation, never the logged one, after rerunning restore step 3, and
  keeps every fenced commit;
- an ordinary recovery interrupted before its database update with the
  record present and not restored: the resume logs a higher generation
  and reruns from its step 1; with the record missing, or the database
  restored after the update: the resume switches to the restore
  procedure, so the union is merged before any generation is
  published;
- an ordinary recovery whose activity record doesn't reach back to the
  start of the lookback window (it reaches the checkpoint but not 24
  hours before it): the entry stays provisional, the record isn't updated,
  the mark stays in force, and the checkpoint doesn't move; after a
  plain `C → A` reset with no mark: the operator publishes one at the
  start, so a lagging `C` is no longer accepted, `commit` is withheld
  and refreshes fail until the entry is finalized, published with the
  hold mark and the hold released;
- an empty registry with a recorded, unlisted factory compiled into
  the gate build: its tokens stay launch tokens and its sale page is
  served with `commit` withheld;
- a second rewrite between an ordinary recovery's finalization and its
  update, in three cases: a mark in force, the operator's own from the
  start or a detection's (a second detection can't change it, and the
  activity re-read before the update starts another recovery); a plain
  second reset (the re-read catches it); after the gate fallback, with
  no mark in the record, a second detection that publishes one (the
  conditional update matches nothing and the operator reconciles
  again). In each, the second rewrite's removed commits are fenced
  before publication resumes;
- a plain reset with complete evidence and no mark in the record: the
  operator publishes a mark before reconciling, so `commit` is withheld
  and refreshes fail for the whole recovery, also while a failed
  pre-update re-read is retried; with that mark write rejected, the
  gate fallback runs before reconciling;
- a plain `C → A` reset between restore step 3's re-read and its
  upsert, between an ordinary recovery's last re-read and its update,
  and before a restore resume's no-write branch: the new generation
  carries the hold mark, so no instance in it accepts a refresh and a
  lagging `C` is never served as `read` in the new generation; in the
  ordinary case the old generation carries the operator's mark from the
  start, so an old-generation instance serves nothing as `read` once
  it has read that mark (within about 19 s of its publication, tested
  separately with an instance whose recovery-state read predates the
  mark), and the restore's gate build answers factory-only; step (a) of releasing the hold sees
  the reset, starts another recovery with a higher generation, and the
  hold mark and the publication pause stay until it completes; with
  the re-read failing, both stay;
- releasing the hold after a clean re-read: the conditional clear is
  confirmed by a linearizable read, refreshes are accepted again at
  each instance's next recovery-state re-read (an instance that read
  the hold doesn't keep it latched), the final re-read is clean, and
  publication resumes; the clear matching nothing because the record
  was lost or restored (the resume rules run, publication paused);
  the clear's acknowledgement lost after it succeeded (the read finds
  no mark and the release continues); a crash before the clear (the
  resume starts at step a) and after it, before the release is logged
  confirmed (the resume starts at step c); a crash after the
  confirmation and the disable but before step (e)'s checks: the resume
  finds the logged actor's disable as the first later version, doesn't
  disable again, reruns the history check from the logged version and
  the activity check over the lookback window against the logged
  cursor's entry set, and starts no
  recovery; a crash between the intent and the disable, resumed by a
  different operator: no later version exists, so it logs a fresh
  intent with its own epoch and the App as the expected actor, and
  disables; a resume that finds a version by another actor (a human's
  disable) first starts another recovery; a normal release: the App's
  disable passes the history check; a second session resuming after
  the first's disable: the App's version, after the logged intent,
  passes; a resume after a restore with a
  restore job pending and the hold already cleared: the provider check
  comes first and re-establishes the gate;
- the ref freeze: the ruleset exists, disabled, before policy reads
  are enabled; a ruleset with `target` other than `branch`, or with an
  `exclude` pattern matching `refs/heads/main`, fails verification; a
  second, active ruleset on `main` with its own bypass actor fails
  verification; one without bypass actors leaves the freeze verified;
  an inherited ruleset whose response omits `bypass_actors` fails
  verification; a ruleset on the second page of the list is read; a
  branch-rules response attributing a required rule only to another
  `ruleset_id`, or returning it without a `ruleset_id`, fails
  verification; a recovery enables it and confirms it through the
  branch-rules API and the exact ruleset read with write access; a
  pre-existing bypass actor (in the current ruleset or in the logged
  version's state), a missing `bypass_actors` field (read without write
  access), a missing rule type and a version change during
  verification each fail verification; another ruleset supplying the
  three rules visible through the branch-rules API while the logged
  ruleset lacks one fails verification (the logged ruleset is read by
  ID); a push in flight when the freeze is enabled either is rejected or
  lands at any point after activation, and the reconciliation or a
  later activity and tip re-read catches and reconciles it once GitHub
  lists it (one listed after the release audit's second read is served
  until the next recovery and reconciled only within that recovery's
  lookback window, the T17 residual); a freeze edited after step (d) and before
  the operator's disable at step (e): the history check after the
  disable finds the extra version and starts another recovery; another
  actor disables the freeze and resets `main` before the operator's
  disable, with and without re-enabling it: the first version after the
  logged one isn't the operator's (or the ruleset is already disabled),
  so another recovery starts; a failed history read at step (e) is
  retried and starts nothing; a push or reset of `main` attempted during the
  procedure, including after the final re-read, is rejected; the
  ruleset disabled or edited during the procedure: at ordinary
  recovery's pre-update re-read and at steps (a) and (d) of releasing
  the hold, the re-read sees it inactive or a newer history version
  and starts another recovery, as for a ref change; at restore step
  3's re-read before the upsert, the operator re-enables and
  re-confirms the freeze, logs the new version and repeats the re-read
  and reconciliation within step 3, keeping `G` and merging the union
  before the upsert; a resume after a crash compares against the
  ruleset version logged in the entry;
- a freeze that can't be verified after the hold was cleared (step (d)
  found a change; the ruleset has a bypass actor nobody can remove at
  once): the new recovery's step 1 publishes its mark (or runs the gate
  fallback) before attempting the freeze, so `commit` is withheld and
  refreshes fail while the ruleset is repaired;
- writer quiescence at the end of step (a): a run of a workflow that
  pushes to `main` in any status other than `completed` (including one
  of a workflow disabled before the freeze), a pull request in a merge
  queue, or less than
  10 minutes since the later of the freeze's activation and the last
  activity entry keeps the hold; the disabled workflows are logged
  (not ones already disabled) and re-enabled at step (e), also on a
  resume, and a workflow disabled before the freeze stays disabled; a
  recovery superseded at step (a) or (d), or rerun from step 1 after a
  crash, passes its disabled workflows to the next entry, whose step (e)
  re-enables them and logs the re-enable complete for both entries; a
  third recovery after an operator deliberately disabled the workflow
  again inherits nothing and leaves it disabled; the same three-recovery
  case where the first recovery disabled the workflow and was
  superseded before it had a generation entry: the second's step (e)
  logs the re-enable complete under the first recovery's own ID too, so
  the third inherits nothing; a first disable that times out, a retry
  that succeeds, and the delayed first request landing after step (e)
  re-enabled the workflow: the audit's re-read finds it disabled and
  lists it for the operator instead of logging it re-enabled; a
  recovery whose complete read finds only a late entry older than the
  checkpoint, or no new entry: it reconciles the late entry, adds it
  to its reconciled IDs and keeps the previous checkpoint; a resume
  while the carried-over restore deployment is current: the gate
  counts (its own ID and minimum logged, removal and drain verified);
  a crash after the carry-over's promotion but before its removal and
  drain are logged: the gate doesn't count until they are finished; a crash after a
  workflow's disable succeeded but before its ID was logged: the resume
  finds the logged intent and the workflow disabled, logs it as
  ambiguous, and step (e) doesn't re-enable it automatically but lists
  it for the operator, who re-enables it once the Lists maintainers
  confirm; the same when another person disabled the workflow between
  the logged intent and a submission that never landed: it isn't
  re-enabled automatically; a crash while the ruleset is still
  being repaired, before any generation entry exists: the intents and
  disabled IDs logged under the recovery's own ID are inherited by the
  next entry; those with a logged disable result are re-enabled at its
  step (e), and one with an intent but no result, found disabled, is
  ambiguous and is listed for the operator instead; a recovery that
  supersedes one holding an ambiguous workflow carries it (with its
  original prior state), its step (e) doesn't log it re-enabled, and
  it stays listed until the maintainers' answer is logged;
- a crash during restore step 2 with the restore build live (the gate
  record carried over to it, every earlier deployment gone, `G`
  unpublished) and a restore job running: the resume finds the gate in
  force and waits on the job without re-gating; the same with another
  deployment promoted meanwhile: the gate isn't in force and the resume
  re-gates at a higher generation first;
- `G` published and the record then lost, with a restore job pending:
  `G`'s publication intent is logged outside the database, so the
  resume doesn't count `G`'s gate record and re-gates at a higher
  generation before waiting; a promotion of another deployment between
  the carry-over log and the provider call: the pre-submission check
  fails, the gate is re-established, and only then is the job
  submitted; the hold already present when a pending job is found
  with the gate not in force: the resume re-gates without rewriting
  the hold;
- a recovery superseded at step (d), its successor's release audit
  completing (logged complete under both IDs), then a third recovery:
  it pins 24 hours before its own checkpoint, and a trigger the
  successor already reconciled isn't required again; a workflow
  marked "earlier attempt unresolved" whose recovery is superseded
  after step (e)'s re-enable but before the audit's re-read: the
  successor carries the mark and re-reads it, and a delayed disable
  landing then is logged ambiguous and listed for the operator; the
  same superseded between the successful retry and step (e); a delayed
  disable landing after the audit's last re-read: the 24-hour
  follow-up check finds it disabled, tells the maintainers and logs it
  ambiguous; the 24-hour check falling while another recovery has its
  own logged disable for that workflow: the check waits for that
  recovery's step (e) and then runs; a newer recovery logging and
  completing its disable between the 24-hour check's log read and its
  GitHub read: the second log read finds the newer intent and the check
  defers instead of recording ambiguity; a deliberate leave-off logged
  between the two log reads: the check ends without recording
  ambiguity; a direct POST to the deploy hook during a restore, a
  `workflow_dispatch` of the deploy workflow, and a run already in
  `quality` when the interlock is taken: the hook is revoked and the
  workflow disabled first, so none creates a deployment, and the run is
  canceled; at step (e) a new hook is created, the secret updated and
  the workflow restored to its prior state; a staged deployment created
  after a successful restore while step 3 waits provisionally for
  evidence, and one created while an ordinary recovery's gate fallback
  is in force: the monitor removes it and alerts; an operator crash
  while a restore job runs: the monitor keeps checking; a Vercel
  listing outage or a stopped monitor: the alert fires, and nothing
  proceeds until a complete listing; a deliberate leave-off logged
  during the 24-hour check's GitHub read: the second log read finds it
  and the check ends; one logged after the second log read and before
  the conditional ambiguity write: the conditional write fails and no
  ambiguity is recorded; a maintainer-confirmed deliberate
  leave-off for a workflow whose disable was confirmed: it is logged
  under every originating recovery ID, a later recovery doesn't
  re-enable it, and the 24-hour check doesn't reopen it; a production promotion attempted
  after the pre-submission check and another while a restore job is
  running: with the interlock a production-branch push creates no
  build (Git deployments are off, the deploy workflow is disabled and
  every hook revoked), and separately, in a rehearsal project with Git
  deployments enabled, the Ignored Build Step cancels a push's build; a frontend merge during a running job whose
  build somehow exists (a CLI staged build) is listed by the check,
  removed, the drain waited and the gate record logged again, and a
  request to its generated production URL afterwards is not served by
  it; a manual promotion is found by the once-a-minute check, the
  hold is published if absent and the gate re-established; a restore
  superseded at step (d) by an ordinary recovery: the ordinary entry
  inherits the interlock, its step (e) stops the monitor and restores
  both settings, the hooks, the secret and the workflow's state and logs
  it released, and a resume after a crash in step (e) does too; a crash
  after stopping the monitor and before restoring the deploy path: the
  resume restores it and the next legitimate deployment isn't removed;
  the monitor checking between the restore build's CLI deploy and its
  promotion, during the carry-over, and during a re-gate: each is spared
  under its open intent; an unexpected current deployment: alerted,
  not removed, the gate voided and re-established, then removed; a
  merge during an ordinary recovery's gate fallback: no deployment (the
  interlock is held), and any extra one is removed by the monitor;
  a hook accepted just before revocation whose deployment appears after
  the gate's listing: a later monitor check removes it; a successful
  listing with a failed removal: the finding stays outstanding, the
  removal is retried and alerted on, and nothing proceeds until it is
  verified; an operator crash during a gate handoff, with the
  replacement's ID logged and without it: for the first the resume
  first makes its generation decision, and continues from the logged
  phase only if that keeps the intent's generation (if a higher
  generation wins, the intent is retired and its bound deployment
  removed); for the second the resume first makes its generation
  decision, and only if that keeps the intent's generation does it
  bind exactly one deployment naming the unexpired intent (with no
  match, several, or an expired intent it removes them and deploys
  again); a crash in a restore's first gate build before its ID is
  logged: the live site's deployment isn't removed and the site stays
  up; the reserved generation was never published, so the resume
  rules reserve a strictly higher one, and the old intent is retired
  even if exactly one unexpired deployment matches it (removed once it
  isn't current) and a new gate deployed; a crash in step (e)'s final
  redeploy between its CLI deploy and the ID's log write, with the
  record already showing the generation: the resume keeps the
  generation, binds the one deployment naming the unexpired intent
  and continues to its wait and promotion; one
  whose resume rules require a strictly higher generation: the old
  intent is retired, its deployment removed once it isn't current, and
  a new gate for the higher generation deployed and verified; a monitor tick that read the log before an intent
  was opened and lists the new deployment afterwards: its re-read
  before removal finds the intent named in the deployment's metadata
  and spares it; a deployment with metadata naming no open intent: it
  is removed; a second hook with a CMS consumer: its replacement URL is
  installed there and confirmed before the release completes; a push
  immediately after the interlock is released: the final redeploy is
  already current and the push's build carries the persisted minimum;
  a hook job first appearing after the monitor stops: it reads the
  published record, and if it carries the older minimum and became
  current, the minimum-verification obligation's 24-hour check alerts
  and the operator redeploys; a restore that
  crashes in step (e) before the audit completes: the resume persists
  the minimum (the final redeploy) before releasing the interlock; a
  build longer than 5 minutes: deployed with `--no-wait`, its ID is
  logged at once and it is never removed; the final redeploy's intent
  open until the monitor is confirmed stopped: no monitor check treats
  it as unexpected; a pull request whose author is inactive: a logged
  handoff to the maintainers ends it; a later recovery superseding
  before the catch-up is fulfilled: it inherits the obligation; a
  crash after "interlock release started" and before release is logged:
  the obligation is already on record and the resume fulfils it; a
  dispatched `main` run canceled or failed before its deploy step
  started (confirmed from its jobs and steps): logged, retried, and not
  counted until a ready build of that tip or a later one is current
  with the recovered minimum; a run canceled or failed after its
  deploy step started, or whose listed hook deployment reaches
  `ERROR`, `CANCELED` or `BLOCKED`: logged, not counted and not
  retried, but handed off; two concurrent same-tip submissions with
  only one terminal deployment visible: no retry, a logged handoff; a
  dispatch whose answer is lost, or whose run isn't listed by the
  visibility deadline: the resume waits the workflow's bound for a
  ready deployment of the tip or later, and hands off if there is
  none, never dispatching again; a re-dispatch: the handoff deadline
  stays the one logged with the first dispatch intent; a crash past
  any limit: the resume hands off at once; a pull request asked for a
  fresh run: not an end state until the check completes on its current
  head, the pull request closes, or a named maintainer accepts the
  handoff; a release whose deploy workflow stays disabled: each pull
  request lacking a check and `main`'s tip get maintainer-owned
  exceptions; a hook accepted before the minimum was persisted and
  first visible after the release: if it becomes current with the
  older minimum, the 24-hour post-release check alerts and the
  operator redeploys; an ordinary recovery with no interlock and a
  push build in flight when the setting is raised: the build becomes
  current with the older minimum and the minimum-verification
  obligation's 24-hour check alerts and the operator redeploys; a protected Staged build read with the bypass
  secret: its minimum is read and judged; a missing or revoked secret,
  or a read answered with a redirect or sign-in page: a failed read,
  alerted on; a deployment in `ERROR`, `CANCELED` or `BLOCKED`: logged
  terminal and removed; one in `QUEUED`, `INITIALIZING` or `BUILDING`:
  pending until it settles, and the obligation doesn't close before;
  a non-current `READY` build from before the status route existed:
  removed; a current `READY` build with no minimum: alerted on and
  replaced; a deployment gone from a complete listing: resolved; a
  fresh replacement deployed after publication: its intent is closed
  at release, and a replaced deployment's intent once its removal is
  verified; a failed or missed read by the 24-hour check: it alerts,
  and the obligation stays open; a reachable Staged build with the
  older minimum during the 24 hours: removed; a lower-minimum build
  first seen after the 24 hours: it reads the runtime minimum and
  refuses a record below the recovered generation, so stale policy
  can't be served; a runtime minimum lowered by a Global Config backup
  restore during the 24 hours: alerted on; a failed read of it or a
  missing item: a failed recovery-state read, factory-only once the
  cached state expires; a database restored to a record below the
  runtime minimum, once the operator's 970 s wait (the freshness bound
  plus the skew allowance plus 10 s) has passed since the raise:
  refused by every instance at its next read; the runtime
  minimum raised only after a linearizable read confirms the record,
  and step (b) only after the freshness bound plus the skew allowance
  plus 10 s; a warm Staged
  deployment holding an older local value while refreshes fail: its
  value's refresh time falls outside the bound, so the read fails and
  it answers factory-only; a stalled refresher: its heartbeat alerts,
  and instances fail closed once the last refresh time is more than
  the freshness bound behind their clocks (an instance 60 s behind
  accepts it up to 16 minutes after the refresh, still inside the
  operator's wait); an instance 60 s behind at 910 s after a raise:
  still accepts the old item, and rejects it before the 970 s release
  eligibility; a Global Config 5xx or
  timeout: a failed read, never a stale cached value; an instance that read a higher
  runtime minimum earlier: it never accepts a lower one; a crash after
  the publication is confirmed and before the raise: the resume finds
  the raise intent missing or unfinished and raises before step (b);
  a delayed write for `G` sent after a successor's `G + 1`: its
  `If-Match` digest is stale and Vercel refuses it with 412, and the
  retry writes the higher value `G + 1`; a lost acknowledgement for
  a raise: the operator re-reads the digest and item and retries
  without lowering; a lowered value found by the
  24-hour check: the operator re-raises it; Global Config read quota
  exhausted: reads fail and instances go factory-only, and the usage
  alert fires first; an ordinary recovery with no interlock: the final
  redeploy's intent is closed once it is logged as expected, and a
  repair after the release closes its own; a new recovery: inherited
  intents of other generations are retired before its monitor starts;
  a crash with a restore job pending during the
  publication-pending phase: the job is resolved first, then the
  record is read linearizably; a publication that landed and was then
  lost: the generation, fence or floor mismatch re-gates at a higher
  generation; a failed or indeterminate reconciliation read: the
  finding stays open; a crash before the check-start intent, and one
  after it before "started", with and without an interlock: the
  resume starts or repairs the check, and its deadline is logged in
  the release entry or the final-redeploy-done entry; a `vercel deploy
  wait` timeout while the build is still running: the intent stays
  open and the operator waits again; a crash before the dispatch's
  answer: the resume reconciles by the target commit and the logged
  visibility and handoff deadlines; a run queued past 30 minutes: no re-dispatch while it is
  queued; a push between the `quality` check and the hook's
  processing: the deployed later commit counts only with its own
  successful `quality` check; an inherited minimum repair for `G`
  interrupted by a successor taking the gate for `G + 1`: the repair
  waits, its promotion is abandoned on the ownership re-check, and the
  successor's builds satisfy it; a raise landing between a writer's
  digest read and its item read, in both orders: the digest is read
  first, so a stale pairing is refused with 412 and never lowers the
  value; a refresh time in the future beyond the 60 s allowance: a
  failed read; a refresher clock 5 minutes fast: its refresh times are
  refused, and the operator's wait includes the allowance; a single
  missed refresher run with no outage: instances keep reading the
  value, and a run whose retries all fail alerts at 7 minutes, before
  the bound ends; two missed runs in a row: not relied on, the alert
  has already fired;
  a Global Config backup restored to a lower value after the 24
  hours: the refresher refuses to refresh it and alerts, and instances
  fail closed once its refresh time passes the bound, until the
  operator's minimum repair (hold already clear, no step (a)) restores
  it and instances resume; the item lowered or deleted just after
  step (b): the same repair, with the hold cleared; `G + 1` reserved,
  or its raise intent logged, while the item holds `G`: the refresher
  keeps refreshing `G`; several pre-route builds answering 404 in one
  check: each is removed; the broker crashing between a send and its
  answer, then restarting before a takeover: the call is journaled
  uncertain and the successor settles it; two broker instances: the
  older one can't send; a partitioned broker returning during
  break-glass: its credentials are deleted, so its Vercel and GitHub
  calls are refused, and a record write it sends lands only before the
  live epoch's next record write (which then fails and re-reads) or
  never;
  the broker down for 20 minutes with everything else healthy: its
  health alert fires within 2 minutes, instances go factory-only by
  the bound, and one break-glass refresh restores them; the role
  matrix: the monitor and the check may read a deployment's metadata,
  and each completes a removal of an unexpected deployment and keeps
  an expected one after a fresh metadata read, and the executor may
  list, remove, read status routes and raise; a
  monitor run paused after its metadata re-read, waking after its lock
  expired and again after the monitor was stopped: both removals are
  refused; a job run whose lock expired at 50 s, waking at 55 s with no
  replacement yet: its request and its log append are refused, and the
  replacement at 60 s runs normally; a monitor removal timing out
  during the release's stop: it stays outstanding and is settled from
  a complete listing before the release goes on; a secret write whose
  answer is lost, with the secret's metadata unchanged, followed by a
  successor's rotation: the successor re-installs the intended URL
  after the timeout, the catch-up's hook POST succeeds, and a delayed
  earlier write landing after the replacement is caught by the next
  failing hook POST and repaired; handback with a live break-glass
  installation token: the token is revoked (`204`), the break-glass key
  is gone from the key list, both journals' uncertain calls (one in
  each) are settled by the returning broker's reads, its jobs' calls
  proceed from job authority's transfer, and it accepts each
  provider's executor writes only once that provider's entries are
  settled; a crash during break-glass closing after the Vercel
  token is deleted and before the installation tokens are revoked: the
  resume finds exactly what is left to retire; a handback with one
  installation token whose value was lost, or whose issuance answer
  was lost before it was recorded: settled once the requesting
  maintainer session is logged ended, with no wait, and refreshes never lapse beyond the freshness bound; an
  uncertain secret write in each journal during handback, with the
  deploy workflow disabled and the secret's metadata unchanged: the
  corrective re-install is acknowledged under the broker's new epoch,
  the secret is logged installed but unverified, and the catch-up's run
  verifies it after the workflow is re-enabled; a workflow disabled
  before the recovery: it stays disabled, the secret is logged
  installed but unverified under the maintainer's exception, and the
  first run after it is enabled verifies it; a crash between the
  installation and the workflow's enablement: the resume enables and
  verifies; a broker paused after receiving an installation token and
  before journaling the outcome, and a token request delayed past its
  send and issued with its response lost: break-glass's and a
  replacement instance's GitHub writes wait until the old host is
  confirmed terminated (deleted at its hosting provider when
  unreachable); a request authenticated before its JWT expired and
  still unresolved 70 minutes later: GitHub writes still wait for the
  termination; a crash
  after a revocation and before its log entry: a `401` probe settles
  it; a crash immediately after the break-glass Vercel token's
  retirement, with a minimum-verification obligation open and an
  old host's termination still pending: the broker's jobs,
  transferred before any retirement, keep refreshing, checking and
  removing; a takeover while MongoDB rejects writes: the successor
  reserves, gates and drains, and its record writes proceed once
  MongoDB recovers, a crash between the epoch append and the first
  record write included; a predecessor record write
  admitted by MongoDB and held past its `maxTimeMS`, and one delivered
  after the successor's read: the successor's conditional write fails,
  it re-reads and treats the landed write like any other, and one
  landing after the successor's write matches nothing; a predecessor
  write delivered after a restore of a backup holding its own epoch and
  the `lastWrite` it read: it lands before the operator's first
  post-restore write, which fails its condition and re-reads, with
  policy reads off throughout; an uncertain record write settled by the
  `lastWrite` read in both outcomes; a takeover with MongoDB
  unreachable and an uncertain record write journaled, by both the
  ordinary and the break-glass path: the successor gates and drains,
  and settles the record write once MongoDB answers; with the broker
  down, an instance and the operator each publish a mark through the
  mark writer, which changes only the mark and `lastWrite`; a write to
  the recovery-state collection with the frontend's `MONGODB_URI`
  user: refused; the mark writer down: the mark write fails and the
  gate fallback runs; a fencing write on an existing hold refused, a
  delayed clearance from an earlier attempt then landing, and the retry
  succeeding: the gate fallback started at the refusal, and the retry,
  finding the hold gone, publishes a replacement mark through the mark
  writer, also with the broker down; the pre-reservation fencing write
  with the broker down and a hold present: the gate fallback is
  started and logged but no deploy is sent, the record is re-read every
  10 s, a delayed clearance landing meanwhile is followed by a
  replacement mark within the next re-read, and the gate deploys and
  the fencing write is retried once the broker or break-glass is
  available; a delayed clearance with the gate promoted and an earlier
  deployment still reachable, then a delayed removal: `commit` stops
  once the replacement mark propagates or the drain is certified, not
  when the gate deployed, while a snapshot read 2 s before the
  replacement mark still serves a quote 25 s after it (its age at most
  60 s, its recovery state renewed), at an age of exactly 60,000 ms
  still one and at 60,001 ms none, and none once the drain is
  certified; the same during
  break-glass closing, record writes still held; the role matrix:
  before reservation the executor's only allowed record write is this
  conditional fencing write; a
  recovery starting during an active rolling release: the gate isn't
  certified until a maintainer's logged abort and a project read
  showing the gate as `targets.production` with nothing `ROLLING`;
  a v2-owned rollout `ACTIVE`, and one `PROMOTING`: known in progress,
  nothing certified, the monitor alerting, and the gate promoted only
  after the maintainer's logged abort or the rollout's end; a
  `rollingRelease` null while the listing shows a deployment
  `ROLLING`: known in progress, nothing certified, the monitor
  alerting; a null with an incomplete listing: unknown, the gate
  promoted but not certified, the monitor alerting; a null with a
  complete listing whose `READY` production deployments omit
  `readySubstate` in the listing and the single read: unknown, nothing
  certified or removed, the monitor alerting; a null with a `ROLLING`
  deployment on the first page and a failed later page: known in
  progress; a v1 answer naming a `queuedDeploymentId`: known in
  progress while the configuration shows; v1 `COMPLETE` and `ABORTED`
  answers with a queue and the configuration on, no abort available:
  the maintainer turns the configuration off, the reads are repeated,
  and the gate is promoted although the queue persists; v1 `ABORTED` and `COMPLETE`
  answers whose `queuedDeploymentId` never empties, with Rolling
  Releases turned off: the gate promoted, the queued deployment
  removed and the drain certified; a null whose listing omits the
  current gate's substate: the single read supplies `PROMOTED` and the
  drain is certified, with the retrieval budget exhausted the outcome
  stays unknown until the read succeeds, and a single read returning
  `ROLLING` makes it known in progress; a rollout read answering
  `COMPLETE` while a promotion completes in between, the project read
  then naming the newly promoted deployment: no removal of it is sent;
  a dashboard rollback to a removal candidate pending at the final
  project read: no removal sent; a maintainer's dashboard rollback
  behind the promotion fence, with a removal of X logged just before
  it: the maintainer doesn't target X, and no removal is sent after the
  fence until it is released; a rollback made without
  the fence after that read and targeting the removed deployment,
  still `pending` at the first read after the removal and `succeeded`
  later, with that first read failing once, and with a newer job
  replacing it: each case alerts; a `failed` and a `skipped` promote or
  rollback to a non-current X with the gate current and no later job:
  X removed and the drain certified; a `succeeded` promote of R later
  replaced: R pruned; a `succeeded` promote of the current deployment:
  refused as current; `lastAliasRequest` `null` on a never-promoted
  project: the prune proceeds; `null` after a logged promotion, the key
  absent, a missing `jobStatus` or an unknown one: nothing removed; a
  job stuck `in-progress` past 3 minutes, in a recovery (the gate's
  promotion supersedes it) and outside one (alerted until a maintainer
  resolves it); a gate promote answered `409` during a dashboard
  rollback, then accepted; a gate promotion seen `in-progress`
  mid-sweep with no configuration: removals pause and the sweep
  resumes from its journaled results; a sweep that read a deployment
  `ROLLING` with the configuration off, the rollout then `ABORTED` and
  the listing still omitting the substate: the entry is read again,
  `STAGED`, and the drain is certified; exactly 400 missing substates
  with a monitor removal queued in the same check, and a sweep running
  when the gate is ready: the removal's metadata read and the
  pre-promotion read are sent from the kept share without waiting; a
  predecessor's timed-out removal of X during a listing outage, then a
  takeover: the successor promotes its gate Y at once, certification
  waits for X's settlement; a queued v1 deployment targeted by a promotion made outside
  the broker while the previous deployment is still current: the
  outcome unknown and nothing removed until the job ends; a monitor
  removal of X timed out while listings fail, and a removal answered
  `429`: the gate is promoted at once and only its certification
  waits, while a promotion of X itself waits until X's removal
  settles; a rolling-release configuration showing with a `COMPLETE`
  answer and an unexpected deployment: no removal, the monitor
  alerting, and the removal sent once the configuration is off; a null
  answer with 501 `READY` deployments whose listing omits the
  substate, each single read succeeding: the sweep completes across
  runs within the retrieval budget, the monitor's removal follows, and
  a configuration appearing mid-sweep discards it; 100 removals beside
  one gate after one sweep: one retrieval each, within the deletion
  window; a v1 and a v2 rollout active
  with `readySubstate` omitted, and a v2 rollout `PROMOTING`: no
  removal sent by the pruner, the monitor, the post-release check or
  the executor; for v1 and v2, a rollout `ABORTED` and one `COMPLETE`
  still naming earlier deployments after a gate is promoted: those
  deployments removed, the listing showing only the gate, the drain
  certified, and the current deployment never removed; a lease-free
  prune completing, and a recovery opening just before a prune's
  removal send: that removal refused at send; the feature off: the rolling-release read's answer
  recorded and only a conclusive one accepted; a `5xx` from the
  rolling-release read during a gate fallback: the gate is still
  promoted, and only its certification waits;
  Rolling Releases turned off in the configuration while a rollout is
  still `ACTIVE`: the gate isn't promoted or certified until the
  rolling-release read shows it `ABORTED` or `COMPLETE`; the
  rolling-release read failing or timing out: nothing is certified,
  and the monitor alerts; broker and break-glass tokens created and rotated
  through the creation call: the logged ID is the answer's `token.id`,
  never a hand-typed one; a creation that succeeds with its answer
  lost: the attempt closed as possibly issued, the next attempt under a
  new name, and the orphan found by its logged name and deleted, its
  expiry set; a creation answer without `expiresAt`, with a later one,
  already expired, or less than 24 hours ahead: refused and retired; a
  lost answer with no effective expiry and a first name lookup finding
  nothing: the tracking stays open and alerted; a first broker token
  with valid metadata refused on its first in-scope read: never
  accepted, and retired; a broker token returned with 24 hours, 13
  days or 15 days left: refused; one with 31 days: accepted, its alert
  due 14 days before that expiry; a two-hour break-glass estimate: a
  25-hour expiry requested, the provider returning exactly it:
  accepted, and retired at handback; a replacement passing
  every metadata check but refused on its first in-scope read: the
  working token kept and the replacement retired; a creation answer whose scope isn't exactly
  the team, with its baseline probe denied: the token deletes itself
  through `current`, the metadata read of its ID shows it retired, and
  the working token stays valid; the self-deletion answered `403`: the
  temporary token deletes it by the answer's ID, and only it is
  retired; a read answering `429` and then `200`: the token kept; a temporary token created under the wrong user: refused by
  `GET /v2/user`; both journals checked
  against representative credential-bearing requests and responses
  (hook creation and listing, token issuance, bypass-header reads): none
  holds a token, key, bypass secret, hook URL or credential header;
  host and disk loss during an open minimum-verification obligation:
  the maintainer runs the post-release check (or logs it interrupted
  and the obligation is extended), creates a new bypass secret, and
  after handback the broker's status-route reads succeed with its own
  fresh bypass secret and fail with the maintainer's, which is revoked; a
  break-glass lasting past its Vercel token's expiration: a new token
  is created and the old one deleted and refused before it expires; a
  maintainer attempting to log closing with a recovery step part-way:
  refused until the step is carried to a resting point; an App with a single key: break-glass
  generates the second key before deleting the first; a predecessor's
  disable marker that becomes visible after the successor's first
  step (e) audit read: it never satisfies the successor's own disable
  intent; a restore from a backup with an older executor epoch while a
  predecessor's publication is pending: the pending publication matches
  nothing; a backup at exactly the predecessor's epoch, with both a
  paused publication and a paused hold clear resumed after the restore:
  both are refused at the broker (an earlier epoch), and the operator's
  first record write after the restore raises the epoch again; the
  write-ID fence and the user re-creation rehearsed on the production
  MongoDB provider and tier, not only on a local `mongod`, with an
  authenticated pooled connection opened before the re-creation, idle
  through it, then used, through a node (a `mongos` router, or a
  `mongod` on a replica-set tier) whose user cache has refreshed and
  through a second one whose cache hasn't, and with a
  transient refresh failure injected: the rehearsal records whether and
  when each is refused, and a record write through any of them matches
  nothing once the live epoch has written; an old broker instance
  suspended before a record write, replaced, then resumed: whether or
  not its connection kept its authority, its write lands only if it
  arrives before the live epoch's first record write (which then fails
  its condition and re-reads), and otherwise fails its `lastWrite`
  condition, and the live epoch still writes;
  the same suspended instance attempting a status-route read and
  holding an admitted record write: the read is refused (its bypass
  secret revoked), and the write, if it lands, lands before the live
  epoch's next record write, which fails its condition and re-reads;
  replacement with the old host unconfirmed: a refresh lands within the
  freshness bound once the Vercel token is rotated, and a GitHub write
  is refused until the old host is confirmed terminated; during break-glass closing, job calls
  are accepted, executor Vercel calls once the break-glass token is
  retired and the Vercel entries settled, and GitHub writes are refused
  until break-glass ends; a rewrite detected 5 minutes into
  closing with the mark write refused: the gate is still deployed; a
  crash during closing that loses the break-glass Vercel token's value:
  its retirement is shown by a metadata read of its logged ID (`404`,
  or `revokedAt` set), and a `200` without `revokedAt` leaves it
  outstanding; the session lost right after the temporary Full Account
  token's deletion: its logged expiry, or a metadata read with a
  further temporary token, settles it; the maintainer session lost
  right after break-glass's database user was deleted, and again right
  after it was re-created for the broker: the Activity Feed entries
  and Atlas's applied status settle each, and closing completes; an
  installation token whose `expires_at` passed before its revocation:
  settled by that expiry; a first release in its documented order (the
  runtime-minimum item and the variable created at 0 before the first
  production build): passes; gate, restore and re-gate builds with the
  item missing, lowered, stale and unreachable: each builds with its
  operator minimum, logged; an ordinary production build with the item
  unreachable: fails; a lost create answer with a competing Config
  variable created by hand between the listing and the `POST` (no
  intent marker): not bound, alerted; a gate fallback and a restore,
  each during break-glass closing and with a replaced broker's old host
  unconfirmed: both reach "gate live and drained" with GitHub writes
  refused, the workflow's disable logged pending and completed before
  the release, and the restore job submitted only after it completes;
  a rewrite during closing with no inherited interlock, the deploy
  workflow enabled, the mark write failing and break-glass's database
  retirement pending: the gate is deployed and earlier deployments
  removed at once, its drain certified on the interlock's Vercel half,
  the workflow's disable logged pending, and a run posting meanwhile
  reaches only a revoked hook; a hold clear held past its timeout, then a ref change
  found by step (a) starting another recovery, then the clear
  delivered while that recovery waits: the fencing write landed first,
  so it matches nothing; a restore of a backup holding the operator's
  own epoch, with a delayed pre-restore command: the fencing write
  renews `lastWrite`, the gate stays until it is read back, and the
  command matches nothing; a record deleted after an update was sent,
  and one created concurrently after a read found it missing: the
  update matches nothing, the insert fails on the duplicate key, and
  the operator re-reads; the user deleted and re-created back to back
  and in the ordered form, each with pooled connections open through
  different nodes (routers or `mongod`s): the rehearsal records when each loses its
  authority, and a late write through one matches nothing once the
  live epoch has written, either way;
  a restore insert of `G` delayed until after the raise to `G + 1` and
  its freshness wait completed and the record was deleted a second
  time: it creates a record at `G`, every instance refuses it as below
  the runtime minimum, and the operator runs the record-loss procedure;
  the same insert landing after `G + 1`'s restore insert but before
  that raise and wait complete: the record carries `G`'s hold mark, so
  instances stay factory-only, and `G + 1`'s next conditional write
  fails and the re-read follows the resume rules; a warm
  instance whose next read finds an inactive record: it discards its
  cached state and answers factory-only; a late bootstrap insert
  landing on a lost record during an interrupted ordinary recovery:
  the resume counts the inactive record as missing and switches to the
  restore procedure, whose conditional update activates it at the new
  generation; a first
  release whose generation-0 insert's acknowledgement is lost: the
  linearizable read settles it (landed: not resent; absent: resent
  under a new entry), an earlier journaled insert landing before the
  resend is adopted for the activation, and a record with any other
  `lastWrite` is alerted on and not adopted; the first insert landing
  after the resend was activated, generation 0 finalized and marked,
  and the record lost: it recreates an inactive record, a cold reader
  refuses it, and the operator runs the record-loss procedure; a crash
  between the activation and generation 0's finalization: the resume
  finds the record active and finalizes it; an inactive record: every
  instance treats it as a failed read;
  `LAUNCH_MIN_GENERATION` missing and, separately, invalid: gate,
  restore, re-gate and recovery builds each pass with their operator
  minimum, logged and alerted, and an ordinary production build fails;
  each minimum input deleted after a recovery's reservation: the
  executor re-creates it under its lease and the recovery completes; a
  first release from an empty collection using only the listed roles,
  and a second generation-0 insert refused; the frontend user's
  effective roles read back (no cluster-wide or any-database role), a
  write to the recovery state refused, the Preview and Development
  credentials refused on the recovery database, a replaced user's
  string refused once retired,
  and its snapshot, union and alias writes still working; a delayed
  runtime-item re-create landing after an operator raise: refused by
  `create` or `If-Match`; a re-create sent while the item was missing,
  delayed past the successor's re-create, its raise and a second
  deletion of the item, and landing before the next re-create: refused
  with `412` `precondition_failed`, though the item is missing again,
  the `writeId` having changed; an empty store: the provisioning create
  succeeds, its `upsert` creating `writeId`; only the minimum deleted,
  `writeId` still present: the re-create succeeds and rotates `writeId`;
  a batch with another operation, another item or no `If-Match`:
  refused for every writing role; the mark writer stopped, then its credential
  revoked: each alerts within 2 minutes with no rewrite in progress; a
  lost `201` settled through the provisioning allowlist, with a
  decrypted read of another variable ID refused, the candidate's
  decrypted value matching the intended one: bound, and differing:
  alerted, never bound; a `201` lacking `created` settled the same way,
  through the actual role matrix; a hold clear landing
  with its answer lost and a mark following: settled as landed and
  superseded, and another recovery starts; a `201` with only `failed`, and
  one without `created`: settled by the listing; an empty first
  installation: provisioning creates the runtime-minimum item and the
  variable at 0 before the first production build; the item and the
  record lost together: the gate builds with its operator minimum, the
  item is re-created at the highest logged minimum, and the restore
  proceeds; the refresher stalled for an hour: instances fail closed,
  the gate still builds, and the first refresh after it resumes
  restores them; the escrow session lost after the Vercel token's
  deletion and before its probe is logged: a metadata read of its
  logged ID settles it; the broker's disk lost before the database user's
  re-creation: the Activity Feed entries settle it; the returning
  broker's status-route reads using its own fresh bypass secret, the
  maintainer's revoked; an aborted rollout with Rolling Releases still
  on: the gate isn't promoted until the setting is off and a re-read
  shows it; Rolling Releases enabled with no
  rollout active: turned off before the gate's promotion, and the gate
  isn't promoted while the project read still shows it; the actual MongoDB operations from an empty
  collection, and from a record deleted mid-procedure with the restore
  interrupted before its insertion, through the hold's clearance: the
  complete restore upsert installs the epoch, confirmed by a
  linearizable read; an executor session paused after its own lease
  check and resumed after its lease expired, with no successor yet: the
  broker refuses its call; the executor's matrix through a full interlock take and
  release (both settings written and restored), persisting
  `LAUNCH_MIN_GENERATION` (refused when lower), a run cancellation and
  a `quality` re-run, with a write to any other project field or
  variable refused, and a `PATCH` carrying `target`, `key` or `type`
  refused; `LAUNCH_MIN_GENERATION` absent before the first production
  build: that build fails, the broker creates it at 0 as a Config
  variable and binds its ID, and the next build passes; the variable
  later deleted: ordinary production builds fail (an operator build
  goes on with its operator minimum) and the provisioning operation
  restores it at the highest persisted value; a first release with no
  recovery entry and no bound ID: provisioning creates it, and a lost
  create acknowledgement is settled by the listing, also after a broker
  restart between the send and the listing; provisioning with the key
  absent: it creates it; with a stale bound ID and a variable of that
  key re-created by hand: alerted and never adopted, and re-created by
  the operation once a maintainer deletes it; with two variables of
  that key: alerted, neither adopted; with an incomplete listing:
  nothing is sent; a build started
  between a late lowering write and its repair: it compiles in the
  runtime minimum; a production build that can't read the runtime
  minimum: it fails, if it is an ordinary build (an operator build goes
  on with its operator minimum, logged); a variable lowered to `G` while
  the SDK's local cache still holds `G` and the verified minimum is
  `G + 1`: the build's origin read compiles in `G + 1`; a create refused while the variable
  exists (with a higher value too); a Secret-typed variable, or one
  with another target, alerted on and never adopted; a timed-out write
  of `G` landing after `G + 1` was written and verified: the broker sent
  no other write to it until the first was settled, and the refresher's
  next read alerts on the lower value and the operator raises it
  again; an unattended monitor removal completing with no
  prompt, and a removal request carrying a project name, a `url`
  parameter or anything but one deployment ID refused; while the initial ruleset is still being
  repaired, a Lists publisher disable accepted and a frontend workflow
  change refused; a restore from a backup with an older executor
  epoch, and one onto a missing record, both clearing the hold; a
  takeover while MongoDB rejects writes still reserving and gating; a
  restore upsert that lands while its log entry is lost, then a
  takeover: with the record intact, the successor keeps `G` after its
  fencing write and releases the hold, and with the record lost again,
  it restarts at `G + 1`; a
  predecessor paused before a same-`G` restore upsert, after a takeover
  that restarted at `G + 1`: its update matches nothing, and its
  insert, if the record is lost again, follows the late-insert rule:
  landing after the raise to `G + 1` and its freshness wait, it creates
  a record below the minimum that every instance refuses; landing
  before them, the record carries `G`'s hold mark, so instances stay
  factory-only, and the successor's next conditional write fails and
  re-reads; a broker
  instance suspended after its number check while a new instance
  starts, then resumed: its provider calls fail (the old host
  confirmed terminated, or its credentials replaced), and a record
  write lands only before the live epoch's next record write, or
  never; break-glass rehearsed for
  over an hour with the broker's host unreachable and its disk lost:
  the journal is read from the recovery log, the old token's absence
  is confirmed by a metadata read of its logged ID with the temporary
  Full Account token (a `404` and a returned `revokedAt` each accepted,
  a `200` without `revokedAt`, a `429` and a timeout each leaving it
  outstanding, and a listing never accepted in its place; a mistyped
  logged ID, and a temporary token made under another user: the
  `current` and user checks fail, and the retirement stays
  outstanding),
  the temporary token is then deleted and refused, a new App key
  precedes the old key's deletion, and instances keep accepting the runtime minimum on
  the maintainer's 5-minute refreshes; a first-attempt step (e)
  disable passing with its marked `name`, and an App version carrying
  another entry's marker starting another recovery; 500 production
  deployments that all need removal (501, with cold caches), with the
  monitor, the post-release check and the pruner overlapping and
  another project in the team deleting too: calls are metered within
  every budget, removals are carried across runs, a `429` keeps a
  removal outstanding until the reset, every check's listing completes
  within its 50 s lock (removals beyond the quota carried to later
  runs), the gate isn't logged drained until a complete listing
  shows them gone, and the monitor removes an unexpected deployment
  within its check while the quota has capacity; with the quota fully
  exhausted by another project, that removal stays outstanding and
  alerted on across runs and succeeds once capacity returns; two previously promoted deployments, an
  Instant Rollback, a rolling release and a staged deployment: only the
  project read's `targets.production` (and a `ROLLING` one) is treated
  as current, a failed project read removes nothing, and the current
  deployment is never removed; the pruner keeping exactly the current
  deployments plus the newest non-current ones filling the remaining
  slots of 100, removing only the rest, and nothing while a recovery is
  open; a missed pruner run alerting, and a drain of 151 deployments
  taking two deletion windows with the quota free; 130 deployments
  accumulated between pruner runs: the drain counts the 130 listed; an
  older Instant Rollback target outside the newest 100: kept and
  counted, so the run ends with it and the newest 99 others, 100 in
  all, and the 100th-newest deployment, non-current, is removed; the quota exhausted by another project in
  three consecutive windows: removals stay outstanding, the gate stays
  uncertified, the alert repeats, and the drain completes once capacity
  returns; project reads answering `200` without `targets`, with
  `targets.production` null, with no `id`, and naming an unlisted
  deployment: each removes nothing and certifies nothing; a concurrent creation of
  `LAUNCH_MIN_GENERATION` between the provisioning listing and the
  `POST`: the `POST`, without `upsert`, overwrites nothing; one
  uncertain call of each type (removal, setting, variable, record,
  ruleset, secret) settled from the recovery log alone; a listing from a checkout with no `.vercel` link, with a
  second production project in the same team: only the bound
  project's deployments are inventoried, and a removal or promotion
  naming the other project's deployment ID is refused; a clean
  ordinary recovery: its started entry, then the freeze's ruleset
  writes before its reservation, then deployment changes only after
  it; a takeover while the initial freeze is being repaired: the
  successor continues the pre-reservation phase, settles the
  journaled ruleset write by its marker, and a deploy request before
  the reservation is refused; every GitHub read and write rehearsed with the App's
  narrowed token on both repositories, including the activity API
  paged to the end (contents, read) and the open-pull-request listing
  (pull requests, read); a replacement run starting while an earlier
  run's removal is journaled uncertain: it settles that removal from a
  complete listing before its own first removal; a broker restarting
  mid break-glass with a provider outcome uncertain: it sends nothing
  under its superseded instance number, and after break-glass is
  logged ended its transferred jobs have kept running throughout, and
  it settles both journals per provider, accepting each provider's
  executor writes once that provider's entries are settled; a
  rotation probe answered `429`, `403` with `"missingToken": true` or
  a scope denial: the rotation stays outstanding, and only `403` with
  `"invalidToken": true` closes it; a predecessor paused before the
  hold's clearance across a same-generation takeover: its clear
  matches nothing once the successor's executor epoch is stored, and
  a mark published during the takeover still lands; a superseded session's hook
  create or delete: refused by the broker; a hook delete without the
  operator's logged approval: refused; a break-glass sign-in from the
  escrow alone: rehearsed; a completed manual run whose hook job is
  accepted but unlisted, beside an unrelated ready Staged deployment:
  no re-dispatch, the run is waited for under the 30-minute rule; the
  broker's token rotated: logged done only once the old token's probe
  returns `403` with `"invalidToken": true`; a clear whose acknowledgement is lost before
  step (b)'s entry, followed by a missing or lowered item: step (c)'s
  read logs the clearance, then the minimum repair restores the item
  before step (d); a run whose first attempt posted to the hook with no
  deployment listed yet and whose second attempt failed before the
  POST: found with `filter=all`, no re-dispatch; an unavailable first
  listing: the check is started and the failure logged outstanding,
  and with an interlock held the release waits for a complete
  inventory; unavailable status routes on the first run: logged
  outstanding, and the release isn't blocked by them; a successor
  seeing one malformed 200 and then a valid answer: the current
  deployment stays in service; both scheduled jobs running for 24 hours
  with a takeover inside: no per-job Vercel token exists or is
  created (the broker keeps its one long-lived Vercel token and mints
  only narrowed GitHub installation tokens); the broker down with
  MongoDB healthy: the mark is still published; the broker down and
  the mark write refused: alerted, and the exposure matches T17; the
  break-glass path: rehearsed; a listed
  `READY` deployment answering Vercel's `NOT_FOUND`: a missing route,
  removed if non-current; one answering `DEPLOYMENT_NOT_FOUND`: a
  provider failure; a takeover during the gate, after publication, and
  midway through a hook rotation, with the interlock held and exactly
  one replacement matching the logged intent: a successor in the same
  recovery verifies the workflow disabled and every other hook
  revoked, keeps that replacement, has its URL's installation acknowledged
  only during the release, before re-enabling the workflow, and
  verifies it by the catch-up's hook POST after the re-enable, along
  both successor paths (a successor in the same recovery and a
  superseding one); a
  superseding recovery taking over at the same point revokes that
  replacement too and rotates afresh at its own release; a missing item
  after the 24 hours: the same; a ref change landing during the
  raise's wait: step (a)'s repeated checks catch it with the hold in
  place; the deployment monitor removing a deployment while an
  operator holds the lease: allowed after its re-reads, and it never
  deploys or promotes; a session that wakes after its lease expired
  within the same recovery: its log append is refused and it makes no
  provider call; a paused session that wakes after its last ownership
  check, including one paused between logging a CLI deploy's intent
  and sending it, after a takeover: the broker refuses its request
  (the successor keeps that logged intent outstanding and settles it
  from a complete listing); a request the broker sent just before the
  takeover: the takeover waits for it and journals its outcome, and
  the successor settles it; each role through the broker: the whole
  allowed and refused matrix, including the post-release check refused
  a deploy and the refresher refused a deployment removal; the broker
  unavailable: no lease is taken and no deployment change or GitHub
  write proceeds, alerted; a second run of a job
  starting while one holds the job's single-run lock: it doesn't run;
  takeovers A to B to C with B crashing, and A waking after C holds
  the lease: A's request is refused, and every call A or B sent is in
  the journal for C to settle; a crash right after
  the third dispatch is counted and before it is sent: no fourth
  dispatch, the part hands off once the bound passes; a pre-deploy
  failure of the identified dispatch alongside a completed manual run
  whose accepted hook job isn't listed yet: no re-dispatch; an item
  lowered after the release is confirmed, and during a resumed 24-hour
  check: the minimum repair, with the hold clear; a missing item and a
  lowered item after a crash between the hold's clearance and step
  (e): the resume's minimum repair restores it without a new hold; a
  takeover by a different operator: there is no credential to revoke,
  and the broker binds the new epoch to the successor's identity; a
  crashed monitor run: the next run takes the single-run lock once it
  expires; a predecessor's ruleset disable sent before the takeover
  whose answer is lost: journaled uncertain, and the successor
  re-reads before publication and never adopts a version it can't
  match to a journaled write; a ruleset version no journaled write
  explains: another recovery; a predecessor disable that becomes
  visible only after the successor's first history read: the broker
  sends no fresh disable while it is uncertain, and once it appears
  its marker attributes it to the predecessor's journal entry, so the
  two epochs' disables are never confused; a disable decided as not
  landed whose marker appears later: attributed to that entry and
  checked, not adopted; a
  queued publisher appearing during the freshness wait, and a restore
  job appearing between two clear attempts: each found by the fresh
  step (a) pass, with the hold in place; a provider `DEPLOYMENT_NOT_FOUND`
  404 for a listed `READY` deployment: a provider failure, not a
  missing route; a completed same-tip run whose accepted hook job is
  invisible before the first dispatch: no dispatch until it settles or
  hands off; a dispatch with no run or deployment visible on resume:
  handed off at its logged 45-minute cutoff; a conforming deployment answering 429 across the obligation's
  deadline, and during a takeover with no interlock: never replaced,
  the verification stays outstanding; an outage that begins before the
  24-hour check's first run: the check starts with the failures
  recorded outstanding, and they are bound by the obligation's
  deadline; a party that keeps writing a lowered minimum with fresh
  refresh times: the refresher alerts at every run and the operator's
  repair restores it (T17's trust boundary); an instance 60 s behind,
  around the bound: it accepts the old item until 960 s after the raise
  (965 s with the writers' 5 s tolerance) and refuses it before the
  operator's 970 s wait ends; a restore starting 5 minutes after a
  predecessor's dispatch: its workflow disable and the gate proceed at
  once, and a late predecessor workflow enable is found and reversed
  before publication; and a successor doesn't take the lease until
  the broker's takeover has journaled every call it sent for the
  predecessor, with an outcome or as uncertain; a monitor run removing an unexpected deployment
  while the operator promotes its own bound build: the build's open
  intent spares it and nothing else is touched, and an overlapping
  earlier monitor run's requests are refused by the broker (an older
  run number), with any call it already sent settled from the journal
  before the new run's first removal; a takeover with no
  interlock held after a predecessor's promotion response was lost:
  the successor settles it, restores the setting and verifies the
  current deployment's minimum before any change; a predecessor whose
  promotion outcome is logged but which crashed before "setting
  restored", with auto-assignment logged off and now on: the successor
  restores it to off before capturing any prior state or retiring an
  inherited intent; a current store
  digest paired with an older value from the SDK path: never used,
  since writers read the item through the management API after the
  digest; an instance clock 60 s behind holding recovery state read
  just before its runtime-minimum item expires: the state stops being
  valid with the item, and the instance answers factory-only; a writer
  clock 6 s off the API's `Date` header: it doesn't write, and alerts;
  an instance clock reported beyond the allowance on the status route:
  alerted on; a resume after a verified raise with its wait complete:
  no second wait, only the repeated step (a) checks; a shared outage
  making several conforming deployments answer 5xx, or report the
  runtime minimum unavailable: they stay outstanding and none is
  removed or replaced; a promotion after a timed-out `vercel deploy
  wait` whose re-read shows `READY`: allowed once the status route
  shows the minimum and the lease is held; a catch-up promotion of a
  Staged hook build whose response is lost with auto-assignment
  initially off: the resume finds "promotion started" bound to that
  deployment's ID, waits for no pending promotion, restores the
  setting and logs it before the part is done; a predecessor superseded after its
  final ownership re-read, and one whose promotion Vercel accepted
  just before the handover: the successor settles the predecessor's
  logged calls before certifying its gate, or the monitor catches the
  promotion as unexpected; a `READY` deployment whose own route
  answers a malformed 200 or a wrong commit: outstanding while
  retried, then removed if non-current or replaced if current after
  three consecutive invalid responses over at least three minutes; a
  `READY` deployment answering a 5xx or a Vercel rate-limit 429: an
  outstanding, retried read failure, never removed or replaced on that
  evidence, and if it persists past the deadline the obligation stays
  open while a named maintainer restores observability; a shared
  authentication failure lasting beyond 24 hours with every deployment
  otherwise healthy: nothing is removed or replaced; a `vercel deploy wait` timeout just
  before the build reaches `READY`: the state re-read finds `READY`
  and the operator goes on to the status-route check; a lost promotion
  response with auto-assignment initially off and no interlock: the
  resume finds "promotion started" without "setting restored" and
  restores the setting before closing the intent; a crash just before
  an intent's closure: the resume finds the deployment verified
  current and logged as expected and closes it; a restore job that
  fails after a higher re-gate and leaves the record matching `G`:
  restore step 3 runs at the higher generation, not post-publication
  for `G`; a run `pending` across a crash: treated as active, no
  re-dispatch; a run that failed after its deploy step started, with
  its deployment unlisted: handed off after 30 minutes, not retried; a
  build still active at the handoff deadline: a logged handoff; a
  promotion submitted by a predecessor that times out and completes
  after the successor takes the lease: the successor waits until
  `vercel promote status` shows none pending, re-reads both settings
  and the current deployment, then certifies its gate; a branch-scoped
  hook deploying a later commit whose own `quality` check fails: a
  logged handoff, and the part ends only with a verified commit
  current or an accepted exception; a lost-ID final redeploy in an
  ordinary recovery with no interlock: only deployments naming that
  intent are removed and an unrelated conforming build is kept; a crash after the final redeploy is
  logged done and before the check starts, with an older in-flight
  build now current: the resumed minimum-verification check replaces
  it, while a later conforming build is kept; an ordinary recovery's
  promotion after an earlier Instant Rollback: the auto-assignment
  setting is restored to its logged value; a run that succeeded whose
  deployment isn't listed after 30 minutes: a logged handoff, no
  re-dispatch; a crash after the monitor is stopped and before the
  "interlock released" entry: the 24-hour check is already running,
  and its deadline is logged later in that entry; a crash after that
  entry and before the catch-up begins: the check is running and its
  absolute deadline is logged; the project setting still at
  `G - 1` while the gate, restore and re-gate builds are deployed:
  each shows `G` on its status route through `--build-env`; a crash
  with a matching build already visible and no ID logged: the resume
  first makes its generation decision and binds it by metadata only if
  that keeps the intent's generation, and if a higher generation wins
  the intent is retired and the build removed; a crash whose matching build appears only
  after the intent expired: the expiry wins and the build is removed;
  the deploy command's printed URL resolved to the ID before the
  wait, rehearsed with a slow build; an extra deployment removed, and
  an operator crash, between the publication intent and the upsert's
  confirmation: no gate record is waited for, the resume reconciles
  the upsert from the intent's entry, and an unlanded publication
  re-gates at a higher generation; a dispatch whose answer is lost and
  whose run shows late, and a concurrent manual dispatch: the part is
  judged by the ready deployment of the tip or later, whose ID, commit
  and minimum are logged, with the producing run when known and
  otherwise the candidate runs; a run queued on a delayed runner: no
  re-dispatch while it is queued, and a run queued for more than an
  hour hands off to a named maintainer; concurrent hook requests for
  the same tip: no re-dispatch while a production build is in
  progress, so a healthy build isn't canceled; two re-dispatches
  without a ready deployment: a logged handoff; a release with auto-assign already off: the
  hook build is Staged, and with a named maintainer's agreement the
  operator promotes it and verifies it current with the setting still
  off, or the maintainer accepts the exception; a recovery superseded during the 24
  hours: the successor inherits the obligation; a gate build that
  shows the wrong minimum on its status route: it isn't promoted, and
  "gate live and drained" isn't logged; an operator build that fails:
  the deployment shows `ERROR`, `CANCELED` or `BLOCKED`, it is
  removed, then its intent is closed and a new one opened; the final redeploy logged but not
  yet promoted: the gate or restore build stays the expected
  deployment and isn't flagged; a hook deployment appearing between the
  monitor's last check and its stop: the release's final listing finds
  and handles it; a dispatched `main` run canceled by a later push
  (`cancel-in-progress`): the superseding run's ready deployment
  counts; an extra deployment during the release audit
  (post-publication phase): removed with no gate record needed, and an
  unexpected current deployment then: a fresh build with the recovered
  minimum is deployed under a new intent, promoted and verified before
  step (e) goes on (the earlier deployment isn't promoted again, and no
  rollback is used); a crash after the final
  redeploy is promoted: the resume finds its logged ID, verifies it
  current with the recovered minimum and goes on to the release; an ID
  logged at the 5-minute deadline: the log's order decides, and if the
  expiry came first the deployment is removed and a fresh intent
  opened; a reachable staged deployment on a later listing page: found
  by following `--next`, and a failed later page makes the listing
  incomplete; an
  operator crash with an open intent and no ID logged, followed by an
  unrelated staged deployment before the resume: the unrelated
  deployment (its metadata names no open intent) is found at the next
  check and removed then while the quota has capacity, and the intent expires after 5 minutes; a release whose deploy workflow was disabled
  before the recovery: the catch-up doesn't dispatch it, and a named
  maintainer accepts the logged exception; a pull request opened during the interlock and one whose
  canceled run is past the re-run window: each gets a fresh `quality`
  run before the obligation is logged fulfilled; a monitor tick before
  the first gate is promoted: the live site's deployment is spared and
  not treated as unexpected; a crash after a hook's rotation intent was logged
  and the hook created, resumed by the same recovery: with exactly one
  hook matching the intent and
  the secret not confirmed, the resume keeps it, re-installs its URL
  and then restores the workflow; with extra or unmatched hooks, it
  revokes them; a crash mid-release (after "interlock release
  started") followed by a superseding recovery whose mark write is
  rejected: the successor re-applies and verifies the interlock's
  Vercel half before relying on its gate, and its GitHub half before
  restore step 2 and the release; a hook revocation that stalls during
  a gate fallback: the gate still goes live and drains, and the gate
  record waits for the revocation; a run cancellation that stalls, or
  a `quality` run that keeps running through break-glass closing: the
  gate record is logged on the Vercel half, the GitHub half is logged
  pending, and restore step 2 and the release wait for it; a
  superseding recovery during closing that inherits a partly released
  interlock: it re-applies the Vercel half and relies on its gate, with
  the GitHub half pending; step (e)
  fulfilling the catch-up obligation after the audit and the final
  redeploy, and a crash after the interlock release but before the
  obligation is logged fulfilled: the resume runs it; an
  Instant Rollback undo re-enabling auto-assign during a restore: the
  next check turns it off again; a promotion followed by a rollback
  between two checks: the next check still lists the promoted
  deployment and removes it (once the quota allows), waits the drain
  and logs the gate again; a
  delayed disable landing after a maintainer-confirmed re-enable and
  before the 24-hour check: the check runs (only a leave-off ends it),
  finds it disabled and logs it ambiguous; a delayed
  `G` upsert landing after a restart has written `G + 1`: the condition
  fails, nothing is overwritten and the operator re-reads; a crash after step (e) re-enabled
  a workflow marked "earlier attempt unresolved" but before either
  re-read, with the delayed disable landing before the resume: the
  resume finds the logged re-enable and the workflow disabled, logs it
  ambiguous and doesn't enable it again; a record at or above the
  minimum found by the pre-submission check: no job is submitted and
  the gate is re-established first; a job pending at step (a), a
  re-gate at `G + 1`, and the job failing (or leaving the database
  unchanged): the no-write branch and the release resume aren't used,
  restore step 3 publishes `G + 1` with the hold, and policy reads
  resume after the release; a pre-submission check that fails after
  the intent was logged, then a crash while re-gating: the intent is
  logged "not submitted", the resume doesn't wait for provider
  confirmation of a job that was never sent, and a new intent precedes
  the submission; a second
  crash right after the hold-mark write and before the gate is
  established, with the job pending: the next resume finds the hold
  but no gate, re-gates before waiting without writing the hold again,
  and with the job completing during that resume (from a backup taken
  after publication, rolling back the hold) the exposure ends at the
  drain, the T17 interval;
- a late entry caught by a pinned window, then dropped by the next
  window: checkpoint at day 0; an unlisted `A → C → A` on day 1; an
  `A → B → A` on day 3 reconciled and finalized as the checkpoint; step
  (d), with its window pinned at day −1, sees `C` and starts another
  recovery, which inherits the day −1 start and logs `C` as its
  trigger, fences `C` and isn't finalized without it;
- a late listing during a release: an `A → C → A` timestamped before
  the current checkpoint (a reconciled `A → B → A`) that GitHub lists
  only during the quiescence wait or at the second audit read: it is in
  the lookback window and in no logged set, so step (a), (d) or (e)
  treats it as an unreconciled ref change and starts another recovery;
- a late listing across recoveries: an `A → C → A` that GitHub lists
  only after a second recovery reconciled `A → B → A` and moved the
  checkpoint past it, within 24 hours: the next recovery's lookback
  finds it outside every logged set and fences `C`; step (e)'s audit
  reads after the disable don't treat the disabled ruleset as a freeze
  change; every page of the branch-rules response is collected; a
  restore resume with no intent logged skips the provider lookup;
- the release audit with a delayed listing: an entry for an earlier
  `A → C → A` that GitHub lists only during the second activity read,
  timestamped before step (d)'s read, including an excursion after the
  hold cleared that returned to the same tip before step (d), starts
  another recovery, because step (d)'s logged entry set doesn't contain
  it; a change
  already reconciled before step (a) restarts the quiescence wait
  rather than blocking it;
- the release audit: a history read that doesn't reach the logged
  version, or an activity read that doesn't reach the start of the
  lookback window, is
  retried and, if the anchor stays unreachable, starts another
  recovery; the audit is logged complete only after the second activity
  read at least 10 minutes after the disable; a reset the activity API
  lists only after that is reconciled by the next recovery if it is in
  that recovery's lookback window, and missed otherwise (the T17
  residual);
- a restore crashed after step (b) cleared the hold, with step 1's
  completion still logged for `G` and a restore job then found pending:
  `G` is published, so that record no longer counts and the gate isn't
  in force and is
  re-established at `G + 1` before waiting; a crash midway through
  re-establishing it at `G + 1`: "gate live and drained" isn't
  inherited, so removal and drain are finished first;
- a restore with the database already restored (switched from an
  ordinary recovery) and a freeze that can't be verified at once: the
  gate is live and drained before the freeze is attempted, so every
  instance answers factory-only while the ruleset is repaired;
- an interrupted restore whose gate build was promoted but whose
  earlier deployments weren't all removed or whose drain didn't finish:
  the gate doesn't count as in force, and the resume finishes the
  removal and the drain before relying on it;
- an interrupted restore with a late restore job: the resume reads the
  record only for the hold, lists the jobs, finds one pending with the
  hold cleared and `G` published, re-establishes the gate (promoted,
  earlier deployments removed, drained) before waiting on the job, then
  resolves it and re-reads the record to choose a branch, and, since the
  job changed the database, never reuses `G`; tests assert that the
  hold mark is published before the gate build is deployed, that each
  instance withholds `commit` from its first read after the mark, and,
  with the job completing during gate establishment, that a restored
  record below the build's minimum gives factory-only at the next read
  while one from a backup taken after `G`'s publication serves only
  `G`'s published policy until the drain (the disclosed interval); with
  the hold-mark write rejected, the gate is still established and the
  same interval ends at the drain; a restore step 2 that would submit
  before the carry-over is logged is refused;
- an update in flight at freeze activation that completes late, at each
  release boundary: before step (a) (step (a) catches it, hold kept);
  between steps (a) and (b), and between (b) and (d) (step (d) catches
  it and starts another recovery; it can be served from the clear until
  instances read that recovery's mark, the disclosed residual); between
  (d) and the operator's disable (step (e)'s activity check catches it);
- a crash during step (e) of releasing the hold before the final
  redeploy is logged done: the resume finds the release logged
  confirmed, skips steps (a) to (d), finishes step (e), including the
  final redeploy, and starts no recovery; and a crash after the final
  redeploy is logged done, followed by a legitimate push to `main`
  whose build becomes current: the resume doesn't redeploy (it only
  re-verifies the minimum), finishes the release and the catch-up, and
  starts no recovery;
- a reset between step (a)'s clean re-read and the clear, landed by
  lifting the ref freeze or as an update already in flight at its
  activation: step (d)'s re-read catches it and
  starts another recovery, which publishes a mark first, with
  publication paused; the same reset with the hold already cleared and
  the operator interrupted before step (d): the resume starts at step
  (c), and step (d) catches it the same way;
- an ordinary recovery that published its own mark at the start (no
  mark in the record), with complete and with incomplete evidence: its
  update's condition uses that mark and cutoff, so it matches once the
  evidence is complete or verified;
- the operator's mark write rejected while recovery-state reads still
  succeed, with incomplete evidence: the entry moves to the gate's
  generation with the same fence, the gate build is deployed, every
  earlier production deployment is removed and the drain waited, every
  instance answers factory-only until that generation is published, the
  update publishes exactly that generation, and step 3's redeploy uses
  it as the build's minimum; the same, interrupted after the gate
  build and before the update: the resume (branch 3) reruns from step
  1, whose single reservation logs a strictly higher generation with at
  least that fence, and publishes it, which the gate build accepts because it is above the
  gate's minimum, and the redeploy uses it as the minimum;
- a crash after the database restore succeeded and before step 2's
  completion was logged: the resume finds the logged job ID, confirms
  the job succeeded with the backup provider, logs step 2 complete and
  doesn't restore again;
- a crash after the restore job was created and before its ID was
  logged: the resume finds the intent, finds the job in the provider's
  restore jobs for that target, logs its ID and doesn't start a second
  restore; with that job still running, the resume waits for it to
  finish before step 3; with it failed, the resume logs a new intent
  and starts one new restore; a resume after the idempotency key's
  documented validity period has passed: the key isn't reused, and
  only the provider's confirmation permits a resubmission; with the provider's lookup failing or the
  job's state unknown, the gate or restore build the gate record
  names stays, nothing is published and
  no second restore starts until the provider confirms the outcome;
  with no job found for that target since the intent, the resume
  doesn't resubmit on lookups alone, however many: it waits for the
  provider's confirmation (or resubmits with the same idempotency key)
  and only then starts one restore; a submission whose acceptance is
  delayed beyond any listing bound, accepted after the first lookup or
  after the nominal listing wait: no second restore was started,
  because only the provider's confirmation permits one; a job first
  seen at step (a) of releasing the hold, after `G` was published: the
  hold stays and the operator re-gates at a higher generation before
  waiting, because the gate no longer counts and the job could restore
  a backup without the hold; a resume with the hold in force or already
  cleared and a job pending, gate not in force: the gate is
  re-established before waiting (the hold published first only when
  absent); a delayed job that
  appears after an empty lookup: no second restore was started, the
  resume waits for that job, and if it completes after step 3 the
  database counts as restored since and the resume rules move to a
  higher generation;
- two consecutive interruptions after restore step 2 completed, the
  second right after the higher generation is reserved: the next resume
  reads the step completions under the restore operation ID and doesn't
  restore the database again;
- a backup taken after an ordinary recovery's update and restored
  before its redeploy, whose record matches the logged one: the resume
  switches to the restore procedure (restore step 2 logged as done),
  never the no-write branch; the same for a restore's resume with a
  backup taken after `G` was published that lost a newer mark;
- an unreadable store at restore step 1: the union copy is logged as
  skipped, and an interruption during restore step 3 resumes by
  rerunning restore step 3, not from restore step 1;
- an alert channel that hangs: delivery times out at 1 s, the alert is
  written to the function log, and the response isn't held past the
  route's deadline;
- a second warm instance with a 3-second-old cached state when another
  instance publishes the mark: it can still serve `read` until its next
  re-read, and stops within about 19 s; with publication failing, it
  continues, and the detecting instance has emitted the alert in the
  same invocation, also when it is retired with no further request;
- a warm peer that renewed its own snapshot between detection and
  publication: once it reads the mark, that snapshot (`readAt` after the
  cutoff) isn't served;
- a refresh that crosses the recovery-state expiry: the response isn't a
  snapshot with no validity left; it awaits one re-read or is
  factory-only;
- background recovery-state re-reads finish after the response
  (`waitUntil`/`after()`);
- two instances detecting the same rewrite: the second mark write fails
  its no-mark condition and adopts the stored cutoff;
- a factory-only response for a launch token already on the compiled-in
  blacklist: the blacklisted behaviour on the ticket and every page, not
  503 or "status couldn't be checked";
- a request sent at 0 s observes a descendant at 2.6 s after a request
  sent at 2 s stored its ancestor at 2.3 s: the descendant replaces the
  stored snapshot with its own `readAt`, and a later failed refresh serves
  the descendant's blacklist;
- a cold instance during an outage with only the union record: it
  returns a factory-only response, a new tab classifies that factory's
  tokens as launch tokens and withholds their quotes and signatures, and
  the server pages return 503 (sale page: `commit` withheld);
- two instances storing snapshots concurrently, where another instance
  stores a newer revision between one instance's ancestry check and its
  write: the conditional update fails, the instance re-reads and
  re-checks, and the newer revision stays;
- both store writes complete when the instance gets no further request
  after answering, and a cold invocation afterwards reads them;
- a refresh starting at 57 s that hangs: it fails at its 4 s deadline,
  the expired snapshot is rejected rather than served as valid, and quotes
  resume once a later refresh succeeds;
- a tab that received a factory, then a valid `fallback` from another
  instance that lacks it: a token of that factory first selected
  afterwards is still a launch token, also after a reload with the route
  unreachable (and, with `sessionStorage` denied, until the reload);
- a graduated launch whose token is on the compiled-in blacklist, during a
  registry outage: the sale page shows the blacklisted label, keeps
  `claim()` and shows no swap link;
- a positive `launchOf` kept after a later failure, including after a
  reload; with `sessionStorage` denied, one positive and one failed
  factory read decides "launch token", a reload asks for both
  acknowledgements again, a positive read followed by a failure in the
  same load keeps the launch checks, and a failed `launchOf` on a first
  load or after a reload with no positive held gives F-LOCKS' output (an
  ordinary unknown token's flow is unchanged); a `sessionStorage` read
  that throws and a write that throws each behave like denied storage, and several factories
  where one read fails and another returns a launch, or returns none;
- the sale page's checks: with a successful registry read, a factory in
  none of the revision's list, the stored union or the compiled-in list,
  and an unknown launch ID, get 404, and a factory only in the stored
  union or the compiled-in list gets 200 `no-store` without `commit`; with the registry down, a factory in the compiled-in or last good
  list gets 200 `no-store` with `commit` withheld (a graduated launch
  with a snapshot over 60 s old, or none, showing `claim()`, "status
  couldn't be checked" and no swap link; with a 10-second-old `fallback`,
  showing its label and swap link), a factory only in the stored factory
  union gets the same 200 with `commit` withheld, and a factory in none
  of these lists gets 503; and every sale state gets its HTTP
  status, Cache-Control and action, including a blacklisted token after
  graduation, which keeps `claim()` and gets no swap link;
- the fee-manager disclosure, using T6's two launches on opposite sides of
  a fee-manager change: graduate the later launch, restore the earlier
  snapshot within its window, graduate the earlier launch, then check that
  each launch's sale, token and launch pool pages show its own snapshot
  address, with the known powers for
  OverridableFeeManager and the unrecognised-manager warning for the other;
- the server pages' policy read: a blacklist change across a page-cache
  expiry shows on the regenerated page; a regeneration from a snapshot
  just under 60 s old stays within the 420 s bound; a failed or stale read
  gives 503 `no-store` on a launch token's token page and launch pool page
  (the sale page follows the sale-page test above), a launch token already
  on the compiled-in blacklist gets the blacklisted behaviour with the
  policy source down, and a token outside the launchpad keeps F-LOCKS'
  output;
- the policy route sends `no-store`;
- accepted: a failed refresh served with a 10-second-old snapshot
  (`source: fallback`) lets the ticket quote and sign, withholds the sale
  page's `commit`, and lets a launch token's token page, launch pool page
  and graduated sale page render with that policy (label and swap link
  shown);
- rejected by the server's age check, so no quote or signature, the
  token page and launch pool page return 503 and a graduated sale page
  shows "status couldn't be checked": no valid response; a response with
  `servedAt − readAt` over 60 s, such as a fresh HTTP response carrying an
  old `readAt`; and a negative server age;
- invalidated in the browser only (the server pages are unaffected): a
  response delayed in transit past 60 s, a quote held until the policy
  expires before signing, a device sleep between quote and signing, and
  a clock set back. Each discards the ticket's policy, and the mandatory
  fresh read before signing decides: when that response is a
  `source: read` from a registry read made after the blacklist changed
  during the sleep (so it contains the change), it blocks the swap; when
  it is a reused read or a `fallback` from before the change, the swap is
  judged on that policy, within the 60 s bound; and with the policy
  unchanged and at most 60 s old it allows signing;
- a ref-advertisement response with a non-zero `Age` counts as a failed
  read: with a last good snapshot at most 60 s old the route returns it as
  `fallback` (accepted as above), and otherwise the result is rejected; a
  response that still lists a token as verified after the registry
  dropped it is accepted only while its age is at most 60 s;
- a policy read that fails between the quote and the signature: nothing is
  submitted for any launch token, verified or not;
- a `launchOf` read that fails between the quote and the signature, after
  a positive result: nothing is submitted for an unverified launch token;
- the swap ticket's checks before quoting and before signing, including
  verified-to-unverified changes and a blacklist update seen by an open
  tab.

## 11. Decisions and why

| Decision | Alternatives considered | Why |
|---|---|---|
| A fixed-price sale with pro-rata overflow (CakePad-style) | A bonding curve (LaunchLab); a continuous clearing auction (Uniswap CCA) | A fixed price makes being first worthless, which is the core of anti-sniper. An increasing-price bonding curve (LaunchLab's default constant-product curve) rewards the first buyer by design. CCA discovers the price but needs much more contract logic, and it is built around Uniswap v4 pool seeding, which a v3 fork doesn't have. A fixed price is the smallest audit surface that meets the goal. Price discovery happens in the pool after graduation |
| Buyers hold claims, not tokens, until graduation | Transferable tokens during the sale | It makes pre-graduation trading and launch-token LP impossible, without any trading code in the token |
| Deploy the token inside graduation, at one of five per-block CREATE2 addresses | Deploy it at `createLaunch` and correct the price of a pool someone created early (an earlier draft) | With a known address, anyone can create the pool first. Cheap liquidity there can block the full-range mint (`maxLiquidityPerTick`), push the price correction past the gas limit, or buy tokens around the pro-rata sale. A new pool at exactly `P` has none of these problems, and needs no swap or callback |
| Locked LP in an ownerless vault, permanent by default | The creator holds a time-locked NFT | A creator-held NFT can be withdrawn the moment its lock expires. The vault keeps fee income (like Raydium's "Burn & Earn") without custody |
| WVC only, fee 1%, full range | Any quote token, any fee, a concentrated range | Avoids token-specific risks (fee-on-transfer and the like). 10000/200 is enabled live, and the widest usable range (±887200) is out of range only at extreme prices |
| No protocol launch fee in v1 | A capped fee set by the owner | Fewer privileged functions. The plan adds charges only where a design names one |
| No per-wallet caps or allowlists | Caps per address | Caps are trivially bypassed with more addresses, and pro-rata already makes the fills fair |
| No off-chain metadata URI | A logo and description from IPFS | It avoids hosting phishing links and images under VinuSwap's name. F-LAUNCH shows only on-chain facts |
| `LaunchFactory` owned by VinuSafe, two-step from the constructor (`pendingOwner = VinuSafe`, no owner until it accepts), deployed paused | The deployer as the first owner, or single-step | A wrong address nobody controls can't take or lose ownership (a reachable wrong address is caught by step 1's check and never recorded). Given step 1's verified `pendingOwner() == VinuSafe`, the deployer key never holds any power, so it can't unpause or run a live launchpad |
| Hard cap 1 to 10^9 WVC, minimum commit 0.001 WVC | Any positive hard cap | Together with the supply and allocation bounds, this keeps the price, the liquidity and every rounding loss inside proven ranges (sections 5.1 and 5.2), with no separate price bound |

## 12. Hand-offs

- **LP-CONTRACT (#32)**: implement sections 4–7 exactly, with the tests in
  section 10, the deploy script, and the section 6 rehearsal and acceptance
  file.
- **Audit (#33, #48)**: the threat model in section 9 is the audit's scope
  statement. It also establishes, or refutes, section 5.5's ordering
  property against lachesis-base v0.1.6-elemont. This is a deployment
  gate: without it, the spec is amended to make liveness conditional
  before deployment.
- **Deploy (#49)**: section 6, steps 0–4, and recording each
  `LaunchFactory` it deploys, with its `LaunchLpVault`, in
  `docs/deployments/vinuchain-207.json` (section 8's restore relies on
  that record).
- **Registry package (Lists#108)**: the runtime blacklist and the verified
  list must be published in `@vinu/registry` on `main`. Today the
  blacklist exists only on the unmerged `phase0/registry-package` branch.
  F-LAUNCH's policy route depends on it.
- **Registry (Lists#119)**: list the `LaunchFactory` addresses as an
  append-only list, only factories recorded in VinuSwap-Backend's
  `docs/deployments/vinuchain-207.json`, plus each factory's
  `LaunchLpVault`, in
  `@vinu/registry` on `main`, readable at the same commit SHA as the
  verified list and the blacklist. F-LAUNCH's policy route depends on it.
  The frontend's eligibility reads use only the registry's addresses,
  plus the deployment record's factories, compiled into every build and
  merged into the stored factory union by a restore (classification
  only, never `commit`; section 8).
  `main` is published fast-forward only: a rollback is a new revert
  commit, never a reset or a force push, and a fenced SHA is never
  published as `main`'s tip again (re-land its content as a new commit).
  During a frontend database restore or an ordinary rewrite recovery,
  publication to `main` pauses until the operator's procedure says it
  resumes, through a ruleset on `main` with "Restrict updates", an
  empty bypass list and force pushes and deletion blocked, which the
  operator confirms and whose history it checks, with every workflow
  that pushes to `main` disabled until the procedure re-enables it
  (section 8, "The ref freeze"). The ruleset exists, disabled, before policy reads are
  enabled, so a recovery only enables it.
  After a rewrite, a lagging replica can keep the abandoned policy
  usable until the route detects the rewrite (a `diverged` result) or
  the operator recovers (confirms the rewrite, pauses publication to
  `main`, logs the new generation, fence and starting floor first, then
  fences the removed commits, sets
  that generation and starting floor and replaces the mark with a hold
  mark in one update, having published a mark first if none was in
  force, and releases the hold as section 8's "Releasing the hold"
  describes, whose step (e) runs the final redeploy with the new
  generation as the build's minimum; section
  8, "Policy source and freshness", gives the steps), a
  disclosed limitation. After detection, `commit` is withheld at once on
  the detecting instance, and on others once they read the published
  mark, within about 19 s of publication (their cached state's 15 s
  validity plus a 4 s refresh in flight); while publication fails,
  others can continue, and the detecting instance has raised an alert. Held snapshots still allow launch-token quotes and
  signing, as `fallback`, while they are at most 60 s old and until the
  response's `stateValidFor` runs out, whichever ends first. After recovery, an instance can serve the old
  generation for up to about 19 s (section 8, "Policy source and
  freshness").
- **F-LOCKS (VinuSwap-Frontend#132)**: nothing changes. Section 8 leaves
  F-LOCKS' page output unchanged for every token outside the launchpad, and
  for any token whose `launchOf` read fails with no positive result (from
  any factory in the effective factory union, or already kept by the
  ticket), and the swap
  ticket's behaviour for those tokens unchanged too.
- **F-LAUNCH (VinuSwap-Frontend#147)**: section 8's table, the sale page
  and its factory check, the launch pool page, the `no-store` policy route
  with the runtime blacklist, verified list and factory list, its
  durable shared store (the existing MongoDB, with the atomic writes in
  section 8, "Policy source and freshness"), the recovery-state record
  provisioned with generation 0, executor epoch 0 and the fence and
  starting floor
  reconciled from `main`'s whole activity record, installed inactive
  by the provisioning bootstrap and activated once (section 8), logged
  as the recovery log's first finalized entry only after the
  activation is confirmed, before policy reads are enabled, every
  build compiling in each `LaunchFactory` in
  `docs/deployments/vinuchain-207.json` read from this repository's
  `main` at build time (the build fails if the record can't be read),
  with a production redeploy after section 6's step 3c and before the
  registry entry for any factory recorded once F-LAUNCH is in production
  (F-LAUNCH ships after Lists#119 and #50, so its first production build
  already reads the record holding the first factory), an operator alert channel for detected rewrites (none exists at FE
  e905229; a delivered test alert, through the channel and through the
  forwarded function log, is a release step before policy reads are
  enabled), the ref-freeze rehearsal (section 8, "The ref freeze": the
  full freeze verification passes on the real Lists repository with the
  GitHub App's installation token, through the provider broker (the
  App installed on the Lists and frontend repositories only, each token
  narrowed to the repositories and permissions its call needs, as
  section 8, "Policy source and freshness", lists them for the
  provider broker: administration for
  the ruleset, actions for workflows, runs, jobs and dispatch, secrets
  for the deploy-hook secret, contents for the activity API, checks
  for check runs, pull requests for open pull requests), including `ruleset_id` on all three rules and
  a readable, empty `bypass_actors` on every other active ruleset
  targeting `main`, and an update held across freeze activation is
  rejected or listed by the next activity read; its recorded result is
  a condition for enabling policy reads), the promotion-interlock
  rehearsal (section 8: a Git push creates no build, every deploy hook
  is listed and revoked, an unexpected CLI staged build is removed by
  the monitor while one under an open intent is spared, a direct POST to the
  revoked deploy hook and a `workflow_dispatch` of the disabled deploy
  workflow deploy nothing, a run already in `quality` is canceled or
  deploys nothing, a request to its
  unique and generated production URLs, sent with the bypass header, is answered factory-only or
  refused after removal, the custom domains answer only from the gate, and at release the monitor is stopped first and both settings, the hooks, the secret and the workflow's state are restored;
  its recorded result is also a condition for enabling policy reads),
  the deployment monitor (section 8: a scheduled job outside the
  frontend project, calling through the provider broker, its heartbeat alert,
  and a rehearsed operator-session crash and listing failure), the daily deployment pruner (section 8: a scheduled job outside the frontend project, calling through the provider broker, keeping at most 100 production deployments and removing nothing while a recovery is open; production deployments are pruned to 100 once before policy reads are enabled), the creation of `LAUNCH_MIN_GENERATION` at 0 as a Production Config variable through the broker's provisioning operation (a named maintainer's logged request, outside any recovery, after a complete variable listing shows the key absent, with `upsert` off), with its ID bound in the broker, before the first production build that needs it, the 24-hour post-release minimum check (section 8: a scheduled job outside the frontend project, its heartbeat, and a rehearsed test alert), the runtime minimum (section 8: a Global Config item in a store connected to the frontend project, initialized at generation 0, with the refresher running and a fresh read verified with the build's own credential, before the first production build (which reads it), and so before policy reads are enabled, read with every recovery-state read and reported on the status route, written only by the operator, the refresher and the provisioning operation (its create and re-create, with `create` and `If-Match`), each through the provider broker (section 8: a component outside the frontend project, the executor sessions and the scheduled jobs that alone holds the dedicated Vercel user's team token, the GitHub App's key (the App with read access to contents, checks and pull requests, write access to administration, actions and secrets, on the Lists and frontend repositories only), the bypass secret and the database credential that writes the recovery-state record for the executor (each write conditional on the executor epoch and a `lastWrite` write ID, so a late update of an earlier epoch never lands after a successor's write, and a late insert lands only onto a record lost again: after the next generation's raise and freshness wait, below the runtime minimum and refused; before them, carrying its hold mark, so instances stay factory-only and the next conditional write fails), makes every Vercel and GitHub call for them, deploy hooks included, under a per-role operation allowlist and, for the executor, the current lease epoch, and for each job its current run number, checked when it sends, journals durably before and after each send, runs as one live instance fenced by its instance number, alerts on its own health within 2 minutes, carries out takeovers as a serialized step that journals every sent call with its epoch and outcome, rotates its token with the old one confirmed refused, has a named maintainer create every team-scoped token through the token API with a finite expiry, bound by the creation answer, and alerts 14 days before the broker token's returned expiry (the rehearsal showing that call yields a team-scoped token with that expiry, and recording whether such a token can delete itself), and has a rehearsed break-glass path that is itself a logged takeover (broker disabled and its credentials deleted first, a break-glass epoch taken in the log, the refresher's write first); the rehearsal runs each role's whole allowed and refused matrix), with a missing item or failed read treated as a failed recovery-state read; the item holds the minimum and a refresh time, rewritten every 5 minutes, with retries, by a scheduled refresher outside the frontend project (with its own heartbeat alert after 7 minutes without a successful refresh, and refusing to refresh a missing or lowered item), and an instance accepts it only within the 15-minute freshness bound and the 60 s skew allowance, reading with `staleIfError: false` and the SDK version pinned; writers, the read-back and the minimum check read through the management API, digest first; every write, the operator's and the refresher's, is a conditional batch update with `If-Match` carrying the higher of the current and intended minimum and a new random `writeId` item (the digest covers only item keys and values), rehearsed with a warm instance holding an older value, a forced 5xx and a stale-digest 412; and policy reads are enabled only on a Vercel plan whose Global Config reads continue on demand beyond the included amount (Hobby includes a fixed 50,000 reads; on-demand reads cost $3.00 per 1,000,000; the refresher adds 288 writes a day, and Hobby includes the first 250 writes, then $1.00 per 100), with a usage and spend alert, since one busy instance refreshing every 8 s makes about 10,800 reads a day), a dedicated Protection Bypass for Automation secret for the operator's and that job's status-route reads (held outside the frontend project, not the one exposed to deployments, with an alert when it is missing or revoked), Rolling Releases off for the frontend project with no rollout active, shown by a conclusive rolling-release read (section 8; a null counts only with a complete listing in which every `READY` production deployment carries a `readySubstate` and none is `ROLLING`), the mark writer (section 8: a service outside the frontend project and the broker, holding the only other credential that writes the recovery-state collection and publishing marks only, rehearsed with the broker down, with its own health check alerting within 2 minutes), the recovery-state collection in its own database, with the frontend's `MONGODB_URI` user limited to `find` there and holding no database-wide or any-database write role (Atlas custom roles; its effective roles read back and a write there refused in the rehearsal; a user that doesn't meet this is replaced by a restricted one, Preview and Development use separate credentials, and a replaced string is retired from every environment), Atlas console or Administration API access for VinuChain (needed for the custom roles, the database users' re-creation and their applied status, and the Activity Feed; [VinuSwap-Frontend #222](https://github.com/VinuChain/VinuSwap-Frontend/issues/222)), the build's minimum generation (section 8: the highest of the runtime minimum read at build time (an origin read, `consistentRead: true`; its refresh time ignored; a failed read fails an ordinary production build, while the operator's gate, restore, re-gate and recovery builds log it and go on with their `LAUNCH_OPERATOR_MIN_GENERATION`), `LAUNCH_MIN_GENERATION`, a project-level Production Config variable in the frontend's Vercel project that only the broker writes and only upwards, read at build time, and `LAUNCH_OPERATOR_MIN_GENERATION`, which the operator's gate, restore, re-gate and recovery builds pass with `vercel deploy --build-env`, so those builds carry their generation before the setting is raised in step (e), and which counts as 0 when missing; the check fails closed: a build fails unless `LAUNCH_MIN_GENERATION` is a valid generation, it carries a valid `LAUNCH_OPERATOR_MIN_GENERATION` (the operator's gate, restore, re-gate and recovery builds, which then log and alert on the missing or invalid variable and go on), or it runs in an explicit non-production build mode, a build variable that the frontend's CI workflow, preview builds and local scripts set and that is never set for the Vercel project's production environment (the `quality` job's `npm run build --ignore-scripts` on a GitHub runner at `afcdb38` sets no env today, so F-LAUNCH adds it there); a build in that mode serves no policy reads (factory-only) wherever it runs, and reports the mode on its status route; `VERCEL_ENV` alone isn't relied on, because Vercel's "Enable access to System Environment Variables" setting can be off and Vercel doesn't say whether `VERCEL_ENV` is then set, so a production build that sees neither a valid setting nor the explicit mode fails; tests cover a production build without the setting failing, a production build with system-variable access disabled failing without the setting, and a CI build in the explicit mode passing and serving factory-only; and each build reports its compiled-in minimum and its source commit on a status route so the operator can verify the current deployment's values (the route answers 200 with its schema, reporting the compiled-in minimum, source commit, build mode, the instance's clock and whether the recovery state and runtime minimum could be read, including when they couldn't, so a shared outage isn't taken for a deployment defect), and the rehearsal confirms both for a hook-triggered build; Vercel applies a changed variable to the next production deployment, and "Existing deployments keep their original values"), the recovery log with each
  generation's fence and starting floor, fenced commits' factory lists
  and open rewrite incidents, and the restore procedure, a
  server-side GitHub token
  for the ancestry check, and the swap
  ticket's checks,
  and section 7's disclosed powers on the launch pages.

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
  - LaunchLab supports constant-product, linear and fixed-price curves.
    The docs call constant-product the "default and most-used"; they don't
    list which configs exist on chain.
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
  (block 15,716,285, plus re-runs at blocks 15,716,879, 15,717,147,
  15,720,162 and 15,720,370) are in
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
