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
   graduating by taking its candidate pools also rests on an unproven
   consensus property and a checked gas bound (section 5.5). The Controller
   owner's configuration powers can still block graduation (section 7). If
   a launch can't graduate, every buyer refunds in full.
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
  block graduation by taking its candidate pools rests on section 5.5's
  ordering property (unproven; a deployment gate) and its gas bound. The
  Controller owner's configuration powers can still block it (section 7),
  and a launch that can't graduate refunds;
- the sale has no privileged migration signer;
- the owner has no power over funds.

## 3. What VinuSwap already provides (read live)

All values are read-only RPC observations on VinuChain (chain ID 207):
`eth_call` reads and simulations, storage, code and block reads, a gas
estimate, and the chain's rules (the evidence file lists every method). The
contract, storage, code and gas-estimate reads are pinned to block
**15,720,370** (2026-12-24 13:44:20 UTC), which the script's latest-block
read selected, against the contracts in
[`docs/deployments/vinuchain-207.json`](../deployments/vinuchain-207.json).
The chain-ID read takes no block, and `vc_getRules` returns the current
epoch's rules and isn't pinned to a block: it was read in the same run.
The script and its output are in
[`fair-launchpad-evidence.md`](fair-launchpad-evidence.md).
`rpc.vinuchain.org` isn't an archive node: replaying a call at the first
run's block, 15,716,285, returned `missing trie node`. The values this spec relies on
are configuration that only an owner transaction can change, so re-run the
script at `latest`. The script marks sampled ordinary state, such as the
Safe's nonce, a position and NPM's NFT supply, `[mutable]`: user activity
or Safe transactions change it, and it only shows that the read works. Earlier
runs at blocks 15,716,285, 15,716,879, 15,717,147 and 15,720,162 read the
same configuration values; the evidence file keeps only the run at block
15,720,370.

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
| VinuSafe internals | singleton (storage slot 0) `0x4C8E030234284C3A857cFA413b0D793aB8844429`; `getModulesPaginated(0x1, 10)` = no modules; guard slot = 0; fallback handler `0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850` | a module or guard would bypass or change the 2-of-3 rule |
| `vc_getRules` (current epoch, read with block 15,720,370) | `Blocks.MaxBlockGas` = **20,500,000**; `Economy.Gas.MaxEventGas` = **10,028,000**; `EventGas` = 28,000; `ParentGas` = 2,400; `ExtraDataGas` = 25; `BlockVotesBaseGas` = 1,024; `BlockVoteGas` = 512; `EpochVoteGas` = 1,536; `MisbehaviourProofGas` = 71,536; transaction cap 9,980,000, or **9,944,672** with the most block votes and an epoch vote; `Upgrades.Shanghai` = **true** (EIP-3860's initcode limit applies, section 4) | In [VinuChain/VinuChain](https://github.com/VinuChain/VinuChain) at `183d158`: the node enforces `MaxBlockGas` per block, dropping events past the limit (`gossip/c_block_callbacks.go`, `spillBlockEvents`). It counts each transaction's gas **limit**, not the gas used (`eventcheck/epochcheck/epoch_check.go`, `CalcGasPowerUsed`). An event may use at most `MaxEventGas`, including its own `EventGas`, so one transaction's gas limit can't exceed 10,000,000, minus the event's parent, extra-data, vote and proof gas (section 4: 9,944,672 with the most parents, extra data and votes) |
| Runtime size of a VinuSwap pool (VINU/WVC 10000) | **22,158 bytes**, so deploying one costs at least 22,158 × 200 = **4,431,600 gas** in code deposit alone | every pool's runtime has the same **length**. The bytes differ only in the immutables the constructor embeds (`factory`, `token0`, `token1`, `fee`, `tickSpacing`, …; `VinuSwapPool.sol:44–53`), which don't change the length. This is the lower bound section 5.5 uses |
| `eth_estimateGas` of `createStandardPool(factory, A, B, 10000, 2^96)` from a random address, three fresh pairs | 4,681,924 – 4,681,936 gas | corroborates the lower bound. An estimate can overstate the cost, so the bound rests on the code deposit |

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
  unconditional. That nobody can block graduation by taking its candidate
  pools also rests on section 5.5's ordering property, which is unproven,
  and its gas bound; the Controller owner's configuration powers can still
  block it (section 7).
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
`refund`) is `nonReentrant` and atomic: if any step reverts, the whole call
reverts and no accounting or state changes. `claim()` and `refund()` follow
strict checks-effects-interactions: they mark the buyer settled before
transferring. `commit` and `graduate` use guarded sequencing instead, under
`nonReentrant`. `commit` credits a commitment only after its WVC has arrived,
so a failed payment credits nothing. `graduate` makes its external calls
(token deployment, pool creation, the mint, the lock, the leftover
transfers, the proceeds payment to `proceedsRecipient`, the vesting) first
and sets `graduatedAt` last (section 5.3, step 8), so claims never open on a
partial graduation.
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
  `proceedsRecipient` with the proceeds (section 5.3, step 6). Launch
  tokens get the same approval reset. NPM always pulls them from the sale
  (`PeripheryPayments.sol:52–67`), so the tokens the mint took are the
  amount it returns, and the LP allocation it didn't take is burned to the
  dead address (section 5.3, step 6), not paid out.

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
  - `lpBeneficiary`: for a timed lock, the launch's immutable beneficiary,
    copied at `register`; for a permanent lock, `register` stores zero,
    whatever the launch was created with;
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
  3. sends the NFT to the record's `lpBeneficiary` with `transferFrom`, not
     `safeTransferFrom`, so a contract beneficiary without
     `onERC721Received` can't make release revert forever. After release the beneficiary may withdraw and burn the
  position, after which NPM's `positions(tokenId)` reverts
  `Invalid token ID`. That is why the vault's record is the history. A
  permanent lock has no release path.
- It never calls `approve` or `setApprovalForAll`, never implements ERC-1271
  `isValidSignature`, and has no other function that moves an NFT.

### 4.5 `LaunchVesting`

- `createLaunch` deploys it before the sale and the token exist. Its
  immutables are `launchFactory`, `launchId`, `beneficiary`, `cliff`, `duration`
  and `amount` (`= T`). It has no revoke and no owner.
- **Start.** `start(token)` can only be called by the launch's own sale
  (`msg.sender == launchFactory.saleOf(launchId)`), only once, and only during
  `graduate()`, after `LaunchSale` has transferred exactly `amount` of
  `token` to it. It requires `token.balanceOf(this) >= amount`, stores
  `token`, and sets `startTime = block.timestamp`. Before `start()`,
  `release()` reverts. If the launch fails, `start()` is never called, and
  no token ever exists.
- **Schedule.** `vested(t)` is:
  - `0` before `start()` (while no token is stored), so a launch that
    hasn't graduated, or has failed, reports nothing vested;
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
| `lpQuoteBps` | target share of the raise budgeted for the Launch LP (the LP quote `Q = R · lpQuoteBps / 10⁴`, rounded down; the pool receives `Q` less a small full-range remainder; section 5.3, steps 1 and 6) | 5,000–10,000 (50–100%) |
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
  tokens and `y` WVC has liquidity `√(x·y) / √((1 − a)(1 − b))` before
  integer rounding. The amounts a mint pays are rounded up and section 5.3's
  integer mint takes the smaller of the two per-token estimates from its
  budgets, so, applied to the amounts paid or to the budgets, this is an
  upper bound on the minted liquidity, where `a` and `b` are the ratios of
  the lower bound's `sqrtPriceX96` to `P`'s and of `P`'s to the upper
  bound's. Ticks ±887,200 are about 2^32 and 2^160, so across the price
  range above `a, b < 2^−39` and the liquidity is below
  `√(S·H) / (1 − 2^−38)`, still about 8.2 · 10^29, far below the spacing-200
  per-tick cap `maxLiquidityPerTick` (about 3.8 · 10^34). At the other
  extreme, take the smallest LP quote (0.1 WVC: `R = softCap` = 0.2 WVC at
  `lpQuoteBps` 5,000) together with the highest price (2,500, which in fact
  needs `H` = 10^9 WVC). Even then the LP gets at least 4 · 10^13 token-wei,
  so both amounts are above zero. This is a conservative bound; section 10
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
buyer's total commitment. The charges and token allocations below apply
only to a launch that graduates. A `Failed` launch, on either path
(`C < softCap` at `endTime`, or not graduated by `endTime + 7 days`
whatever `C` is), charges nothing and allocates no tokens: every buyer can
call `refund()` once for their full commitment `c`.

- `C < softCap` at `endTime`: the launch **fails** (above).
- `softCap ≤ C ≤ H`, once graduated: raised `R = C`. Each buyer is charged
  `c` and gets `tokens = floor(c · S / H)`.
- `C > H` (oversubscribed), once graduated: raised `R = H`. Everyone is
  filled at the same
  pro-rata ratio, so the timing of a commit doesn't matter:
  - tokens: `floor(c · S / C)`;
  - charged: `ceil(c · H / C)`;
  - refund: `c − charged`.

**Why this is solvent.** Tokens always round down, so `Σ tokens ≤ sold`
(section 5.3). The charge rounds up when oversubscribed, so `Σ charged ≥ R`
in every graduated launch. Graduation spends exactly `R`, so the WVC left in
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

In these steps, `launchFactory` is the `LaunchFactory` that deployed the
sale, and `vinuSwapFactory` is the live VinuSwapFactory (the `factory`
constructor argument in section 4.2).

`graduate()` runs in one transaction. If any step fails, the whole call
reverts, and anyone can call it again. A launch that reached the soft cap
becomes `Failed` only once the graduation window closes (one below it fails
at `endTime`, section 5.2), so funds can never be stuck.

0. **Checks.** The state is `Ended` with `C ≥ softCap`, before
   `endTime + 7 days`. `vinuSwapFactory.owner() == controller`,
   `Controller.defaultTickSpacing(vinuSwapFactory, 10000) == 200`, and
   `Controller.defaultFeeManager(vinuSwapFactory)` still equals the launch's
   snapshot (section 4.2). These are checked when `graduate()` runs, not
   watched in between. While either default differs from the snapshot,
   graduation reverts. If the Controller owner restores both within the
   window, graduation works again. If no graduation has succeeded when the
   window closes, the launch fails and refunds (section 7); a change after a
   successful graduation doesn't affect that launch.
1. **Amounts** (integer arithmetic, rounding down):
   - raised `R` (section 5.2);
   - LP quote `Q = R · lpQuoteBps / 10⁴`;
   - proceeds `R − Q`;
   - sold tokens `sold = R · S / H` (at least `Σ tokens` over all buyers);
   - LP tokens `L = Q · S / H`, which pairs with `Q` at `P`.
2. **Token.** Call `launchFactory.deployToken(launchId)` (sections 4.2
   and 5.5).
   The whole supply is minted to `LaunchSale`. Record `token` in
   `LaunchSale` at once.
3. **Pool.** Call
   `Controller.createStandardPool(vinuSwapFactory, token, WVC, 10000, sqrtPriceX96(P))`.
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

   The WVC the sale didn't pay into the mint, `Q − D`, where `D` is the
   decrease in the sale's WVC balance across the `mint` call (section 4.3),
   goes to `proceedsRecipient`, along with the proceeds `R − Q`. Two amounts
   are distinct here. The pool's shortfall, `Q` minus the WVC the pool
   receives, is only the full-range edge effect plus rounding, because the
   pool is new and at exactly `P`: less than `Q · 2⁻³¹` plus 2 wei. The payout
   remainder `Q − D` equals that shortfall when the sale pays the mint. When
   NPM pays the WVC side from its own native balance, `D = 0` and the
   remainder is all of `Q`, while the pool's receipt is unchanged. Nobody can
   make the sale pay more than `Q` into the pool.
7. **Vesting.** If `T > 0`, transfer `T` to `LaunchVesting`, then call its
   `start(token)` (section 4.5).
8. **Finish.** Record the `tokenId` and the graduation time (public getters
   `token()`, `pool()`, `lpTokenId()` and `graduatedAt()`). `graduatedAt` is
   set last, and `claim()` requires it to be set. So claims open only after
   the lock, the leftovers, the proceeds payment and the vesting have all
   succeeded.
   Emit `Graduated(launchId, token, pool, tokenId, liquidity, unlockTime, sqrtPriceX96)`.
   Claims open in the same block.

### 5.4 Anti-sniper rules (summary)

| Rule | How it is enforced |
|---|---|
| Being first in the sale gives no advantage | Fixed price `P` with pro-rata fills when oversubscribed (section 5.2) |
| The rules are public before anyone buys | `startTime` ≥ creation + 1 hour, and every parameter is immutable from `createLaunch` |
| No secondary market before graduation | The token doesn't exist until graduation. Buyers hold claims, not tokens, so nobody can sell, transfer or LP it early |
| Graduation's pool is never one someone created or seeded early | Graduation only uses a candidate with no pool and creates that pool itself, so the Launch LP always goes into a new, empty pool (unconditional). Blocking an otherwise valid, included graduation attempt by exhausting its candidates would need a pool at every candidate: given the checked gas bound, one block can't hold enough pool creations, and doing it across blocks needs the ordering property to fail, which is a deployment gate (section 5.5). The Controller owner's configuration powers can block graduation another way (section 7) |
| No thin-liquidity window at launch | Graduation deploys the token, creates the pool, mints the Launch LP and locks it in one transaction |
| The pool opens at exactly the sale price | The pool is always new, created at `P` with only the Launch LP in it (section 5.3) |
| No hidden trading rules | The token has no taxes, limits or blacklist (section 4.1) |

**Residual risk.** The first trades after graduation are an ordinary AMM race,
the same as after a LaunchLab migration or a CCA pool seeding. The spec limits
it: the pool opens at exactly `P`, with locked full-range liquidity from an LP
quote whose target is 50–100% of the raise (`lpQuoteBps`), subject to section
5.3's rounding (steps 1 and 6), so the pool can receive slightly less than
that share: under `Q · 2⁻³¹` plus 2 wei below `Q`. F-LAUNCH shows how
oversubscribed the sale was before the pool opens.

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
retry in a later block, with five new candidates, but nothing guarantees
that anyone does so in every block. The argument above is per block: in a
block that includes an otherwise valid graduation attempt, at least one of
that block's candidates has no pool. That is candidate availability, and it
assumes two things: the ordering property, and the gas bound above (one
block can't hold five pool creations), which section 6's preflight checks
before deployment. It doesn't make anyone send an attempt, and it doesn't
get an attempt included in a block: inclusion is ordinary transaction
inclusion. So graduation needs one included attempt before
`endTime + 7 days`. To stop one otherwise valid, included attempt by
exhausting candidates, an attacker must take all five of that block's
candidates. To prevent graduation for the whole window by candidate
exhaustion alone, they must do that in every block that includes such an
attempt. Either needs a change to the chain's rules, or a failure of the
ordering property.
Candidate exhaustion isn't the only way graduation can fail: the Controller
owner's configuration powers can make every attempt invalid (section 7). In
every case, the outcome is liveness only: if no attempt has succeeded by
`endTime + 7 days`,
including when nobody called `graduate()` at all, the launch is `Failed`,
and every buyer refunds in full. Pausing the factory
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
| 2a | anyone | Run the acceptance-file validation script. It doesn't trust the file: it rebuilds the transaction from independent inputs, with `to` = the `LaunchFactory` address from step 1's deployment receipt, `value` 0, operation `CALL`, all gas and refund fields 0, and `data` = exactly `0x79ba5097` (`acceptOwnership()`, no arguments). It computes VinuSafe's `getTransactionHash(…)` at the **current** `nonce()`, and rejects the file if any transaction field it supplies (`to`, `value`, `data`, `operation`, `safeTxGas`, `baseGas`, `gasPrice`, `gasToken`, `refundReceiver`, `nonce`) differs from the rebuilt transaction, if a field is missing, or if its hash differs from the rebuilt hash or from the hash recomputed from the file's own fields. Each signing owner checks that hash on their signer's screen. Then an `eth_call` of `acceptOwnership()` **from VinuSafe** must succeed | passes, or stop |
| 2b | VinuSafe | Execute `acceptOwnership()` from the acceptance file, as its own Safe transaction: owner 1 `approveHash`, owner 2 executes | receipt has `ExecutionSuccess`; `owner() == VinuSafe`; `pendingOwner() == 0`; `paused() == true`; no `LaunchCreated` event exists |
| 3a | anyone | Run the unpause-file validation script: the same independent rebuild and check, with `data` = exactly `0x3f4ba83a` (`unpause()`), at the new nonce. Then an `eth_call` of `unpause()` from VinuSafe must succeed. This is only possible after step 2b. Repeat step 0's VinuSwap and chain reads | passes, or stop |
| 3b | VinuSafe | Execute `unpause()` from the unpause file, as a second, separate Safe transaction (no MultiSend batching) | receipt has `ExecutionSuccess`; `paused() == false` |
| 3c | agents | Record the `LaunchFactory` and its `LaunchLpVault` in `docs/deployments/vinuchain-207.json`, merged to this repository's `main` before any registry entry, then, if F-LAUNCH (FE#147) is already in production, a production frontend redeploy so the build compiles it in. F-LAUNCH ships after Lists#119 and #50 (its GitHub dependencies), so for the first factory it isn't in production yet and its first production build reads the record instead; this step never waits for F-LAUNCH. Entries are append-only: a replaced factory keeps its entry (every frontend build compiles in every factory ever recorded, section 8, P3) | the recorded addresses equal step 1's deployment receipt (`LaunchFactory`) and its `vault()` read; the record's tests pass on `main`; when F-LAUNCH is in production, the production frontend build made after the merge lists the factory |
| 4 | agents | Source verification (#50) and registry entry (Lists#119), only for a factory already recorded in step 3c | as those tickets define |

BE#32 delivers both Safe transaction files and their validation scripts.
Each file is parameterised by the deployed address. It gives all ten Safe
transaction fields (`to`, `value`, the calldata, `operation`, `safeTxGas`,
`baseGas`, `gasPrice`, `gasToken`, `refundReceiver` and a concrete
`nonce`), the nonce rule (the `nonce` must equal VinuSafe's `nonce()` when
the file is validated; if that has moved, the file is regenerated) and the
expected Safe transaction hash. The scripts' tests reject: each field,
the nonce included, tampered in turn, once with the file's hash left
unchanged and once with it recomputed to match; every field correct but
the hash altered; each field omitted in turn; and a complete file once
VinuSafe's nonce has advanced past it. Each untampered file (acceptance at
step 2a, unpause at step 3a) is accepted at its own step and current nonce.
The rehearsal runs exactly this sequence on a chain-207 fork: it impersonates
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
| Controller owner | `createPool(…)` with any parameters | can't make graduation use a pool it created: graduation only uses a candidate with no pool and creates that pool itself (unconditional). Given the checked gas bound, it can't take all five of a block's candidates within that block, because it is subject to the same one-block limit as anyone. That pools it creates in earlier blocks can't take a later attempt's candidates holds only if section 5.5's ordering property does (unproven; a deployment gate). If it fails, the effect is liveness only: if no attempt succeeds by `endTime + 7 days`, the launch fails and buyers refund (T21). This covers only taking candidates: the owner's configuration powers in the rows above can block graduation regardless |

## 8. Launch-token page and swap policy

This section states what VinuSwap-Frontend must show for a launch token, its
pool and its sale, and how fresh the policy behind it must be. It says what
must hold, not how the site is built or deployed: F-LAUNCH
([VinuSwap-Frontend#147](https://github.com/VinuChain/VinuSwap-Frontend/issues/147))
implements it, and section 10 lists one test per requirement (P1–P14).
**F-LOCKS'** ([#132](https://github.com/VinuChain/VinuSwap-Frontend/issues/132))
rules for verified, unknown, blacklisted and nonexistent tokens outside the
launchpad **don't change**, including when a launch read fails (8.6).

### 8.1 Today

At VinuSwap-Frontend `main` `c6ec884` (unchanged at `e905229`):

- the token page, `src/pages/tokens/[address].tsx:183–251`, returns 404 for
  an invalid address, scans the whitelisted pools (`getPools(true, coins)`,
  line 202), returns **503 `no-store`** if the scan fails and **404** if no
  whitelisted pool contains the token, and otherwise serves the page with
  `public, s-maxage=60, stale-while-revalidate=300` (lines 243–246);
- the pool page, `src/pages/pools/[pool].tsx:243–291`, uses the same scan
  (line 264): 503 `no-store` if it fails (lines 267–268), 404 for any pool
  outside it (line 274);
- the verified list reaches the browser through `/api/tokens`, which sends
  `public, s-maxage=300, stale-while-revalidate=3600`
  (`src/pages/api/tokens.ts:61–62`), so a response can be over an hour old;
  the blacklist is compiled into the build (`src/common/coinInfo.ts:14`).

F-LOCKS whitelists only pools whose two tokens are both verified, so today
an unverified launch token's token page and pool page are 404s. Once it is
verified, its pool with WVC enters F-LOCKS' scan like any other.

### 8.2 Policy and eligibility

The registry, `@vinu/registry` on the Lists repository's `main`, is the
policy: the verified list, the blacklist and the `LaunchFactory` list
(Lists#119), read together from one registry revision.

- **P1. The factory list is append-only.** A replacement factory is added;
  no entry is ever removed, so earlier launch tokens keep their status.
- **P2. What a launch token is.** A token is a launch token when
  `launchOf(token)` on any factory in the effective factory list (P3)
  returns a launch. The address can come from a URL, a paste or a link,
  but whether it is a launch token comes only from `launchOf`, read live
  over RPC from the audited contracts, never from a token list, the
  indexer or user input. A launch
  token exists only after graduation (section 5.3), so it always has code
  and a pool. Its pool is `LaunchSale.pool()`, not the whitelist, and its
  status comes from `LaunchSale` reads. A launch that hasn't graduated has
  no token address and appears only on its sale page (8.4).
- **P3. The effective factory list** is the union of the current registry
  revision's list, the factories compiled into the build (every
  `LaunchFactory` in this repository's `docs/deployments/vinuchain-207.json`,
  section 6 step 3c), and every factory list the frontend has already
  received: on each server instance, every list from that instance's
  successful policy reads; in the swap ticket, every list received in the
  tab, kept in `sessionStorage` under `launch-factories:207`, or in memory
  for the page when storage is unavailable. A factory once received stays
  classified even when later revisions omit it (P4 still decides
  `commit`). Retention is per instance: a cold instance starts from the
  compiled-in list and the current revision, so during a registry outage it
  can miss a factory another instance served (T17). Because of P1, a stale
  list can only miss a newer factory, never wrongly include one. It is used
  for classification on every surface. If it is empty, no launch read is
  made and every token follows F-LOCKS.
- **P4. Only the current revision authorises new funds.** `commit` needs the
  factory in the factory list of the server's own successful registry
  read, at most 60 s old (never a copy kept after a failed read), and
  never only in the compiled-in or previously received lists. Those
  lists still serve the sale page, `graduate()`, `claim()`, `refund()` and
  classification, which send no new funds.

### 8.3 Precedence and statuses

- **P5. Precedence**, evaluated on every request, highest first; the first
  rule that matches decides:
  1. **Nonexistent**: not an address, or no code → 404 (F-LOCKS).
  2. **Blacklisted**: in the blacklist → F-LOCKS' blacklisted behaviour,
     launch token or not, with nothing launch-specific added. A known launch
     token counts as blacklisted if the compiled-in or the current blacklist
     has it, or it is in the carried-over set of P14 (blacklisted in the
     newest revision served from a registry history since abandoned, or
     carried over from an earlier such reset) and no operator has cleared
     it since, so F-LOCKS' own blacklisting is never undone; every other
     token uses F-LOCKS' own blacklist source, unchanged.
  3. **Not a launch token** (P2) → F-LOCKS' verified, unknown and whitelisted
     rules, **unchanged**, with no launch section, including its 404 for a
     token with no whitelisted pool.
  4. **Launch token, verified in the registry** → the F-LOCKS verified page,
     plus a "Launched on VinuSwap" section with the lock, vesting and sale
     rules.
  5. **Launch token, unverified** → the first row below.

| Status (rule) | HTTP | `robots` | Sitemap | Cache-Control | Page content | Swap selection (picker and import) |
|---|---|---|---|---|---|---|
| Launch token, unverified (5) | 200 | `noindex` | excluded | today's token-page value | The symbol, labelled **"Unverified launch token"**, next to the address. The launch status. The Launch LP lock (8.5). Team vesting: amount, cliff, end and released so far, and the team's share of the supply that isn't burned (section 5.1); when `T = 0`, "No team allocation", and no vesting reads. The sale rules: price, raised, oversubscription ratio, start and end. The pool link (8.5). Inherited powers (section 7). A **collision warning** if the symbol matches a verified registry symbol ("This is not the verified USDT"). JSON-LD and meta as on the verified page | Not in the default token list, and not found by name or symbol search. It appears only when the trader pastes its exact address, or arrives preselected through the token page's swap link or URL parameters. Before the **first quote is requested**, the picker or ticket shows the launch status and a pre-buy warning (lock, vesting, sale rules, any collision warning), and fetches no quote until the trader acknowledges it. The acknowledgement is kept in `sessionStorage` under `launch-ack:207:<token, lowercase>`, with the lock state it was given for (`LOCKED`, `EXPIRED` meaning `now ≥ unlockTime` but not released, or `RELEASED`) and `unlockTime`. It lasts until the tab closes. Only unverified launch tokens need it |
| Launch token, verified (4) | as F-LOCKS verified | as F-LOCKS | as F-LOCKS | as F-LOCKS | F-LOCKS verified page plus the launch section | Normal selection, as F-LOCKS verified |
| Blacklisted, launch or not (2) | as F-LOCKS blacklisted | `noindex` | excluded | as F-LOCKS | F-LOCKS blacklisted page only | F-LOCKS blacklisted behaviour |
| Not a launch token (3) | F-LOCKS, unchanged | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS | F-LOCKS, including today's import warning |

- **P6. Swap route.** The same rules apply on every way a token can enter the
  swap ticket: the picker, import-by-address, URL parameters, and the token
  or pool page's swap link. Every launch token in a candidate route,
  endpoint or intermediate and through any of its pools, passes the same
  checks (status, P12, P13) before the route is quoted and again before
  signing; a candidate that fails is excluded. An intermediate launch token
  must also be verified and not blacklisted, with its launch lookup
  succeeding: one that is unverified or whose lookup fails excludes the
  candidate, and no acknowledgement is asked for it (the launch warning and
  acknowledgement are only for a selected token). A launch pool is never an
  intermediate hop in a route unless F-LOCKS whitelists it, and F-LOCKS'
  pool-address blacklist applies throughout. The pre-buy warning reads live
  from the audited contracts, not from the indexer.

### 8.4 Sale page

- **P7. One sale page per launch**, before and after graduation, keyed by
  **factory address and launch ID** together (each factory numbers its own
  launches). The factory comes from the URL, so it is checked first:
  - not in the effective factory list after a successful registry read →
    **404**; not in it when the registry read failed → **503 `no-store`**;
  - a launch ID with no sale (`saleOf(launchId)` is zero) → **404**;
  - in the effective list but not in the current revision's own list, or
    the registry read failed → **200 `no-store`** with `commit` withheld
    (P4); `graduate()`, `claim()` and `refund()` stay offered on the same
    conditions as the sale-state table below: the matching sale state, and
    for `claim()` and `refund()` a buyer who hasn't settled;
  - any sale read fails → **503 `no-store`**, with no commit button.

  The commit flow repeats the factory check against a fresh registry read
  and re-reads the launch's state right before it asks the wallet to sign,
  and it sends WVC only to `saleOf(launchId)` of a factory that passes P4.

| Sale state (section 5.2) | HTTP | `robots`, sitemap | Cache-Control | Label | Action offered |
|---|---|---|---|---|---|
| Created | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | none; the start time is shown |
| Open | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | `commit`, after the pre-commit acknowledgement |
| Graduation window | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | `graduate()` |
| Failed | 200 | `noindex`, excluded | `no-store` | "Unverified launch" | `refund()`, for a buyer with an unsettled commitment; gone once they have refunded |
| Graduated | 200 | `noindex`, excluded | `no-store` | the token's precedence rule: rule 4's verified label, rule 2's blacklisted label, or rule 5's "Unverified launch token" | `claim()`, for a buyer with something to claim. A link to the token page and the swap, except when the token is blacklisted. `claim()` stays reachable for a blacklisted token |

Before `commit` is offered, the page shows: the label **"Unverified launch"**
(a launch has no token address before graduation, so it can't be verified); a
collision warning if the planned symbol matches a verified registry symbol;
the sale rules (price, hard and soft cap, window, amount raised and
oversubscription ratio); the target share of the raise budgeted for the Launch
LP (`lpQuoteBps`), with the LP quote budget `Q` (rounded down) and the base
proceeds `R − Q` both if the sale fills and if it raises only `softCap`; a
note that the pool receives at most `Q`, short of it by under `Q · 2⁻³¹` plus
2 wei, while the sale itself pays `D`, which is less when NPM funds part of
the mint from its own balance; and a note that `proceedsRecipient` also
receives the WVC the sale didn't pay into the mint (`Q − D`, section 5.3, step
6), so it receives `R − D` in all; the planned Launch LP lock (permanent, or
the timed duration and `lpBeneficiary`) and vesting (amount, cliff, duration);
the team's share of the supply that isn't burned, both if the sale fills and
if it raises only `softCap` (section 5.1); and the inherited powers (section
7), including that graduation of this launch reverts while the Controller's
default tick spacing for fee 10000 isn't 200, while its default fee manager
differs from this launch's snapshot, or while the VinuSwapFactory isn't owned
by the Controller, and that if no graduation has succeeded by
`endTime + 7 days`, the launch fails and buyers refund. The buyer acknowledges
a pre-commit warning before the first `commit`, stored under
`launch-sale-ack:207:<factory, lowercase>:<launchId>`.

### 8.5 Launch pool page and lock display

- **P8. Launch pool page.** `/pools/<pool>` is served for a pool outside the
  whitelist only when one of its tokens is a launch token (rule 4 or 5) and
  the pool equals that launch's `LaunchSale.pool()`. Other pools of a launch
  token follow F-LOCKS. A launch pool page has HTTP 200 and the usual pool
  content, the launch token's label and Launch LP lock section, and the same
  `robots`, sitemap and Cache-Control as the launch token's row. F-LOCKS'
  pool-address blacklist (`poolBlacklist`, `src/config.ts:251–254`, applied
  in `src/common/dynamicPools.ts:86`) is checked first, needs no launch read
  and always wins: a listed launch pool gets F-LOCKS' 404, even when both
  tokens are verified or a launch read fails, the swap route never uses it,
  and the token page shows no link to it. If either token is blacklisted,
  F-LOCKS' blacklisted behaviour applies.
- **P9. Lock display.** Read `LaunchLpVault.recordOf(lpTokenIdOf(launch))`
  first; it is a permanent record (section 4.4).
  - **Not released, lock running:** read `NPM.positions(tokenId)` (liquidity,
    and `lockedUntil` as the 11th field) and show the amount and
    `unlockTime`, or "permanent". A failed read follows P11, never "no
    lock".
  - **Expired, not released** (`now ≥ unlockTime`): show the current
    liquidity and "Lock expired on `<unlockTime>`; anyone can now release
    the position to `<lpBeneficiary>`", with a warning that the liquidity
    can be withdrawn once it's released.
  - **Released:** don't read `positions()` (a burned NFT reverts `Invalid
    token ID`). Show from the record: "`<liquidityAtLock>` liquidity was
    locked by the launchpad until `<unlockTime>`. The lock expired, and the
    position was released to `<lpBeneficiary>` on `<releasedAt>`", with a
    warning that the launchpad no longer holds or locks this liquidity.
    Don't claim it is unlocked now: its new holder may have locked it again.

### 8.6 Failure: fail closed

- **P10. Unknown launch status leaves F-LOCKS unchanged.** When `launchOf`
  can't be read on any factory that might return a launch (no factory
  returned one and at least one read failed), the token page and pool page
  give exactly F-LOCKS' output with nothing launch-specific (the server
  keeps no earlier result, so this holds even while a tab holds a positive
  one), and so does the swap ticket unless it holds an earlier positive
  result. F-LOCKS decides from
  its own sources, which can be older than the current policy (`/api/tokens`
  can be over an hour old), so a launch token that lost its verified status
  or was blacklisted since then can still show as verified there until the
  lookup succeeds, plus up to 360 s for a token or pool page cached
  meanwhile (P14): a disclosed residual (T17), whose fix, if any, is a
  question in [VinuSwap-Frontend #229](https://github.com/VinuChain/VinuSwap-Frontend/issues/229). Only
  when every factory answers "no launch" is the token not a launch token. A
  positive result from any factory decides at once, and is permanent: the
  factory never clears `launchOf`, so the ticket keeps it under
  `launch-known:207:<factory, lowercase>:<token, lowercase>` until the tab
  closes, and a later failure then follows P11, never F-LOCKS' output. When
  `sessionStorage` is unavailable (it can throw `SecurityError`), positive
  results, acknowledgements and the factory union are kept in memory only,
  so a reload needs a fresh acknowledgement.
- **P11. A launch token's own reads fail** (a `LaunchSale`, vault,
  `LaunchVesting` when `T > 0`, or unreleased `positions()` read, after a
  positive `launchOf`):
  - unverified launch token: its token page and launch pool page return
    **503 `no-store`**, never a 404 or a page without its warning;
  - verified launch token: F-LOCKS' pages without the launch section, with
    `Cache-Control: no-store`, or **503 `no-store`** if F-LOCKS' scan
    doesn't yet contain the token or pool, never a 404;
  - `LaunchSale.pool()` unreadable: `/pools/<pool>` returns **503
    `no-store`** for any non-whitelisted pool containing the launch token;
  - swap ticket: for an unverified launch token, no quote; an existing quote
    is discarded and no wallet prompt is shown until the reads succeed again
    and the acknowledgement still matches, including when a repeat lookup
    fails after a positive; a verified selected one continues normally,
    while a verified intermediate whose repeat lookup fails excludes its
    candidate (P6, section 8.8); an intermediate's sale, vault, vesting and
    `positions()` reads aren't made, so their failure doesn't affect it.
- **P12. A failed or too-old policy read never favours a launch token.**
  "Failed" means no valid response, or one whose policy is more than 60 s
  old (P13). Then, for a known launch token: the token page and launch pool
  page return **503 `no-store`**; a graduated sale page stays up with
  `claim()` reachable, shows "status couldn't be checked" in place of the
  label and offers no swap link; the swap ticket fetches no quote, submits
  nothing for signing, says the status couldn't be checked, and retries; and
  `commit` is withheld. A token already on the compiled-in blacklist, or in
  P14's carried-over set, gets the blacklisted behaviour without waiting. If the policy read fails, the ticket
  runs the launch lookup against its effective factory list, and a launch
  token found that way is treated as above. Tokens outside the launchpad keep
  F-LOCKS' sources and output.

### 8.7 Freshness and change

- **P13. Policy is read on the server at request time and is at most 60 s
  old when used.** A policy's age counts from when the server sent the
  registry request that established its revision. That request bypasses
  every cache (CDN, host and framework); a response that may come from a
  cache, or whose freshness can't be shown, is a failed read. Content
  fetched at a fixed revision may be cached. Every launch-specific decision
  uses policy at most 60 s old by that measure: page generation, and the
  policy the swap ticket checks right before every quote request, every
  wallet prompt for a swap and every `commit` prompt. The ticket bounds the
  age from above: the response's age when served, plus the time since the
  ticket sent its request, on a measure that a client clock change can't
  shorten and that includes time asleep and time spent on later lookups.
  If it can't establish that, for example after the page resumes, it reads
  the policy again. The blacklist is served at runtime, not only compiled
  in. The policy response is never stored by a CDN or the browser
  (`no-store`); `/api/tokens`, which can be over an hour old, can't carry
  it.
- **P14. Maximum exposure after a status change.** Once a registry revision
  that blacklists a launch token, or removes its verified status, is
  readable from the registry, each surface meets its bound while its own
  condition holds; otherwise P10's residual applies:
  - the swap ticket, while its launch lookup succeeds or it holds a
    positive result, requests no quote and submits no signature on the old
    status more than **60 s** later;
  - the token page and launch pool page, while the server's own launch
    lookup succeeds (the server keeps no positive result, so a failed lookup
    gives P10's output even while a tab holds one), reflect it within
    **420 s**:
    generated from policy at most 60 s old, then served for `s-maxage=60`
    and stale for up to 300 s more; every regeneration reads fresh policy;
  - a graduated sale page, which is `no-store`, reflects it on every load,
    from policy at most 60 s old, with P12's output when the read fails.

  The registry must publish `main` fast-forward only (Lists#119). For each
  read, the frontend compares the revision with the newest one it has
  served: the same revision or a proved descendant is served; an ancestor,
  or a revision whose relation can't be established, is never served as
  current and counts as a failed read, so the held policy's age limit and
  P12 apply while it retries; a diverged history is never served, and
  launch-token quotes, signatures and `commit` are withheld (P12) and an
  operator alerted. Only an operator's explicit acceptance of a new history
  moves the baseline, and the frontend must then keep every factory it
  already knew (P1, P3) and keep treating as blacklisted the carried-over
  set (P5, rule 2): every launch token blacklisted in the newest revision
  it served from the abandoned history, plus any carried over from earlier
  resets and not yet cleared, until an operator explicitly clears that
  token; its absence from the new history doesn't clear it, and a token
  that was blacklisted only in earlier revisions of that history, and
  wasn't already carried over from an earlier reset, isn't carried over.
  How this is enforced is tracked in
  [VinuSwap-Frontend #229](https://github.com/VinuChain/VinuSwap-Frontend/issues/229).

  A signature already in the wallet when the change lands can't be recalled
  (T17).

Every deployment that can answer a public request must meet P1–P14. The
preferred design needs no removal of old deployments: policy and launch
status are read on the server at request time (P13), so an older F-LAUNCH
deployment reads the same current policy as the newest one and holds no
stale answer; deployments built before F-LAUNCH don't know launch tokens, so
they give an unverified launch token's token and pool pages F-LOCKS' 404 and
treat it as an unknown token; and only the current production deployment is
reachable at the public domains, every other one only at its own URLs behind
Vercel Deployment Protection. **Gap.** That design leaves four cases it
can't close by itself: (1) a pre-F-LAUNCH build has only its compiled-in
blacklist and takes its verified list from `/api/tokens`, which can be over
an hour old: before that list refreshes, a launch token verified and then
blacklisted can still look verified there; after it refreshes (blacklisting
also removes the token from the verified list, section 12), the token is
unknown there and can still be imported with F-LOCKS' warning, with no time
limit; (2) an F-LAUNCH build later found to apply this policy wrongly stays
reachable at its own URLs to whoever Deployment Protection admits, and
either kind of build serves the public again if production is rolled back
to it; (3) P14's history check needs state shared across server instances;
(4) a tab keeps running the bundle it loaded: one opened on a pre-F-LAUNCH
build, or on a build with wrong policy code, behaves as in (1) or (2) until
it reloads, whatever production serves meanwhile. So all public traffic
goes to the current deployment (no rolling release or split traffic),
production is never promoted or rolled back to a build older than the
latest one that changes this policy's behaviour, and Deployment Protection
stays on, with no public exception, for every other deployment. How those
rules are enforced, what can be guaranteed for tabs already open, and
whether any release, removal or recovery mechanism is still needed, is
tracked in [VinuSwap-Frontend #229](https://github.com/VinuChain/VinuSwap-Frontend/issues/229), which blocks F-LAUNCH (#147).

### 8.8 What the swap ticket checks

For every selected token and every intermediate token in a candidate route,
the ticket refreshes its factory list from the policy response and repeats
the launch lookup; for every launch token it also checks the blacklist and
the verified status, and for an unverified selected one its lock state (an
unverified intermediate excludes the candidate, P6). It does this before
every quote request and again right before it asks the wallet to sign.

The changes below describe a selected token. If an intermediate launch token
becomes unverified or blacklisted, is newly found to be a launch token and
isn't verified, or any read the ticket makes for it fails (the policy read,
P12, or the repeat launch lookup, even when it is verified; its lock,
vesting and sale reads aren't needed, because nothing from them is shown or
acknowledged), the quote using it is dropped and that candidate excluded
(P6), with no warning or acknowledgement, and a fresh quote is requested
through another eligible route if one exists. P11's normal continuation for
a verified launch token whose launch reads fail applies only to a selected
token. On a change to a selected token:

- **became a launch token** since the quote (for example, its factory was
  just listed): the quote is dropped; an unverified one shows the launch
  warning and fetches nothing until the trader acknowledges it;
- **blacklisted:** blocked, and nothing can be submitted;
- **lost its verified status:** treated as unverified from then on; the
  warning is shown, and nothing is submitted until the trader acknowledges
  it;
- **gained verified status:** no acknowledgement is needed;
- **lock state differs** from the acknowledged one (unverified tokens): the
  quote is dropped, the warning shown again, and nothing fetched until the
  trader acknowledges again;
- **a read fails:** a failed policy read follows P12 and a failed launch
  read follows P10 or P11. The quote is discarded and no wallet prompt is
  shown for a known launch token when the policy read fails (P12), and for
  an unverified launch token when one of its launch reads fails (P11). A
  verified selected launch token whose launch reads fail continues normally
  (P11), and a token with no positive launch result keeps F-LOCKS' behaviour
  (P10), so a failed read never blocks a swap whose route has no known
  launch token.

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
| T5 | The launch pool is created early: at a bad price, with edge ticks filled to `maxLiquidityPerTick`, with many tiny ticks, or with liquidity just above `P` | Graduation only uses a candidate with no pool, and creates it itself at `P` (safety, unconditional). The candidates depend on the previous block's hash, and one block can take at most four of the five (liveness against candidate exhaustion, given the ordering property and the checked gas bound, section 5.5; the Controller owner's configuration powers are a separate way to block graduation, section 7) | **synthetic fork tests**, both token orders, with the fork's block gas limit raised so the setup fits: pools created for candidates 0–3 (by `createStandardPool` and by the owner's `createPool`), then graduation picks candidate 4 and mints at exactly `P`; all five taken makes `graduate()` revert, and a later block succeeds. **Production-limit checks**: the live pool runtime × 200 × 5 > `MaxBlockGas`, and `graduate()`'s measured gas limit fits beside at most three pool creations in a 20,500,000 block |
| T6 | The Controller's defaults change between `createLaunch` and graduation | Graduation requires the snapshot values when it runs, and reverts otherwise; refunds if no graduation has succeeded when the window closes (section 7) | each default changed to zero and to another valid value, then graduation reverts, then refunds work after the window; each default changed and then restored within the window, then graduation succeeds; two launches created on opposite sides of a fee-manager change, where only the later one can graduate, then the original manager restored within the earlier launch's window, after which the earlier one graduates too; a default changed after a launch has graduated leaves that launch `Graduated`, with claims open |
| T7 | Standard pools are switched off, so graduation can't happen | Fail and refund after `endTime + 7 days` | defaults zeroed, then `Failed`, then `refund()` returns every commitment |
| T8 | The launchpad owner's key is compromised | The owner can only pause new launches and hand over ownership | ownership grants no extra authority over funds: the same caller, in fixtures that differ only in who owns the factory, gets the same effect on funds from every public function, with independent roles (buyer, fee recipient, beneficiary) held fixed, including fee-recipient rotation, buyer claims and refunds, and permissionless graduation, fee collection and release, which pay only their prescribed recipients; the pause leaves existing launches working |
| T9 | Fee-manager or Controller owner abuse on a launch pool | Inherited trust, disclosed (section 7) and shown on the pool page (F-TRUST #129, F-LAUNCH) | F-LAUNCH shows these values, including the factory owner's `setFeeProtocol` and `collectProtocol` powers on graduated launch pools; a BE#32 fork test where, after `transferFactoryOwnership`, the new owner sets the protocol fee and collects accrued protocol fees to an address it chooses, while the Launch LP's liquidity and already-accrued LP fees stay untouched, and later swaps credit LPs the fee minus the protocol share |
| T10 | The vault's NFT is approved or `permit`ted away | The vault never approves anyone and has no ERC-1271 | `permit` for a vault-held NFT, with any signature, is rejected (it reverts: either inside the missing `isValidSignature` call or on `Unauthorized`) and `getApproved(tokenId)` stays zero; the vault has no approve path |
| T11 | Someone impersonates a verified token, before or after graduation | ASCII-only names; on the sale page and the token page, an "unverified" label, `noindex`, no sitemap entry, the collision warning, and a warning acknowledged before the first commit or quote | F-LAUNCH SSR, sale-page and selection tests (section 8) |
| T12 | Reentrancy through a token or a callback | Plain ERC-20, WVC only, `nonReentrant` on every entry point; strict checks-effects-interactions in `claim` and `refund`, and guarded, atomic sequencing in `commit` and `graduate` (section 4.3); `LaunchSale` has no pool callback | reentrancy attempts through `commit`, `graduate`, `claim` and `refund` revert; a `commit` whose WVC payment fails (wrap or `transferFrom`), and a `graduate()` made to revert at each external step (token deployment, pool creation, mint, lock, leftover transfers, the proceeds payment to `proceedsRecipient`, vesting), leave every commitment, total, settlement flag, balance and `graduatedAt` unchanged; calling a pool-callback selector on `LaunchSale` reverts |
| T13 | Donations or a forced balance skew the accounting | Internal accounting only | sending tokens or WVC to the sale doesn't change graduation or claims |
| T14 | Rounding drains or locks funds | Tokens round down; the oversubscribed charge rounds up; graduation spends exactly `R`; a buyer loses under 2,501 wei (section 5.2) | fuzz test: Σ payouts ≤ Σ commits; every unsettled buyer can settle exactly once in the terminal state (section 10's solvency invariant); an oversubscribed fixture (both totals at least `H`) where many buyers at the 0.001 WVC minimum, each plus a one-wei perturbation, don't change `R = H` or what graduation spends; an undersubscribed fixture where the same perturbations move `R = C` by exactly the wei added, and graduation spends exactly that `R`; a commit one wei below the minimum is rejected. The allocation arithmetic is also fuzzed alone, down to one-wei commitments |
| T15 | Graduation is griefed, runs out of gas, or funds are stuck forever | Graduation is permissionless and retryable; it uses at most 9,000,000 gas; the 7-day window, then `Failed` | no state lets funds stay unclaimable forever; `graduate()` gas at the costliest corner ≤ 9,000,000 |
| T16 | The deploy or handover goes wrong (wrong Safe, an early launch, the deployer unpausing) | The constructor makes VinuSafe the pending owner and leaves no owner; deployed paused; preflight reads, Safe hash validation | the deployer can't call `unpause`, `pause` or `transferOwnership`; fork rehearsal (BE#32) with the real Safe owners impersonated; then BE#49's reads |
| T17 | The token page or swap ticket shows a launch token without its warning, or with a stale status | Section 8, P10–P14: a failed launch lookup with no positive result held on that surface (the server holds none; the ticket may) gives F-LOCKS' output with nothing launch-specific (P10); a known launch token's failed reads follow P11 (an unverified one's pages return 503 and its quote is discarded; a verified one gets F-LOCKS' pages without the launch section, or 503 if F-LOCKS' scan doesn't contain it; in the ticket, a verified selected one proceeds, and a failed repeat lookup on an intermediate excludes its candidate); a failed or more than 60 s old policy read (age counted from the uncached registry request, through transit and sleep) gives 503 on a known launch token's token and launch pool pages, unless a blacklist decides first (F-LOCKS' blacklisted output for a token on the compiled-in blacklist or in P14's carried-over set, P5 and P12, or the pool-address blacklist's 404, P8), and withholds quotes and signatures on any route containing a known launch token (P12), and separately withholds `commit` on every open sale, which has no token yet (P4, P7, P12); a known launch token's status change reaches the ticket within 60 s and cached pages within 420 s; an ancestor or diverged registry revision is never served as current. Residuals, disclosed: (1) when `launchOf` fails on the server, which keeps no positive result, an unverified launch token's token and pool pages give F-LOCKS' output, even while a tab holds a positive; when it fails in a tab before the tab holds one (a first load, or a reload with storage denied), the ticket gives F-LOCKS' unknown-token flow with its import warning, without the launch warning; and a launch token that lost its verified status or was blacklisted can still show as verified from F-LOCKS' older sources, until the lookup succeeds plus up to 360 s for a token or pool page cached meanwhile, because changing that fallback would change F-LOCKS for ordinary tokens; (2) during a registry outage, a factory newer than the build and every list a server instance or tab has received is missed, so its tokens get F-LOCKS' flow until a read succeeds; (3) a signature already in the wallet when a status changes can't be recalled; (4) older builds, rollbacks and tabs still running an older bundle (section 8.7's gap paragraph). Each is tracked in [VinuSwap-Frontend #229](https://github.com/VinuChain/VinuSwap-Frontend/issues/229) | F-LAUNCH tests for P10–P14 (section 10) |
| T18 | A blacklisted launch token stays tradeable in the UI | Blacklist precedence (section 8) | F-LAUNCH test: a blacklisted launch token gets F-LOCKS' blacklisted output |
| T19 | The creator commits to their own sale to fake demand | Allowed: they pay the same price. The page shows the amount raised and the oversubscription ratio, not a buyer count, which is easy to fake with many addresses | — (residual, disclosed) |
| T20 | Validators manipulate timestamps | Every window is hours or days long, so a few seconds of drift doesn't matter | — |
| T21 | The chain's rules change after deployment so that one block can hold five pool creations, or the ordering property in section 5.5 doesn't hold | Section 6's preflight checks the rules before deployment. The ordering property is an unproven assumption, and its audit is a deployment gate (section 5.5). If either fails, an attacker who takes all five candidates in every block that includes a graduation attempt, until the window closes, can stop a launch from graduating. Buyers then refund in full. Running sales graduate or refund. The owner pauses new launches. If the gas rules changed, they stay paused until a factory with more candidates is deployed. If the ordering property fails, more candidates only raise the cost, because the attacker can spread pool creations over several blocks: new launches stay paused until a reviewed redesign, or the conditional-liveness amendment, is merged | a test of repeated failed graduations through `endTime + 7 days`, then `Failed` and full refunds; a sparse-retry test, with failed attempts several blocks apart and no attempt in the blocks between, through `endTime + 7 days`, then `Failed` and full refunds, and a variant where a later sparse attempt graduates; a no-attempt test, where nobody calls `graduate()` and at `endTime + 7 days` the launch is `Failed` and every buyer refunds in full; BE#49 re-runs step 0's chain reads; residual, disclosed |
| T22 | A validator or block producer reorders transactions to take every candidate | Given the checked gas bound, one block can't hold five pool creations, whoever orders it (T5). Taking candidates across blocks needs the ordering property to fail (T21). This covers candidate exhaustion only; the Controller owner's configuration powers are listed in section 7 | covered by T5 and T21 |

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
  the encoded price matches the reference vectors, the integer liquidity
  the mint computes is at most `√(S·H) / (1 − 2^−38)`, and at most the
  formula above applied to the amounts it paid (the highest-price vector
  included), and at most `maxLiquidityPerTick`; both mint minimums are
  above zero; and, at the same corner with the sale paying the mint and
  with NPM's native balance paying it (`D = 0`), the pool's shortfall (`Q`
  minus the WVC the pool received) is below `Q · 2⁻³¹` plus 2 wei and
  `proceedsRecipient` receives `Q − D` on top of the proceeds;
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
  beneficiary that has no `onERC721Received`; a permanent launch created with
  a non-zero `lpBeneficiary` registers with the record's `lpBeneficiary` zero;
  `createLaunch` with a timed `lpBeneficiary`, a `feeRecipient`, a
  `proceedsRecipient` or (when `T > 0`) a `teamBeneficiary` equal to the
  factory's `LaunchLpVault` reverts, each case separately, and
  `setFeeRecipient` to the vault reverts, and so does each of those recipients
  equal to the launch's own new `LaunchSale` or `LaunchVesting` address (with
  both addresses predicted from the factory's nonce, each pairing separately),
  and `setFeeRecipient` to that launch's sale or vesting, and to that launch's
  pool (with fees accrued first: each refusal leaves them owed, a later
  `collectFees` pays them to the valid recipient, and the final collection at
  `release` pays the rest there), while release to a distinct beneficiary
  succeeds and moves the NFT out of the vault;
- vesting: the schedule at the cliff, at the middle and at the end;
  `vested(now) == 0` and `release()` reverting before graduation and after
  a failed sale; and `start(token)` callable only by the launch's sale;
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
  impersonated owners, and the validation scripts' field, nonce and hash
  checks, with section 6's tamper cases;
- invariants and fuzzing:
  - token conservation, checked once in the state right after
    `graduate()`, from the amounts graduation itself moved:
    `token.balanceOf(LaunchSale) == sold`; when `T > 0`,
    `token.balanceOf(LaunchVesting) == T`, and when `T = 0`, no
    `LaunchVesting` was deployed (its address is zero) and `T` counts as
    0; the dead address received exactly `(S − sold)` plus the LP
    allocation the mint didn't take, and `sold` + the launch tokens the
    mint took (its return value) + `T` + that burned amount
    `== totalSupply`. It uses the mint's own figures, not the pool's or the
    position's later balances, which trading changes; in the same state,
    before any buyer claims, `proceedsRecipient`'s WVC balance rose by
    exactly the proceeds `R − Q` plus the WVC the mint didn't take;
  - buyers stay covered after every `claim()`: the tokens still owed to
    buyers who haven't claimed are at most `token.balanceOf(LaunchSale)`,
    and `Σ tokens claimed + Σ tokens owed ≤ sold`;
  - WVC solvency: `Σ refunds + Σ charged == Σ commits`. In a `Failed`
    launch, `Σ charged == 0` and `Σ refunds == Σ commits`, checked on both
    failure paths: `C < softCap` at `endTime`, and `C ≥ softCap` (including
    `C ≥ H`) with no successful graduation by `endTime + 7 days`. In a
    graduated launch, graduation pays out exactly `R ≤ Σ charged`: with `D`
    the decrease in the sale's WVC balance across the `mint` call
    (`D ≤ Q`), `D` goes to the pool and the proceeds `R − Q` plus the WVC
    not taken `Q − D` go to `proceedsRecipient`, so
    `D + (R − Q) + (Q − D) == R`; checked with ordinary rounding and with
    NPM holding enough native balance to pay the whole mint (`D = 0`). So
    the sale stays solvent in every reachable state, and in each terminal
    state (`Graduated` for `claim()`, `Failed` for `refund()`, section 5.2)
    every buyer who hasn't settled can settle exactly once and is paid in
    full. Tested in both terminal states, with
    a second call reverting, and with `claim()` and `refund()` reverting
    in `Created`, `Open` and `Ended`.

F-LAUNCH (FE#147) tests section 8, one obligation per requirement:

- P1: a registry revision that drops a listed factory still classifies that
  factory's tokens as launch tokens, and `commit` for its launches is
  withheld (P4).
- P2: a launch token pasted, linked and passed in the URL is classified by
  `launchOf`, its pool is `LaunchSale.pool()`; a token whose name or symbol
  copies a launch token, but which no factory returns, follows F-LOCKS.
- P3: a factory only in the compiled-in list, one received at runtime on a
  server instance and then omitted by two later revisions, and one received
  in the tab (surviving a reload, and kept in memory for the page with
  storage denied while the policy route is then unreachable): each keeps
  classifying its tokens, with `commit` withheld; an empty effective list
  makes no launch read and gives F-LOCKS' output.
- P4: `commit` for a factory only in the compiled-in or received lists,
  from a copy kept after a failed read, and with policy 60,001 ms old:
  withheld; with the factory in a 60,000 ms-old successful read: offered.
- P5: every precedence rule, and every row of the status table (HTTP,
  `robots`, sitemap, Cache-Control, page content, selection), including a
  known launch token on the compiled-in blacklist but not the current one
  (blacklisted), an ordinary token on the runtime blacklist only (F-LOCKS'
  output unchanged), the collision warning, `T = 0`, the acknowledgement
  keyed and kept as specified, and section 7's disclosures: with T6's two
  launches on opposite sides of a fee-manager change, both graduated (the
  later one first, the earlier one after the original manager is restored
  within its window), the sale, token and launch pool pages each show that
  launch's own snapshot, the known powers
  for OverridableFeeManager, the unrecognised-manager warning otherwise, and
  the factory owner's protocol-fee powers.
- P6: each entry path (picker, import-by-address, URL parameters, the token
  and pool pages' swap links) applies the same checks; a route between two
  ordinary tokens through a launch token's secondary pools is excluded when
  that token is blacklisted, loses its verified status or its policy read
  fails, before quoting and before signing; a non-whitelisted launch pool is
  never an intermediate hop; and every change in section 8.8 between quote
  and signature (became a launch token, blacklisted, lost and gained
  verified status, lock state changed, a read failed) produces the listed
  behaviour, while a token outside the launchpad keeps today's import
  warning; a never-verified launch token as an intermediate excludes the
  candidate, with no acknowledgement asked; a quote held between two
  ordinary tokens through a verified launch token that, before signing, in
  turn loses its verified status or is blacklisted, and (in a separate
  fixture) through an intermediate first classified as an unverified launch
  token only before signing, gives no wallet prompt for that quote and no
  launch warning or acknowledgement, and a new quote through another
  eligible route if one exists; a quote through a verified intermediate
  with a stored positive is dropped, with no prompt and another eligible
  route quoted if one exists, when its repeat `launchOf` fails with a valid
  policy read, and likewise when the policy read fails; and a quote
  held between two ordinary tokens on a route with no known launch token,
  followed by `launchOf` failing or the policy read failing before signing
  (including with an empty effective factory list), proceeds to the wallet
  prompt as today; with the same ordinary endpoints, a direct route and a
  route through a verified launch token, a failed policy read lets only the
  direct route proceed.
- P7: each factory-check outcome (404 after a successful read, 503 after a
  failed one, 404 for an unknown launch ID, 200 `no-store` with `commit`
  withheld), each sale-state row, the pre-commit acknowledgement, a failed
  sale read (503, no commit button), a state or factory change between page
  load and the wallet prompt (nothing sent; WVC only ever to
  `saleOf(launchId)`), and two otherwise comparable launches at `lpQuoteBps`
  5,000 and 10,000 each showing their own target share, LP quote budget and
  base proceeds at both caps before the acknowledgement, with the note that
  the WVC the mint doesn't take (`Q − D`) also goes to `proceedsRecipient` (at
  10,000 bps the base proceeds are zero), and the pool-shortfall bound, the
  note on NPM funding the mint, total proceeds `R − D`, each of the three
  launch-specific blocking conditions (with two launches on opposite sides of
  a fee-manager change, each warning about its own snapshot) and the
  `endTime + 7 days` refund condition, all before the acknowledgement; in
  `Failed`, the refund action disappears once the buyer has refunded, and in
  `Graduated`, the claim action once they have claimed, including with a
  failed registry read.
- P8: the token page's pool link returns 200 for an eligible launch pool; a
  launch pool on the pool-address blacklist returns 404, with both tokens
  verified and with a launch read failing, and gets no link and no route; a
  second pool of the launch token follows F-LOCKS.
- P9: every lock display state, including a released position whose NFT was
  burned (no `positions()` read); the expired and released states show the
  record's `lpBeneficiary`, also after the NFT is burned.
- P10: a failing `launchOf` for a registry-verified, a blacklisted and an
  unknown token, each getting exactly F-LOCKS' output; a previously verified
  launch token, since blacklisted or de-verified, with no stored positive
  and `launchOf` failing, with and without a fresh policy response: F-LOCKS'
  output, as disclosed; one factory failing while another returns a launch
  (launch token); a positive kept after a later failure and a reload; with
  `sessionStorage` throwing, a reload needs a fresh acknowledgement; a token
  page generated while the server's `launchOf` fails gives F-LOCKS' output
  while the tab's own lookup succeeds and its ticket shows the launch flow;
  only a later failed repeat lookup in that tab, after its stored positive,
  makes the ticket follow P11.
- P11: each launch read failing in turn, for an unverified launch token
  (503, never 404), a verified one inside and outside F-LOCKS' scan, a
  failing `pool()`, and the ticket: an acknowledged quote followed by each
  required read failing right before signing, including a repeat `launchOf`
  after a positive, gives no wallet prompt for an unverified launch token
  until the reads succeed again, while for a verified selected one, with a
  valid policy read, the same failures proceed to the wallet prompt with no
  acknowledgement needed; a failed repeat `launchOf` on that verified token
  as an intermediate (an acknowledged unverified selected token routed
  through it) gives no wallet prompt for that route, while a verified
  intermediate with a valid policy read and a successful `launchOf` stays
  eligible: with only its sale, vault, vesting and `positions()` mocks set
  to throw, each mock records zero calls and the route reaches both the
  quote and the wallet prompt.
- P12: the policy read failing, and returning 60,001 ms-old policy: token
  and launch pool pages 503 `no-store`; a graduated sale page keeps
  `claim()` with no label or swap link; the ticket fetches no quote and
  submits nothing, including when the read fails between the quote and the
  signature; under both the failed and the 60,001 ms-old read, two known
  launch tokens, one only on the compiled-in blacklist and one only in the
  carried-over set, both absent from the stale response's runtime
  blacklist, each still get F-LOCKS' blacklisted output, and a launch pool
  on the pool-address blacklist still returns 404.
- P13: the policy route sends `no-store`; a registry response with a
  non-zero `Age` or from the framework cache is a failed read, and a slow
  read counts its age from when it was sent; at each decision, policy whose
  age as the server measures it is 60,000 ms is used and 60,001 ms refused,
  and policy whose upper bound in the ticket is 60,000 ms is used and
  60,001 ms triggers a fresh read, including a case where the actual age is
  within 60 s but the ticket's bound is not; each after delayed delivery, a
  slow RPC lookup, sleep and resume, and the client clock moved an hour
  either way; a blacklist entry only in the runtime list
  blocks a known launch token.
- P14: a blacklisting and a verified-status removal published while a tab
  holds a quote: no quote or signature on the old status after 60 s; the
  token page and launch pool page show the change within 420 s, and the
  graduated sale page (still `no-store`) on its next load; a revision that is
  the same, a descendant, an ancestor, of unprovable relation and diverged:
  served, served, failed read that resumes without an operator, failed read,
  and withheld with an alert; after an operator accepts a new history that
  omits a factory and a blacklist entry, the factory is kept and that launch
  token stays blacklisted until an operator clears it, while a launch token
  removed from the blacklist in an accepted revision before the reset is not
  blacklisted again; and over two accepted resets in a row (H1, H2, H3), a
  token blacklisted in H1's newest served revision and absent from H2's
  (once never listed in H2, once listed and then removed) stays blacklisted
  under H3 until an operator clears it.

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
  `docs/deployments/vinuchain-207.json` (every frontend build compiles
  in the recorded factories, section 8, P3).
- **Registry package (Lists#108)**: the runtime blacklist and the verified
  list must be published in `@vinu/registry` on `main`. Today the
  blacklist exists only on the unmerged `phase0/registry-package` branch.
  F-LAUNCH's policy route depends on it.
- **Registry (Lists#119)**: list the `LaunchFactory` addresses as an
  append-only list, only factories recorded in VinuSwap-Backend's
  `docs/deployments/vinuchain-207.json`, plus each factory's
  `LaunchLpVault`, in `@vinu/registry` on `main`, readable at the same
  commit as the verified list and the blacklist. `main` is published
  fast-forward only: a rollback is a new revert commit, never a reset or a
  force push. Blacklisting a verified token must also remove it from the
  verified list in the same commit, so a build that reads only the
  verified list stops treating it as verified once that list refreshes;
  the registry's validation must fail on a token in both lists on the
  same chain (Vinuchain-Lists PR #116 adds that check), and its token
  status must report blacklisted before verified (an outstanding
  prerequisite under Lists#119 until its implementation is verified);
  Lists#119 must hold both for launch tokens. F-LAUNCH depends on it.
- **F-LOCKS (VinuSwap-Frontend#132)**: nothing changes. Section 8 leaves
  F-LOCKS' page output unchanged for every token outside the launchpad, and
  for any token whose launch status can't be read and has no positive
  result (section 8, P10), and leaves the swap ticket's behaviour for those
  tokens unchanged too.
- **F-LAUNCH (VinuSwap-Frontend#147)**: section 8, P1–P14: the status
  table, the sale page and its factory check, the launch pool page and lock
  display, the failure rules, a `no-store` policy response read on the
  server at request time (runtime blacklist, verified list and factory
  list), the swap ticket's checks, section 7's disclosed powers on the
  launch pages, and the tests in section 10. Every build compiles in each
  `LaunchFactory` in `docs/deployments/vinuchain-207.json` read from this
  repository's `main` at build time (the build fails if the record can't
  be read), and production redeploys after section 6's step 3c once
  F-LAUNCH is live.
- **Launch-token policy release and removal
  ([VinuSwap-Frontend #229](https://github.com/VinuChain/VinuSwap-Frontend/issues/229),
  private)**: decides how section 8.7's operating rules (all public traffic
  to the current deployment, no promotion or rollback to an older policy
  build, Deployment Protection on) and P14's history check are enforced;
  what can be guaranteed for tabs already open (section 8.7, case 4);
  whether a failed classification can show a stale "verified" status (P10,
  T17); whether factory retention must be shared across server instances
  (P3); and whether any release, removal or recovery mechanism is still
  needed. Its answer is needed before F-LAUNCH enables
  launch-token policy in production.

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
- **VinuSwap, read live:** the read-only RPC script and its output
  (the retained run, at block 15,720,370) are in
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
