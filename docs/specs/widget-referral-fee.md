# Spec: the widget referral fee

Status: decided, 2026-12-24. Ticket: [VinuSwap-Backend#34](https://github.com/VinuChain/VinuSwap-Backend/issues/34) (W-SPEC). Consumer: [VinuSwap-Frontend#149](https://github.com/VinuChain/VinuSwap-Frontend/issues/149) (F-WIDGET), with the owner's mainnet check in [VinuSwap-Frontend#166](https://github.com/VinuChain/VinuSwap-Frontend/issues/166).

## Decision

Sites that embed the VinuSwap widget earn their referral fee through a mechanism that **already exists in every VinuSwap SwapRouter**: `sweepTokenWithFee` and `unwrapWETH9WithFee`, called in the same `multicall` as the swap, on the router of the pool the swap uses. Nothing new is needed:

- **No new contract.** That means no audit, deploy, source-verify or registry tickets.
- **No off-chain attribution service.** That means no records, reconciliation or payout tickets.

The only implementation work is in F-WIDGET, which this spec constrains.

| Question | Answer |
| --- | --- |
| Mechanism | The fee step on the router of the chosen route, which is one of the three routers VinuSwap's swap route uses (see **Router allowlist**). The swap pays its output to that router, and then `sweepTokenWithFee` (ERC-20 output) or `unwrapWETH9WithFee` (native VC output) splits it between the trader and the integrator, all in one `multicall` transaction. A route never mixes routers. |
| Fee cap | 1% (100 bips). Each router enforces it on the fee step with `require(feeBips > 0 && feeBips <= 100)`. The widget accepts 0 to 100 bips, and 0 means no fee. The cap protects the trader when the transaction has the shape this spec defines (see **Guarantees and their scope**). |
| Fee unit and side | Whole basis points, taken from the swap's **output** token, rounded down. |
| Payee | One address per integrator, set in the widget's configuration and paid in the same transaction. VinuSwap takes no share. |
| Shown before signing | The fee as a percentage and as an estimated amount of the output token, the payee address, the net amount the trader receives, and the signed limit: the net minimum received, or for exact-output swaps the maximum sold. The figures come from simulating the exact transaction. |
| `tx.origin` and VINU discount | The trader's own wallet sends the `multicall`, so `tx.origin` stays the trader, and the VINU discount (live today on the legacy pools) keeps applying to the pool's swap fee. The referral fee itself is never discounted. One edge case is balance-dependent (see **`tx.origin` and the VINU discount**). |

## Problem Statement

A site owner who embeds the VinuSwap swap widget wants to earn a share of the swaps their visitors make, so the widget is worth embedding. A trader using the widget on a third-party site wants to know exactly what they pay that site before they sign, and wants no more than an agreed maximum to be taken. VinuSwap wants this without adding contract risk, a new audit, or an off-chain payout operation it would have to run.

## Solution

The integrator puts their fee (in basis points, up to 1%) and their payee address in the widget's configuration. The widget picks the best route, as VinuSwap's swap route does, and builds the swap as one `multicall` on that route's router: the swap pays its output to the router, and a fee step then sends the trader their share and the integrator theirs, in the same transaction. The trader sees the fee, the payee and what they will receive before they sign. If the fee is above 1%, or the trader would receive less than their displayed net minimum, the whole transaction reverts and no funds move. The integrator is paid at once, on chain, with nothing to claim.

## Router allowlist

VinuSwap-Frontend's `src/config.ts` routes most pools through the current router, but sends five pools through two legacy routers (`poolOverrides`). The swap route approves and calls each pool's own router. For USDT/WVC, the legacy pool is far deeper: at block 15717081 it held 5,208,203 WVC and 1,334 USDT, against 312 WVC and 0.16 USDT in the current factory's 0.3% pool, and at block 15717000, 5,000 VC bought 1,348,082 raw USDT through legacy router 1 against 87,911 raw USDT on the current pool. So a widget that used only the current router would badly underpay traders on that pair. The widget uses exactly these three routers:

| Router | Factory | Quoter (IQuoterV2) | Pools the swap route sends through it |
| --- | --- | --- | --- |
| Current `0x48f450475a8b501A7480C1Fd02935a7327F713Ad` | `0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe` | `0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C` | every pool not listed below |
| Legacy 1 `0xdd9fE9159221f02FE24d0D325D865220714E19f9` | `0x822F75e07E54C7168C7b962fC5155c77A91b5939` | `0x6767A6c094C66Aab096e4f2E0d6ab9592458eC79` | USDT/WVC `0xa97FA6E9A764306107F2103a2024Cfe660c5dA33`, VINU/ETH `0xfD763943f628e125CEE3D8d85DC0fc7098355d16`, ETH/WVC `0x8d713bC2d35327B536A8B2CCec9392e57C0D04B4`, VINU/WVC `0xd50ee26F62B1825d14e22e23747939D96746434c` (all 0.25%) |
| Legacy 2 `0xadcc675ed0D1848B0809Ffd30dEb69A7cA758260` | `0x9070A6cf592C2602A5d1DA35fc656577f42454C5` | `0x6998580Bf1979Cb4eD881a93678B97717d54cA51` | VINU/USDT `0x3424b0dd7715C8db92414DB0c5A9E5FA0D51cCb5` (0.25%) |

Each router resolves pools only in its own factory, so the quote, the approval, the simulation and the submission all use the chosen route's router and quoter. When `@vinu/registry` takes over pool and router facts from `src/config.ts`, the allowlist follows it.

## Evidence

All live on-chain reads were taken from `https://rpc.vinuchain.org` (chain 207) on 2026-12-24, at blocks 15716274 to 15717321. The fork simulations in item 6 were seeded from blocks 15717071 to 15717412.

1. **Every router carries the fee functions.** All three routers dispatch the selectors below, and each router's `WETH9()` is WVC `0xEd8c5530a0A086a12f57275728128a60DFf04230`.

   | Function | Selector |
   | --- | --- |
   | `sweepTokenWithFee` | `0xe0e189a0` |
   | `unwrapWETH9WithFee` | `0x9b2c0a37` |
   | `sweepToken` | `0xdf2ab5bb` |
   | `unwrapWETH9` | `0x49404b7c` |
   | `refundETH` | `0x12210e8a` |
   | `multicall` | `0xac9650d8` |
   | `exactInputSingle` | `0x414bf389` |
   | `exactInput` | `0xc04b8d59` |
   | `exactOutputSingle` | `0xdb3e2198` |
   | `exactOutput` | `0xf28c0498` |

   The current router's runtime code is 10636 bytes, keccak `0x721795153f65179b6ab6671f337d8ca43994a865779afd36a6e698cec2b400e5`, which matches `docs/deployments/vinuchain-207.json`. The legacy routers are 10636 bytes each, with keccak `0x286e0c892b450367c0f044e2b7edf70d83c5d907c84a1ddb273c40af867e130a` (legacy 1) and `0xa8924f77e52123cb33934421cad83dbc1301beb8324e619d6e362f16124fdcb3` (legacy 2).
2. **The cap is enforced live on all three.** An `eth_call` of each fee function on each router succeeds with `feeBips` set to 1 or 100, and reverts with `feeBips` set to 0 or 101. On the current router it also succeeds at 50 and reverts at 10000, and the same call wrapped in `multicall` succeeds.
3. **The fee code is upstream Uniswap code.** `PeripheryPaymentsWithFee.sol` and `PeripheryPayments.sol` are source-identical to `@uniswap/v3-periphery` 1.4.4 (`scripts/check_periphery_purity.js` passes, and a `diff` of the fee file against the package is empty). `SwapRouter.sol` itself has no upstream counterpart in that package; the purity check pins its sha256, and it inherits the payments code unchanged. The repo's own router tests already cover both fee functions (`test/periphery/SwapRouter.spec.ts`, `*WithFee`).
4. **Verification.**
   - **Current router:** fully source-verified. The explorer API (`https://mainnet.vinuexplorer.org/api/v2/smart-contracts/0x48f450475a8b501A7480C1Fd02935a7327F713Ad`) returns `is_fully_verified: true`, with `PeripheryPaymentsWithFee.sol` among its sources. The deployment record's older line that no contract is verified is stale, and its correction is tracked in [VinuSwap-Backend#66](https://github.com/VinuChain/VinuSwap-Backend/issues/66).
   - **Legacy routers:** unverified on the explorer (`https://mainnet.vinuexplorer.org/api/v2/addresses/<address>` returns `is_verified: false` for both, and `true` for the current router). Their runtime keccaks match `docs/deployments/vinuchain-207.json`. The verification survey in open PR [#65](https://github.com/VinuChain/VinuSwap-Backend/pull/65) (`docs/owner-actions/verification.md`, legacy generations) reproduces both as `partial`, from repo sources with only the init code hash patched in, and lists them among the legacy contracts whose exact build inputs [VinuSwap-Backend#39](https://github.com/VinuChain/VinuSwap-Backend/issues/39) recovers. Their runtime code equals the verified current router's byte for byte, except for:
     - the factory immutable (three occurrences);
     - the pool init code hash constant (`0x21129fe2…` and `0x874bcfe4…`, against `0xe8b89217…`, bytes 7697 to 7728);
     - the 32-byte digest of the compiler metadata file (the `ipfs` field of the CBOR metadata, bytes 10593 to 10624, inside the 51-byte metadata trailer that starts at byte 10583).

     So they run the same fee code, and evidence item 2 tests their behaviour directly.
5. **Nobody can change or pause them.** None of the three routers has an owner, pause or upgrade function: the selectors for `owner()`, `transferOwnership(address)`, `pause()` and `upgradeTo(address)` are absent from all three. The fee rule can't change after the widget ships.
6. **Fork simulation.** All 39 checks passed. The runs used local Hardhat forks of chain 207. The public RPC prunes old state within about 100 seconds, so the cases ran as nine short runs, each on a fresh fork from these mainnet blocks: 15717071 (A to C), 15717093 (D to I), 15717107 (J), 15717117 (K, L), 15717126 (P), 15717137 (M to O), 15717151 (Q), 15717412 (R) and 15717331 (O2). Unless a case says otherwise, the settings are a 50-bip fee, a passive payee (an address with no code), a 10-minute deadline, and the step order this spec requires. Cases A, C, D, J, K, M, P, Q, R and O2 also follow the spec's limits: a 0.5% tolerance, with the minimum rounded down and the input maximum rounded up; R and O2 run all four steps of **Limits from slippage** with both simulations at one block. The others are controls with fixed limits, chosen to isolate one behaviour: B, E, L and N use a minimum of 1, O uses an unlimited input maximum and a plain sweep, and F to I are negative tests. The scripts and their full output are in this spec's PR.
   - **A. Native VC in, USDT out, exact input,** with `refundETH` before the fee step. The gross output (87911 raw USDT) equals the quoter's quote, the simulated swap's return value and the same swap without a referral, so the pool fee and price are unchanged. The fee was `floor(gross × 50 / 10000)` = 439, and the trader received 87472, above the net minimum. The router kept no USDT, WVC or VC, and the receipt holds `Transfer(router → payee, 439)`.
   - **A2.** The gross-minimum formula below, applied to the net the trader received, gives exactly the gross delivered. It is the smallest sufficient gross.
   - **B. USDT in, native VC out,** through `unwrapWETH9WithFee`. The payee's fee equals `floor(wad × feeBips / 10000)`, where `wad` comes from the first WVC `Withdrawal(src = router)` event, and `feeBips` and the payee are decoded from the transaction's `multicall` input. The router keeps nothing.
   - **C. Exact output, native in.** For a net 10000 raw USDT, the formula asks the pool for a gross of 10050. The simulated swap's return value is its input in VC, and it equals the quoter's input. The trader got exactly 10000 and the payee 50. The VC spent equalled the quoted input, below `amountInMaximum`, and `refundETH` left no VC in the router.
   - **D. Multi-hop exact input,** WVC → VINU → VIN, with the intermediate VINU swept to the trader before the fee step. The gross equals the quote and the fee is `floor(gross × 50 / 10000)`. The router keeps no VIN, no intermediate VINU, and no WVC or VC.
   - **E. Zero fee, ERC-20 output.** There is no fee step, the payee is untouched, and the router is clean.
   - **F.** A fee of 101 bips fails the simulation, and the sent swap reverts with no funds moved.
   - **G.** A fee step whose `amountMinimum` is above the gross balance reverts.
   - **H.** If the payee is the router itself, the fee stays in the router, where anyone can sweep it with `sweepToken`.
   - **I.** Calldata of a different shape can send the whole output to another address, while a 1% fee step on the empty remainder still succeeds. The router's cap bounds the fee step only.
   - **J. Multi-hop exact output, native in,** WVC → VINU → VIN (the path reversed in calldata). The trader got exactly the requested 10 VIN, the payee `floor(gross × 50 / 10000)`, and the VC spent equalled the quoter's input. The router keeps no VIN, VINU, WVC or VC.
   - **K. Exact output to native VC.** USDT in, exactly 1000 VC net out through `unwrapWETH9WithFee`. The payee got `floor(gross × 50 / 10000)`, the USDT spent equalled the quote, and the router is clean.
   - **L. Zero fee, native output.** The swap pays the router and plain `unwrapWETH9` pays the trader. The payee is unchanged, and the router is clean.
   - **M. Legacy router 1,** native VC in, USDT out on the legacy USDT/WVC 0.25% pool. The gross (1348082 raw USDT) equals the legacy quoter's quote and the same swap without a referral, and the fee is `floor(gross × 50 / 10000)` = 6740. The receipt holds `Transfer(legacy router → payee)`, and the legacy router keeps nothing.
   - **N. Discount through the fee path.** On the same legacy pool, a trader holding exactly the tier-0 threshold of VINU got 1345635 raw USDT gross both with and without the referral fee, against 1345466 for a trader without VINU. The VINU balance was set with `hardhat_setStorageAt` on the fork.
   - **O. Balance-dependent edge.** This was a multi-hop exact output of 100 million VINU (raw 1e26; VINU ← WVC ← USDT on legacy 1) by a trader holding 50 million VINU less than the tier-0 threshold, so that receiving the output first lifts them over it. It cost 36311 raw USDT when the output was paid to the trader, and 36315 when it was paid to the router and then swept, as the fee step requires. The sweep here is a plain `sweepToken`, to isolate when the output arrives.
   - **O2. Case O's shape as a full widget flow.** The trader-addressed quote for `grossFor(want)` (39438 raw USDT) equals the first simulation and the final simulation of the fee-bearing transaction, with a finite maximum of 39636; the sent swap spent 39438 and paid the trader exactly 100 million VINU. The referral-free swap for the same gross (`grossFor(want)`, about 100.5 million VINU), paid to the trader first, cost 39433, so the 5 raw USDT difference is the missed discount only, not the referral fee. The router kept nothing.
   - **R. VINU input across two hops,** 100 million VINU → WVC → USDT on legacy 1 by a trader holding exactly the tier-0 threshold. The trader-addressed quote was 39501 raw USDT, but the first simulation gave 39496, the same as the referral-free swap: hop 1 spends the VINU, so hop 2 loses the discount, which the quoter never sees. The final limits came from that simulation (net minimum 39102), the final simulation at the same block matched, and the sent swap paid the trader 39299 and the payee 197. The router kept nothing.
   - **P. Exact output with a non-empty router.** With 1 raw USDT already in the router, an exact output of a net 10000 raw USDT (gross 10050) paid the payee `floor(10051 × 50 / 10000)` = 50 and the trader 10001, and left the router empty. The fee step charges the router's whole balance.
   - **Q. Partial fill.** On the current USDT/WVC pool, an exact input of 1e15 VC (the fork funds the trader) runs the pool out of liquidity. The quote's `sqrtPriceX96After` equals `MAX_SQRT_RATIO − 1`, which the widget detects and declines. Sent anyway, the swap spent about 1.4e10 VC, `refundETH` returned the rest, the trader got 92820 raw USDT (net minimum 92355) and the payee 466, and the router kept nothing.
7. **The discount reads `tx.origin`, and is live on the legacy pools.**
   - `TieredDiscount.computeFee` calls `computeFeeFor(fee, tx.origin)`, which reads the VINU balance of `tx.origin` when each pool prices its swap. The repo's tests prove that this holds through router → pool → OverridableFeeManager: an EOA that holds the discount token is discounted, and a calling contract that holds it is not (`test/vinuswap-deltas.spec.ts`, "TieredDiscount follows tx.origin through router -> pool -> OverridableFeeManager").
   - **Current factory:** the live `OverridableFeeManager.defaultFeeManager()` is NoDiscount `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be`, and the USDT/WVC pool has no override, so the discount is off there until the Phase 5 discount pilot.
   - **Legacy pools:** the five legacy pools in the allowlist return `feeManager()` = TieredDiscount `0x58818859dD0179498c530f549270F40fEB48579E` directly, so the discount is live there today. The tiers are 100 billion VINU for 5%, 500 billion for 10%, 1 trillion for 25%, 5 trillion for 50% and 10 trillion for 75% (raw 1e29, 5e29, 1e30, 5e30 and 1e31; VINU has 18 decimals).
   - VinuSwap-Frontend ADR 0002 already relies on `tx.origin` staying the trader's EOA.
8. **Protocol fees.** `slot0().feeProtocol` is 0 on the current-factory USDT/WVC, VINU/WVC and VINU/USDT pools. The legacy pools still return 85 (5/5) and accrue protocol fees to the legacy Controller, so this spec doesn't claim that VinuSwap has no fee income. The off-chain option below is rejected on enforcement and operations, not on funding.

## Comparison with Hyperliquid builder codes

Sources:

- The builder-codes page: <https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes>
- The exchange endpoint ("Place an order", "Approve a builder fee"): <https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint>
- The info endpoint ("Check builder fee approval"): <https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint>
- The official Python SDK, `approve_builder_fee` and `sign_approve_builder_fee`: <https://github.com/hyperliquid-dex/hyperliquid-python-sdk>

All were read on 2026-12-24. None of the pages shows a last-updated date.

| | Hyperliquid builder codes | VinuSwap widget referral fee |
| --- | --- | --- |
| Consent | Standing approval. "The user must approve a maximum builder fee for each builder, and can revoke permissions at any time." It is given through the `ApproveBuilderFee` action (`maxFeeRate`, a percent string), which "must be signed by the user's main wallet". A user can have at most 10 active approvals. | Per transaction. The fee rate and payee are arguments of the `multicall` the trader signs. There is no standing approval to revoke and no allowance to any new spender. |
| Cap | "at most 0.1% on perps and 1% on spot" | 1% (100 bips) on the fee step, the same as Hyperliquid spot, enforced by the router. |
| Granularity | `f` is in tenths of a basis point. | `feeBips` is in whole basis points (1 to 100). |
| Which side pays | "only apply to fees that are collected in the quote or collateral asset"; not "the buying side of spot trades" | Always the swap's output token. |
| Payout | It accrues, and "Builders can claim fees from builder codes through the usual referral reward claim process." | It is paid in the swap transaction itself. There is nothing to claim. |
| Builder requirements | "at least 100 USDC in perps account value and must use standard as the account abstraction mode" | None beyond a payee address that can receive the output token, or VC for native output. |
| Splits | Up to 5 sub-builders, through the `s` field. | One payee. An integrator who wants a split can point the payee at their own splitter contract. |
| Disclosure | The fetched pages say nothing about showing the fee to the user. | The widget must show it before signing (see the display requirements below). |

**What we adopt from Hyperliquid:** a hard cap at the same 1% Hyperliquid uses for spot, enforcement in the settlement layer rather than by trust, and a per-swap fee field.

**What we don't adopt:** standing, revocable approvals. On Hyperliquid the fee field rides on each order, while the approval must come from the main wallet, "not an agent/API wallet". Our reading is that the approval is what caps fees on orders the main wallet does not sign itself. Here the trader's own wallet signs each swap's exact fee, so a standing approval would add state without adding protection. Adding one would also need a new contract.

## Alternatives considered

1. **A fee-taking router wrapper (new contract).** It would allow an input-side fee, a VinuSwap share, a dedicated event and a cap below 1%. It costs:
   - a new contract, plus its audit (an owner-paid vendor step), deploy, source-verify and registry tickets;
   - a new approval target, because traders' existing allowances to the routers don't carry over;
   - new attack surface.

   It would not protect traders from a malicious page either, because such a page need not call it (evidence case I). None of those gains is needed to meet F-WIDGET's acceptance criteria. Rejected.
2. **Off-chain attribution.** The widget would submit attribution records, and VinuSwap would reconcile them against swaps and pay integrators. Nothing enforces it on chain, so integrators must trust VinuSwap to pay. It needs a service, deduplication, reconciliation and a recurring payout operation that the owner would sign. Rejected.
3. **Using only the current router.** This is simpler, but it would route widget swaps away from the legacy pools, which are far deeper on USDT/WVC, and cost legacy-pool traders their live VINU discount. Rejected in favour of the allowlist.
4. **No referral fee.** This defeats the purpose of F-WIDGET. Rejected.

## User Stories

1. As an integrator, I want to set a referral fee and a payee in the widget's configuration, so that I earn from swaps on my site, paid to the treasury or splitter I choose.
2. As an integrator, I want the fee paid in the same transaction as the swap, so that I don't have to claim, invoice or trust anyone.
3. As an integrator, I want an invalid fee or payee refused when the widget starts, so that I find my mistake before a trader does.
4. As an integrator, I want my earnings to be visible on chain, so that I can account for them without a VinuSwap report.
5. As a trader, I want to see the fee, who receives it, and what I will receive after it, before I sign, so that I know what I pay and to whom.
6. As a trader, I want the swap to revert if I would get less than my displayed minimum (or pay more than my displayed maximum), so that slippage plus the fee can't take more than I accepted.
7. As a trader using the official widget, I want its fee to be capped at 1% on chain, so that even a misconfigured embed can't charge me more.
8. As a trader, I want the widget to use the same pools, prices, allowances and VINU discount as VinuSwap's own swap route, so that a partner site costs me nothing beyond the disclosed fee, apart from the rare balance-dependent discount case, which the confirmation's simulated figures already include.
9. As a trader, I want nothing of mine left in the router after a swap, whether native VC, WVC or an intermediate token.
10. As a trader, I want a direct link to VinuSwap's widget page never to charge me a referral fee, so that VinuSwap's own domain can't be used to bill me.
11. As the owner, I want no new contract and no payout operation, so that the referral fee adds no audit cost, signing duty or treasury liability, and I want to check a widget swap's fee from its transaction alone for VinuSwap-Frontend#166.
12. As a VinuSwap maintainer, I want the fee rule to live in immutable, ownerless contracts, so that no key compromise can change it.

## Implementation Decisions

These bind F-WIDGET.

**Widget configuration.** It has two referral fields:

- `feeBips`: an integer from 0 to 100. The default is 0.
- `feeRecipient`: an EIP-55 address, required when `feeBips` is above 0.

The widget refuses to start, with an error naming the field, if:

- `feeBips` is not an integer in that range;
- `feeRecipient` is missing while `feeBips` is above 0;
- `feeRecipient` is not checksummed;
- `feeRecipient` is the zero address, any of the three routers, or WVC.

Before confirmation it also refuses a `feeRecipient` that equals the connected trader, which would make the trader pay themselves and break the displayed figures. It also refuses one that equals any token on the chosen route, intermediates included.

**Configuration transport in iframe mode.** In iframe mode, the embed script passes `feeBips` and `feeRecipient` to `/embed` in the iframe URL's query, next to the tokens. VinuSwap-Frontend's `public/widget.js` builds that URL, and `/embed` is served with `frame-ancestors *`. The script lowercases token addresses; it passes `feeRecipient` with its case unchanged, so the EIP-55 check still applies. The rules:

- `/embed` honours the referral fields only when it is framed (`window.top !== window.self`). As a top-level page it ignores them and swaps with no fee, so a shared `/embed?...` link can't charge a fee under VinuSwap's name.
- The swap route `/` and every other route never read the referral fields.
- Button mode (`data-mode="button"`) opens `/` in a new tab, so it carries no referral fee. If referral fields are set together with button mode, the script reports an error in the integrator's console and renders nothing, so an integrator can't believe they are earning when they are not.
- When framed, the fee row says the fee is set by the embedding site, and names its origin where the browser exposes it (`location.ancestorOrigins`, or else `document.referrer`).

The remaining risk is a hostile site that frames `/embed` with its own fee. That is the integrator case: the fee is disclosed and capped at 1%.

The host page controls the iframe's size and what sits over it, so it can hide the disclosure. The official widget renders the fee rows before it enables the swap button. The button starts disabled, and is enabled only after an `IntersectionObserver` inside the iframe (threshold 1.0) has reported every applicable disclosure row as fully in view: `isIntersecting` true, `intersectionRatio` 1, and a positive width and height for both the row's bounding box and its intersection rectangle, so a collapsed, zero-area row never counts as visible ("You receive" and the signed limit always, plus the fee and payee rows when `feeBips` is above 0; a zero-fee widget shows no fee or payee row and doesn't wait for them), and it is disabled again as soon as any row is reported less than fully in view. The observer sends no notification when a row that is in view collapses to zero area, so the widget also watches each row with a `ResizeObserver` and disables the button when a row's width or height is 0, and on click, before the pre-send re-simulation, it checks every row's size again. When a collapsed row regains its size, the widget doesn't reuse the earlier visibility result: it stops and restarts observing that row, which makes the observer report its current state, and re-enables the button only on that fresh full-visibility entry. After the pre-send re-simulation returns and the disclosure rows have been re-rendered with its figures (the render is committed, so the layout the trader sees is the one observed), the widget discards its earlier visibility results and takes fresh ones: it starts a new observation of every applicable row (which makes the observer report each row's current state), and calls `eth_sendTransaction` only from that callback, once every row's fresh entry passes and every row's size is positive. If any row fails, the wallet doesn't open. The wait is bounded: fresh observations can be suspended while the document is hidden, so if the fresh entries don't all arrive within 1 second, or the document becomes hidden, the attempt is cancelled and the trader must click again, which re-runs the simulation and the visibility check. A late callback from a cancelled attempt never sends, and if the disclosure re-renders while the fresh observation is pending, its entries are discarded and the observation restarts on the new render. Each attempt has one absolute deadline, 1 second after its fresh observation first starts, and restarting the observation doesn't extend it. Each observation, including each restart, uses a new `IntersectionObserver` and a new observation token, and the widget disconnects the old observer; entries already queued for a disconnected observer can still be delivered, so a callback acts only if its observer is the current observation's. Observer callbacks are queued as tasks, so one can still arrive after the deadline or after the page became hidden. The callback therefore checks again immediately before calling `eth_sendTransaction`: the attempt is still the current one, the callback's observer belongs to the current observation (not one replaced by a restart), `document.visibilityState` is `"visible"`, and the deadline hasn't passed. If any check fails, it cancels instead of sending. This matters because the observer reports asynchronously: a host can clip a row just before the simulation returns, and the earlier, cached result would still pass. For a cross-origin iframe, the observer's implicit root is the top-level viewport, so this catches a host that clips the iframe or scrolls the rows out of view, but not an overlay drawn by the host, which no widget can detect in every browser. So the disclosure is best effort against a hostile host. What still holds is on chain: the transaction the official widget builds caps the fee at 1% and enforces the net minimum, and the trader's wallet shows the transaction it signs.

**Route and router.** The widget chooses its route by VinuSwap's swap-route rule (VinuSwap-Frontend `src/common/swapRoute.ts`): the best direct route, unless the best multi-hop route beats it by more than 1% (`MULTI_HOP_PREFERENCE_BPS` = 100), in output for exact input or in required input for exact output. It quotes each candidate with that route's own quoter: for exact input, the input amount; for exact output, `grossFor(want)`, the gross the swap will actually request, never `want` itself (quoting `want` understates the input: at block 15717321 on the current USDT/WVC pool, the 0.5% provisional maximum from a quote for 10000 raw USDT was already below the input a gross of 10050 needs). The widget applies the 1% preference to these gross figures, exactly as the swap route applies it, and not to amounts net of the fee: the threshold can pick a different route on net figures even without a tie (for example gross 10099 direct against 10200 multi-hop picks multi-hop, while the nets 10049 and 10149 pick direct). The ranking uses the trader-addressed quotes, and the widget doesn't re-rank after simulating: the final simulation fixes the displayed figures for the chosen route only. When a route spends VINU across hops (fork case R), the chosen route's simulated figures can be slightly worse than its quote, and another candidate could then have been marginally better. The trader sees the simulated figures before signing. Every route lies within one router's factory. The chosen router is used for:

- the ERC-20 approval (the spender);
- the `multicall` and its fee step;
- the balance reads and the simulation;
- the attribution's `from` address.

**Transaction shape.** Every widget swap is one call to the chosen router's `multicall`, sent by the trader's own wallet (bring-your-own, per ADR 0002). Every swap method takes `deadline` = the time the final transaction is built plus 10 minutes, as VinuSwap's swap route does.

The swap's final recipient, for all four swap methods:

- **The trader** when the fee is 0 and the output is an ERC-20 token.
- **The router** otherwise: whenever the fee is above 0, and for native VC output at any fee, because the router must unwrap the WVC.

Step order inside the `multicall`:

1. The swap.
2. For multi-hop exact input, a `sweepToken(token, 0, trader)` for each intermediate token.
3. For native VC input, `refundETH()`.
4. The fee step, or for zero-fee native output a plain `unwrapWETH9(netMin, trader)` (exact input) or `unwrapWETH9(want, trader)` (exact output).

The fee step always comes last, after the refund and every intermediate balance have been returned to the trader. The fee step pays the payee before the trader, and a payee contract can re-enter the router (for example through `refundETH`, which pays its caller, or `sweepToken`, which pays whatever recipient its caller names). Run last, it finds only the trader's remaining output. The router must deliver that output right after the fee (`PeripheryPaymentsWithFee`), so if a re-entering payee takes it, the delivery fails and the whole transaction reverts.

The fee step:

- **Fee above 0, ERC-20 output:** `sweepTokenWithFee(tokenOut, grossMin, trader, feeBips, feeRecipient)`.
- **Fee above 0, native VC output:** the swap's `tokenOut` is WVC, then `unwrapWETH9WithFee(grossMin, trader, feeBips, feeRecipient)`.
- **Fee of 0:** no fee step. The router reverts on `feeBips` = 0, so the widget must never send it.

The swap step:

- **Single hop** (`exactInputSingle`, `exactOutputSingle`): `recipient` is the final recipient above, and `sqrtPriceLimitX96` is 0. With a limit of 0, an exact-input swap spends the whole input unless the pool runs out of liquidity, and `exactOutputSingle` reverts unless it delivers the full amount.
- **Multi-hop exact input** (`exactInput`): the path runs from `tokenIn` to `tokenOut`. The router holds each intermediate output between hops and pays the last hop's output to `recipient`.
- **Multi-hop exact output** (`exactOutput`): the path is reversed, from `tokenOut` to `tokenIn`. The output swap runs first and pays `recipient`, and each earlier hop is paid inside nested callbacks.

**Partial fills.** A pool stops short of the requested input only when its price reaches the limit, which means it has run out of liquidity in that direction. The widget declines any route where a hop's quoted `sqrtPriceX96After` (from the IQuoterV2 quote) equals `MIN_SQRT_RATIO + 1` or `MAX_SQRT_RATIO − 1` (fork case Q). Liquidity can still be withdrawn between the quote and execution, so for exact input the input amount is a maximum, not a promise: the swap can spend less. Then the unspent input goes back to the trader (an ERC-20 input is pulled only as needed, `refundETH` returns native VC, and the sweeps return intermediates), and the swap still has to deliver the net minimum or it reverts (case Q). The confirmation says the input is sold "up to" the amount entered. The result screen shows the amount actually spent, read after the transaction is mined, and only when its receipt status is 1; for status 0 it says the swap failed and that only gas was spent, and it counts only internal calls that succeeded: for an ERC-20 input, the input token's `Transfer` from the trader; for native VC input, the VC spent before gas, which is the transaction's value minus the refund; `refundETH` emits no log and returns the router's whole VC balance (which could include VC already sitting in the router), so the refund is read from the transaction's call tree, identified by its frame and not only by sender and recipient. `multicall` runs step *i* as the router's `delegatecall` to itself at trace address `[i]`, with that step's calldata as input. The refund is the child `[k, 0]` of the `refundETH` step `[k]` (input `0x12210e8a`), where *k* is the position of `refundETH` in the multicall the widget built: a successful call from the router to the trader with empty input and a positive value. A VC call from the router to the trader anywhere else, such as under an `unwrapWETH9` step, is not a refund. The primary source is `trace_transaction`, which `https://rpc.vinuchain.org` serves (it doesn't serve `debug_traceTransaction`); it returns Parity-format frames with `traceAddress`, `subtraces` and `error`. The node replays the transaction from its parent block's state, and the public RPC keeps that state only briefly (the lifetime varies: traces worked up to about 100 to 160 seconds after mining in our samples, then failed with "cannot get state for block"), so the widget reads the trace as soon as the receipt arrives and keeps the result. The widget uses a trace only if it is well formed: the top-level frame is the trader's call to the router with the transaction's value and input, every step `[0]` to `[n − 1]` is present with the calldata the widget sent, neither those frames nor the refund frame has an `error`, and every frame's `subtraces` equals the number of its children present. The second source is the explorer's `https://mainnet.vinuexplorer.org/api/v2/transactions/<hash>/raw-trace` (CORS `*`), which keeps the frames of old transactions in the same format. It is used only to find a positive refund, never a refund of 0. In the explorer's source (VinuExplorer-Backend, `transaction_controller.ex` `raw_trace` and `internal_transaction.ex` `add_subtraces`), it returns the stored rows of the transaction, at most 50, with `subtraces` counted from the rows it returns, so its `subtraces` can't reveal a missing row, and it returns no rows while the block's internal calls are still being fetched. The widget accepts a refund from it only when the response has fewer than 50 frames and passes the same checks, apart from `subtraces`. The paginated `/internal-transactions` list isn't used: it gives no call ancestry and drops rows. It never lists the root call, and when it merges synthetic rows into the list (such as the Payback row at index 2000000), it removes rows that repeat the same sender, recipient and value (`chain.ex`, `transaction_to_internal_transactions`, `merge_internal_transactions` and `unique_internal_transactions`; without synthetic rows it keeps the repeats, as the repeated `delegatecall` rows 1 and 11 of `0x1ee5794124f397a407a45c2a4ddfd56cc941d02b478b9027844c3491eab6c9b5` show). The gap stays hidden, with `next_page_params: null`: `0x5cb1175cf7c71709830e98be0d8179320765a17b770346c2f38e1bc9c97d338b` lists rows 1–9, 11, 12 and 14–17, and `0xce402fd4b53502b2127afb77378b13c0986a2ff988da395991d80f5e94c2bc11` lists rows 1–4 and 7–11, besides the synthetic Payback row, while their raw traces return 20 and 14 frames; apart from the root frame, each frame missing from the lists repeats the sender, recipient and value of a listed row, including the `refundETH` step's own `delegatecall` (read 2026-12-24). Every refund figure must also be consistent with the receipt: the router wraps VC only to pay a pool, so `refundETH` returns at least the transaction's value minus the receipt's `Deposit(dst = router)` amounts. A refund below that bound means the source is wrong, and the widget rejects it. The bound only rejects a figure; the refund is never inferred from the deposit. Only a well-formed trace from `trace_transaction` whose `refundETH` frame has no children establishes a refund of 0 (`refundETH` calls the trader only when the router holds VC), and only when the value doesn't exceed the deposits; then the VC spent is the whole value. A source that fails a check is retried for a bounded time and then treated as unavailable. There is no balance-based fallback: balances are per block, and an unrelated internal VC credit to the trader in the same block can't be ruled out without a trace. So if neither source gives an accepted figure, the result screen shows only the swap input used. Hardhat forks don't serve `trace_transaction`, so the owner's mainnet check (VinuSwap-Frontend#166) records the trace of one refunding widget swap as soon as the receipt arrives, within 60 seconds of mining (or, if it is missed, the explorer's raw trace showing the refund frame), as [#166](https://github.com/VinuChain/VinuSwap-Frontend/issues/166)'s step 5 and its refund-path acceptance criterion require; a successfully saved capture is the required evidence, to confirm the shape for the widget's own transaction. The shape is already visible in an older exact-output swap on the current router, `0x81269795e946543db90a49d7aa44596d785fdf58ae74f24000707f002b502e92` (block 14597333, status 1): its explorer raw trace has `exactOutputSingle` at `[0]`, `refundETH` (`0x12210e8a`) at `[1]`, and at `[1, 0]` a call from the router to the sender with empty input and 6.036312768328955106 VC, exactly the transaction's value minus the receipt's `Deposit(dst = router)` (read 2026-12-24). If the refund exceeds the value, because the router already held more VC than the swap used, the screen shows a net VC credit before gas (the excess) instead of a negative amount spent, with the swap input used shown separately. A WVC (ERC-20) input can also be paid without the trader's WVC: when the router holds at least as much native VC as the pool asks for, `pay` wraps the router's own VC instead of pulling the trader's WVC (`PeripheryPayments.sol`, `pay`). Then there is no `Transfer` from the trader, and the screen shows 0 WVC spent, distinct from the pool's input amount. The WVC `Deposit(dst = router)` amount is shown only as the swap input used. On a multi-hop route each pool stops at its own price limit, so any hop can fill partly: the first hop leaves part of the trader's input unspent, and a later hop leaves part of its intermediate input in the router, which the sweeps return to the trader. Several hops can fill partly in the same swap. The result screen reports the original input actually spent (from the sources above) and every returned intermediate token separately; only the returned intermediates come from their own `Transfer(router → trader)`.

Native VC input:

- `msg.value` is the exact input amount, or `amountInMaximum` for exact output.
- Every native-input swap includes `refundETH()` (step 3). The router wraps only the VC a swap actually uses, and any unspent VC left in it could be taken by anyone's `refundETH`.

**Limits from slippage.** Let `s` be the trader's slippage tolerance in basis points. The limits are:

- **Exact input:** `netMin = floor(simNet₁ × (10000 − s) / 10000)`, where `simNet₁` is the net output of the first simulation (step 2 below).
- **Exact output:** `amountInMaximum = ceil(simIn₁ × (10000 + s) / 10000)`, where `simIn₁` is the input of the first simulation.

The limits are built into the transaction being simulated, so the widget derives them in this order:

1. **Provisional limits.** Apply the formulas to the trader-addressed quote: its net output after the fee (`quote − floor(quote × feeBips / 10000)`) for exact input, or its input for exact output. For an ERC-20 input, the approval must cover the exact input amount, or the provisional `amountInMaximum`.
2. **First simulation.** After any approval, simulate the transaction with the provisional limits (and, for native exact output, `msg.value` = the provisional `amountInMaximum`). That gives `simNet₁` or `simIn₁`. The quote can differ slightly from the real transaction. For example, on a route that spends VINU across hops, the quote keeps the trader's VINU balance unchanged while the real swap spends it in the first hop; in fork case R the quote overstated the output by 5 raw USDT in 39,501 (0.013%), well inside a normal slippage tolerance. If the first simulation still fails on a provisional limit or on the allowance, the widget shows the failure and offers to re-quote or raise the slippage tolerance; it never widens a limit on its own.
3. **Final limits.** Apply the formulas to `simNet₁` or `simIn₁`, and build the final calldata and value. The limits are fixed from here on and are not recomputed from the final simulation. If the final `amountInMaximum` exceeds the allowance, ask for more allowance first.
4. **Final simulation.** Simulate that exact final transaction (see **The simulation sets the figures**). It must succeed, and it supplies the displayed estimates; the displayed limits are the fixed ones from step 3. The widget never signs calldata it hasn't simulated in its final form.

The widget refuses to build a swap whose quoted net output, `netMin`, or exact-output amount is 0 ("amount too small"). A zero minimum would let the swap pay the trader nothing.

**Minimums are gross.** The router checks the swap's `amountOutMinimum` and the fee step's `amountMinimum` against the gross output, before the fee. For a net amount `n`, the smallest sufficient gross is:

`grossFor(n) = 0` when `n = 0`, and otherwise `grossFor(n) = floor((n − 1) × 10000 / (10000 − feeBips)) + 1`.

This is the smallest gross for which `gross − floor(gross × feeBips / 10000) ≥ n`. It was checked against a brute-force search over 360,000 cases and against fork case A2. The widget sets both minimums to `grossFor(netMin)`. A rounded-up formula would also be safe, but it can reject fills that meet the trader's minimum. The protection doesn't depend on the router starting empty: the fee step charges the router's whole balance, and `balance − floor(balance × feeBips / 10000)` never decreases as the balance grows, so a pre-existing balance can only raise the trader's net.

**Exact output.** For a requested net amount `want`, the swap's `amountOut` is `grossFor(want)`, and the fee step's `amountMinimum` is the same gross. `amountInMaximum` is the limit defined above. The widget shows it as "Maximum sold", and uses it as `msg.value` for native input. Whenever the router receives the output (any fee above 0, and native output at any fee), the final step pays out the router's whole balance of the output token (`sweepTokenWithFee` and `unwrapWETH9WithFee` split it; a zero-fee `unwrapWETH9` pays it all to the trader). So `want` is the guaranteed minimum, not an exact amount: any balance the router already held is paid out too, at the same split, and the trader's share of it arrives on top of `want` (fork case P: 1 raw USDT already in the router, 10000 requested, 10001 received). The trader receives exactly `want` when the router starts empty, which is the normal case. A zero-fee ERC-20 swap pays the trader directly, so it never touches the router's balance and has no surplus.

**Fee amount.** The fee is charged on the router's whole balance of the output token when the fee step runs: the swap's gross output plus any balance the router already held (normally none).

- The widget shows `floor((simGross + existing) × feeBips / 10000)`, marked "≈", in both modes. `simGross` is the simulated gross output (`grossFor(want)` for exact output), and `existing` is the router's balance of the output token (WVC for native output), read at the simulation's block.
- The amount is an estimate in both modes, because the router's balance, and for exact input the gross, can change before the transaction lands. What the trader signs is guaranteed: the rate, the payee, and the net minimum or maximum sold.
- When the fee rounds to 0, nothing is transferred.

**Display before signing.** On the confirmation step, before the swap button enables, the widget shows:

- an "Integrator fee" row with the percentage, to two decimals, and the estimated amount of the output token, set by the embedding site (see **Configuration transport in iframe mode**);
- the payee, shortened, with a link to it on the explorer;
- "You receive", net of the fee: for exact input, "≈" `simNet`; for exact output, the requested amount. When the router receives the output and already holds some of it (`existing` above 0), a separate "≈" surplus row shows the trader's share of that balance: `net(simGross + existing) − net(simGross)` for exact input and `net(grossFor(want) + existing) − want` for exact output, where `net(x) = x − floor(x × feeBips / 10000)` (for zero-fee native output, all of `existing`). Surplus never enters either limit: exact input uses `simNet₁`, and exact output uses `simIn₁`;
- the signed limit: "Minimum received", net of the fee, for exact input, or "Maximum sold" for exact output.

The exchange rate shown is net of the fee. The fee and payee rows are present whenever `feeBips` is above 0, and "You receive" and the signed limit always are; the integrator can't hide any of them through configuration.

**Quotes and simulation.**

- **Quotes choose the route.** The quoter executes `pool.swap`, so a `tx.origin`-keyed fee manager prices a quote for whoever `tx.origin` is. Before a wallet connects, the widget may show indicative quotes from no particular address. Once a wallet connects, every quote is an `eth_call` from the trader's address, refreshed on connect and before confirmation. An anonymous quote can differ for a trader who is eligible for a discount.
- **The simulation sets the figures.** Before asking the wallet to sign, the widget runs `eth_call` on the exact final transaction it will send (step 4 of **Limits from slippage**), from the trader's address, with the same value. It pins the simulation and the router balance read to the same block. The confirmation's estimates come from that simulation:
  - an exact-input method returns its output, which gives `simGross`, and `simNet = simGross − floor(simGross × feeBips / 10000)`. The same rule gives `simNet₁` in step 2. Both come from the swap's own return value, never from the router's balance, so a balance the router already held can't raise the signed minimum above what the swap itself delivers;
  - an exact-output method returns its input (`amountIn`), which gives `simIn` (and `simIn₁` in step 2). Its output is the signed `amountOut`.

  Where the simulation and a quote disagree, the simulation wins. One example is a route that spends VINU across hops (fork case R).
- **Decoding.** The simulation succeeds only if its result decodes as `multicall`'s `bytes[]`. Some client libraries hand back a revert's empty data (`0x`) as if it were a result: ethers v5 against Hardhat does, which is why fork case F decodes.
- **Failure.** On failure, the widget shows the decoded reason when there is one, and otherwise a plain "this swap would fail" message. `Multicall` drops revert data shorter than a reason string. The wallet does not open. This catches a payee that can't receive native VC, slippage beyond the limit, a fee above the cap, and a missing allowance.
- **What is fixed.** The confirmation is bound to the account, chain, router, calldata and value of the final simulated transaction. The calldata includes the route, the fee rate, the payee, the limits and the deadline. If any bound field would change before submission, for any reason, the confirmation is void: the widget rebuilds and simulates the transaction, and the trader confirms again.
- **One block for the limits.** Steps 2 to 4 of **Limits from slippage** run against one pinned block, so the final simulation returns the same swap figures as the first, and the signed limits match the displayed estimates under the chosen tolerance. If an approval transaction is sent between them, the widget restarts at step 2 on a block after the approval.
- **Refreshing.** While the confirmed transaction stays byte-identical, the widget may re-simulate that same transaction on newer blocks and update only the displayed estimates (the expected output, the fee amount, any surplus) in place, without a new confirmation. After each refresh the widget applies the limit formulas, with their rounding, to the refreshed estimate. If that gives a tighter limit than the signed one (a higher net minimum for exact input, a lower `amountInMaximum` for exact output), the widget rebuilds the transaction from step 1, which voids the confirmation. If it gives the same or a looser limit and the re-simulation succeeds, the confirmed transaction stands. Whatever the refresh cadence, the widget runs one such re-simulation on the latest block immediately before calling `eth_sendTransaction`, with the same tighter-limit and failure rules. So at the last refresh before the wallet request, the signed limit is no looser than the tolerance the trader chose; the price can still move while the wallet prompt is open. If the re-simulation fails, for example because the price moved past a signed limit or the deadline passed, the widget must build a new transaction, which voids the confirmation as above. A transaction is stale if it wasn't re-simulated successfully just before the wallet request; a stale or unconfirmed transaction is never submitted.

**`tx.origin` and the VINU discount.**

- **Identity is preserved.** The trader's wallet sends the transaction, so `tx.origin` is the trader. Every `tx.origin`-keyed fee manager (TieredDiscount on the legacy pools today, and on current-factory pools if the pilot enables it) sees the same trader as on VinuSwap's own swap route. Fork case N shows a tier-0 holder gets the same discounted gross with and without the referral fee. The referral fee is computed by the router on the output and is never discounted.
- **Pricing is balance-dependent.** `computeFeeFor` reads the trader's VINU balance when each pool prices its swap. Two consequences follow.
  - **Inputs:** on a multi-hop route that spends VINU, an early hop can lower the trader's balance below a tier before a later hop is priced. That happens with or without the referral fee, but the quote misses it, because the quoter reverts each hop and never moves the trader's VINU (fork case R: quote 39501, real swap 39496 raw USDT gross with or without the fee). The simulation catches it.
  - **Outputs:** on a multi-hop exact-output route whose output is VINU, VinuSwap's referral-free route pays the VINU to the trader before the inner hops are priced. The fee step needs the router to receive it, so a trader just below a tier can miss the inner-hop discount (fork case O: 36315 against 36311 raw USDT). With a fee above 0, the quote already prices it that way, because the quoter never pays the trader either: the widget's quote equals the widget's swap, and only VinuSwap's referral-free route is cheaper (fork case O2: 39438 raw USDT for the quote of `grossFor(want)` and for the widget swap, 39433 referral-free for the same gross). A zero-fee ERC-20 widget swap pays the trader directly, like the referral-free route, so there it can cost slightly less than its quote; the simulation sets the figures either way.

  The widget's simulation captures both effects, because it executes the exact transaction from the trader's address. So the displayed figures and limits already include them, and no extra handling is needed beyond **The simulation sets the figures** and the two-simulation order in **Limits from slippage**.
- **The trader's wallet must send the transaction.** The widget must not route swaps through a relayer, bundler or vendor smart account. Those submit the transaction themselves, which moves `tx.origin` off the trader and costs them the discount (ADR 0002). A self-sent EIP-7702 delegation keeps `tx.origin`, as ADR 0002 notes.
- **Only wallets that send the simulated transaction themselves.** The simulation calls the router from the trader's address, so it matches the real transaction only when that address sends it directly: an EOA, or an EOA with a self-sent EIP-7702 delegation (its code is the 23-byte `0xef0100 ‖ address` designator). A contract wallet such as a Safe executes an outer transaction with a different sender, `tx.origin`, calldata and path, which the widget doesn't simulate or show. So when the connected account has any other code, the widget doesn't offer the swap and says so; supporting such wallets would need simulating and confirming the outer transaction, which is out of scope here. A designator alone doesn't prove a direct send, because a 7702-delegated account can also be driven through a sponsor or bundler. So the widget submits only through the wallet's direct-send path, `eth_sendTransaction` from the connected account with the simulated chain, `to` (the chosen router), calldata and value, and never through batched, sponsored or bundled paths (for example EIP-5792 `wallet_sendCalls` or paymaster capabilities). A wallet that offers only such paths is refused, even when the account carries a valid designator. A wallet that relays a direct-send request internally is beyond what a page can observe; there the signed limits still protect the trader, but the discount may differ. A fee-taking wrapper contract would also have kept `tx.origin`. The discount is not why that option was rejected.

**Allowances.** ERC-20 inputs are approved to the chosen route's router, the same spender VinuSwap's own swap route uses for that pool, so a trader's existing allowance works. The widget introduces no new spender.

**Attribution record.** The swap transaction itself is the record.

- **ERC-20 output, fee above 0:** the receipt holds `Transfer(from = chosen router, to = feeRecipient, value = fee)` from the output token. A fee that rounds to 0 emits no transfer.
- **Native VC output:** there is no transfer log. The fee is `floor(wad × feeBips / 10000)`, where `wad` is the first WVC `Withdrawal(src = chosen router)` in the receipt's log order, and `feeBips` and `feeRecipient` are decoded from the `unwrapWETH9WithFee` call in the `multicall` input (fork case B). A transaction trace shows the same internal transfer when the computed fee is positive; a positive rate that rounds the fee down to 0 makes no transfer (`PeripheryPaymentsWithFee.sol`). A zero-fee native swap uses plain `unwrapWETH9`, which has neither argument: its integrator fee is 0. The first withdrawal is the outer one: `unwrapWETH9WithFee` withdraws before it pays the fee recipient or the trader (`PeripheryPaymentsWithFee.sol`, lines 29–32), and the widget's swap steps before it withdraw nothing, so a later `Withdrawal(src = chosen router)` can only come from a call made during a payment, such as a contract fee recipient swapping to native VC through the same router when it is paid.
- **Balance changes:** the payee's balance change equals the fee only for a passive payee. A splitter that forwards VC at once shows no net change. Test fixtures therefore use a passive payee, and attribution uses the logs and decoded input above.

F-WIDGET and the owner's check in VinuSwap-Frontend#166 use these.

**Guarantees and their scope.** The router caps the fee step and checks the minimum. It does not bind the swap's recipient, and it does not force the remainder to the trader. So the 1% cap and the net minimum protect the trader only when the transaction has the shape above. VinuSwap's own code builds that shape: the iframe mode (`/embed`) and the published SDK, unmodified.

A site that runs modified code can ask the wallet to sign any calldata, for example a swap that pays the whole output to another address (fork case I), exactly as any web page can ask a wallet to sign any transaction. No fee mechanism removes that risk, and a wrapper contract wouldn't either, because a malicious page need not call it. There, the trader's protection is their wallet's display of what it signs.

So the official widget's guarantee is on chain, and the display is the disclosure.

## Testing Decisions

- **Seam.** Test at the widget's public boundary: configuration in, the signed `multicall` and on-chain balances out. Don't test internal helpers.
- **Successful widget swaps (fork).** F-WIDGET's tests run against a local fork of chain 207, as its brief already requires, and assert balance deltas and receipts, not calldata strings. The cases mirror evidence cases A to E and J to M, with a passive payee and a 10-minute deadline:
  - exact input and exact output;
  - single and multi-hop;
  - native in and out;
  - zero fee with ERC-20 and native output;
  - a legacy-router route.

  The pass conditions are:
  - the payee's delta equals `floor(gross × feeBips / 10000)`, with the router starting empty;
  - the trader's delta is at least the displayed net minimum, or exactly the requested amount for exact output with the router starting empty;
  - the router's balance of every touched token, intermediates included, and of VC, is 0 afterwards;
  - for exact input, the gross output equals the simulation and the same swap without a referral, from a snapshot;
  - for exact output, the input spent equals the simulated input, and the referral-free control asks for the same gross;
  - for native output, the fee recomputed from the receipt and the decoded input equals the payee's delta.
- **Re-entrant fee recipient (fork).** With a contract fee recipient that, when paid VC, makes its own native-output swap through the same router, a native-output widget swap's receipt has two `Withdrawal(src = router)` logs, and attribution uses the first, the outer withdrawal, so the recomputed fee equals `floor(outer wad × feeBips / 10000)`.
- **Non-empty router (fork).** With the router pre-seeded with some of the output token, an exact-output swap with a fee pays the payee `floor((gross + existing) × feeBips / 10000)`, the trader the rest (at least `want`), and leaves the router empty (case P). A zero-fee native exact output pays the trader `want` plus the pre-seeded WVC and leaves the router empty; a zero-fee ERC-20 exact output pays the trader exactly `want` and leaves the pre-seeded balance in the router, and neither shows a surplus row it doesn't pay.
- **Exact-output quoting (unit or fork).** Every exact-output candidate is quoted for `grossFor(want)`; in the live shape above (10000 raw USDT at 50 bips), the provisional maximum lets the first simulation succeed.
- **Partial fill (fork).** A route whose quote ends at the price limit is detected, and a partial fill that still meets the net minimum spends less than the input amount and returns the rest (case Q). Multi-hop cases where a later hop fills partly, and where the first hop and a later hop both fill partly, return the unspent input and each intermediate token, and the result screen reports each separately with the amount spent.
- **Quote and simulation disagree (fork).** In case R's shape (VINU input across two hops, trader at a tier), the test asserts that the first simulation's gross output is below the quoted gross output (39496 against 39501 in case R), so `simNet₁` is below the quote's net output (39299 against 39304), that provisional limits from the quote with a 0.5% tolerance let the first simulation succeed, and that the final limits come from `simNet₁`.
- **Discount (fork).** A tier-0 VINU holder on a legacy pool gets the same gross with and without the referral fee (case N).
- **Configuration rejection (unit).** Each invalid `feeBips` and `feeRecipient` listed above is refused before any transaction is built, with an error naming the field. That includes a fee above 100, each router as payee, the trader as payee, and a route token as payee.
- **Transport (unit).** `/embed` as a top-level page, and `/`, ignore referral fields in the URL. Framed `/embed` honours them and labels the fee as set by the embedding site. The embed script keeps `feeRecipient`'s case, and refuses referral fields in button mode.
- **Simulation and route (unit or fork).**
  - A transaction that reverts with empty data counts as a failed simulation, and the wallet does not open.
  - The transaction the wallet is asked to sign is byte-identical, in calldata and value, to the final simulated one.
  - A refreshed simulation that fails the signed limits forces a new confirmation, and so does any change to a bound field (for example the fee rate with the same payee). A refresh whose formulas give a tighter limit than the signed one forces a rebuild and a new confirmation, in both modes and at the rounding boundary (one unit tighter); a refresh that gives the same or a looser limit keeps the confirmed calldata unchanged. If the price improves enough to tighten a limit after confirmation, with no refresh in between, the submit attempt re-simulates, rebuilds and asks for a new confirmation instead of opening the wallet.
  - With VC pre-seeded in the router, a native-input swap's result screen reports VC spent as the value minus the refund from `trace_transaction` (which includes the pre-seeded VC), not the `Deposit` amount; with more VC pre-seeded than the swap uses, it shows a net VC credit and the swap input separately; with the trace expired and the explorer's raw trace showing the refund frame, it shows the same figures as from the trace; with both unavailable, or with the trace unavailable and the raw trace lacking the refund frame (empty, 50 frames, or listing every step and the WVC deposit but no child under `refundETH`), it shows only the swap input used, never a refund of 0; a router → trader VC call with the right recipient and value but under an `unwrapWETH9` step, not under `refundETH`, is not taken as the refund; a trace whose `refundETH` frame reports `subtraces` 1 but omits the child is rejected, and so is a well-formed trace with no refund child when the value exceeds the receipt's deposits (100 VC sent, 90 VC deposited), and a refund figure below value minus deposits; the paginated internal-transactions list is never read; a reverted receipt shows a failed swap with only gas spent, even though its internal calls are listed; with an initially empty router and the input fully spent, a complete trace with no refund call gives a refund of 0 and VC spent equal to the value. A WVC (ERC-20) input with enough native VC pre-seeded in the router to cover it shows 0 WVC spent (no `Transfer` from the trader) and the pool's input separately.
  - With the router pre-seeded, the exact-input and exact-output surplus rows show the amounts the fork swap then pays above the estimate.
  - A route whose quoted `sqrtPriceX96After` sits at the price limit is declined.
  - A zero minimum is refused.
- **Display test.** The fee row's amount equals the amount the fork swap pays the payee from the simulated state, and the rows render before the swap button enables.
- **Disclosure visibility (browser).** In a cross-origin iframe, the swap button stays disabled until every applicable disclosure row is fully in view (no fee or payee row at zero fee, and a zero-fee widget still enables), and a row collapsed to zero area keeps it disabled, whether it starts collapsed or collapses after the button was enabled, and a row going visible → collapsed → restored re-enables the button only after a fresh full-visibility entry; a row clipped while the pre-send simulation is pending keeps the wallet closed, including when the clipping happens just before the simulation returns and before the observer would next report; hiding the tab while the fresh observation is pending and restoring it later doesn't open the wallet from the old attempt; a passing fresh entry delivered after the attempt's deadline, or while the document is hidden, doesn't open the wallet; a re-render that restarts the observation doesn't extend the deadline; a passing entry queued for the previous render's observer and delivered after a re-render clips a row, before the new observer reports, doesn't open the wallet; a refreshed estimate that wraps and clips a required row keeps the wallet closed; the test clips one row with the host page's iframe size and scrolls rows out of and back into view, and checks the button follows.
- **Wallet type and send path (unit).** An account with contract code other than an EIP-7702 designator is not offered the swap; an EOA and a 7702-delegated EOA are. The widget submits only `eth_sendTransaction` from the connected account with exactly the simulated chain, `to`, calldata and value; a wallet that offers only a batched, sponsored or bundled path is refused even when the account carries a valid designator.
- **Router behaviour (this spec's evidence, not widget tests).** Cases F to I show what the routers themselves do: a fee above the cap, a gross minimum above the balance, the router as payee, and arbitrary calldata. The widget never builds them, so its suite doesn't repeat them.
- **Prior art.** The fork simulations behind evidence item 6 are recorded in this spec's PR, scripts included. In this repo, the `*WithFee` cases in `test/periphery/SwapRouter.spec.ts` build the same `multicall` (swap to the router, then the fee step) against a local deployment.

## Out of Scope

- A VinuSwap share of integrator fees. It would need a new contract, and none is planned.
- Input-side fees, and fees in a token other than the output token.
- Fee granularity finer than one basis point.
- Standing builder approvals in Hyperliquid's style.
- An off-chain attribution or payout service.
- Earnings dashboards for integrators. The on-chain transfers are the record, and any indexer can read them.
- Contract wallets such as a Safe. The widget doesn't offer them the swap (see **Only wallets that send the simulated transaction themselves**).
- Fee-on-transfer output tokens. Uniswap v3-style pools don't support them, and the widget's token list follows the registry.

## Further Notes

- **Follow-on tickets: none.** The mechanism needs neither a contract nor an off-chain service, on any of the three routers. Its implementation is F-WIDGET (VinuSwap-Frontend#149), and the mainnet check is VinuSwap-Frontend#166, both already on the map. #166 carries one step and acceptance criterion from this spec in its body: step 5 captures the trace of one refunding native-VC widget swap, and the refund-path criterion defines the frame it must show. They cite this spec's **Partial fills** section. This decision confirms the retirement of VinuSwap-Backend#35, the fee-contract audit and deploy ticket.
- **Map record.** The tracker's map-update rule has the dispatcher edit map bodies, after the ticket closes (VinuSwap-Frontend `docs/agents/issue-tracker.md`, "Map updates"). When #34 closes, the dispatcher records this decision, with a link to this spec, under the Phase 4 map's (VinuSwap-Frontend#169) **Decisions so far**.
