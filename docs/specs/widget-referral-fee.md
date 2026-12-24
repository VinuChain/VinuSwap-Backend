# Spec: the widget referral fee

Status: decided, 2026-12-24. Ticket: [VinuSwap-Backend#34](https://github.com/VinuChain/VinuSwap-Backend/issues/34) (W-SPEC). Consumer: [VinuSwap-Frontend#149](https://github.com/VinuChain/VinuSwap-Frontend/issues/149) (F-WIDGET), with the owner's mainnet check in [VinuSwap-Frontend#166](https://github.com/VinuChain/VinuSwap-Frontend/issues/166).

## Decision

Sites that embed the VinuSwap widget earn their referral fee through a mechanism that **already exists in the live SwapRouter**: `sweepTokenWithFee` and `unwrapWETH9WithFee`, called in the same `multicall` as the swap. Nothing new is needed:

- **No new contract.** That means no audit, deploy, source-verify or registry tickets.
- **No off-chain attribution service.** That means no records, reconciliation or payout tickets.

The only implementation work is in F-WIDGET, which this spec constrains.

| Question | Answer |
| --- | --- |
| Mechanism | The existing SwapRouter `0x48f450475a8b501A7480C1Fd02935a7327F713Ad`. The swap pays its output to the router, and then `sweepTokenWithFee` (ERC-20 output) or `unwrapWETH9WithFee` (native VC output) splits it between the trader and the integrator, all in one `multicall` transaction. |
| Fee cap | 1% (100 bips). The router enforces it on the fee step with `require(feeBips > 0 && feeBips <= 100)`. The widget accepts 0 to 100 bips, and 0 means no fee. The cap protects the trader when the transaction has the shape this spec defines (see **Guarantees and their scope**). |
| Fee unit and side | Whole basis points, taken from the swap's **output** token, rounded down. |
| Payee | One address per integrator, set in the widget's configuration and paid in the same transaction. VinuSwap takes no share. |
| Shown before signing | The fee as a percentage and as an amount of the output token, the payee address, the net amount and net minimum the trader receives, and for exact-output swaps the maximum the trader sells. The widget simulates the exact transaction and reconciles the result with these figures before it asks the wallet to sign. |
| `tx.origin` and VINU discount | Neither changes. The trader's own wallet sends the `multicall`, so `tx.origin` stays the trader. The VINU discount applies to the pool's swap fee only, never to the referral fee. |

## Problem Statement

A site owner who embeds the VinuSwap swap widget wants to earn a share of the swaps their visitors make, so the widget is worth embedding. A trader using the widget on a third-party site wants to know exactly what they pay that site before they sign, and wants no more than an agreed maximum to be taken. VinuSwap wants this without adding contract risk, a new audit, or an off-chain payout operation it would have to run.

## Solution

The integrator puts their fee (in basis points, up to 1%) and their payee address in the widget's configuration. The widget then builds every swap as one router `multicall`: the swap step pays its output to the router, and a fee step then sends the trader their share and the integrator theirs, in the same transaction. The trader sees the fee, the payee and what they will receive before they sign. If the fee is above 1%, or the trader would receive less than their displayed net minimum, the whole transaction reverts and no funds move. The integrator is paid at once, on chain, with nothing to claim.

## Evidence

All on-chain reads were taken from `https://rpc.vinuchain.org` (chain 207) on 2026-12-24, at blocks 15716274 to 15716438.

1. **The live router carries the fee functions.** The SwapRouter's runtime code (10636 bytes, keccak `0x721795153f65179b6ab6671f337d8ca43994a865779afd36a6e698cec2b400e5`, which matches `docs/deployments/vinuchain-207.json`) dispatches the following selectors. Its `factory()` is `0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe` and its `WETH9()` is WVC `0xEd8c5530a0A086a12f57275728128a60DFf04230`.

   | Function | Selector |
   | --- | --- |
   | `sweepTokenWithFee` | `0xe0e189a0` |
   | `unwrapWETH9WithFee` | `0x9b2c0a37` |
   | `multicall` | `0xac9650d8` |
   | `refundETH` | `0x12210e8a` |
   | `exactInputSingle` | `0x414bf389` |
   | `exactInput` | `0xc04b8d59` |
   | `exactOutputSingle` | `0xdb3e2198` |
   | `exactOutput` | `0xf28c0498` |

2. **The cap is enforced live.** An `eth_call` of each fee function on the live router succeeds with `feeBips` set to 1, 50 or 100. It reverts with `feeBips` set to 0, 101 or 10000. The same call wrapped in `multicall` also succeeds.
3. **The fee code is upstream Uniswap code.** `PeripheryPaymentsWithFee.sol` and `PeripheryPayments.sol` are source-identical to `@uniswap/v3-periphery` 1.4.4 (`scripts/check_periphery_purity.js` passes, and a `diff` of the fee file against the package is empty). `SwapRouter.sol` itself has no upstream counterpart in that package; the purity check pins its sha256, and it inherits the payments code unchanged. The repo's own router tests already cover both fee functions (`test/periphery/SwapRouter.spec.ts`, `*WithFee`).
4. **The router is source-verified.** The explorer API (`https://mainnet.vinuexplorer.org/api/v2/smart-contracts/0x48f450475a8b501A7480C1Fd02935a7327F713Ad`) returns `is_fully_verified: true`, with `PeripheryPaymentsWithFee.sol` among its sources. The deployment record's older line that no contract is verified is stale, and its correction is tracked in [VinuSwap-Backend#66](https://github.com/VinuChain/VinuSwap-Backend/issues/66).
5. **Nobody can change or pause it.** The router has no owner, pause or upgrade function: the selectors for `owner()`, `transferOwnership(address)`, `pause()` and `upgradeTo(address)` are absent from its code. The fee rule can't change after the widget ships.
6. **Fork simulation.** All 19 checks passed, with a 50-bip fee, a passive payee (an address with no code), and the step order this spec requires (fee step last). The runs used local Hardhat forks of chain 207 forked from mainnet blocks 15716695 (cases A to C) and 15716708 (cases D to I). The public RPC prunes old state within about 100 seconds, so the cases ran as two short runs, each on a fresh fork.
   - **A. Native VC in, USDT out, exact input,** with `refundETH` before the fee step. The gross output (87911 raw USDT) equals the quoter's quote, the simulated swap's return value and the same swap without a referral, so the pool fee and price are unchanged. The fee was `floor(gross × 50 / 10000)` = 439, and the trader received 87472, above the net minimum. The router kept no USDT, WVC or VC, and the receipt holds `Transfer(router → payee, 439)`.
   - **A2.** The gross-minimum formula below, applied to the net the trader received, gives exactly the gross delivered. It is the smallest sufficient gross.
   - **B. USDT in, native VC out,** through `unwrapWETH9WithFee`. The payee's fee equals `floor(wad × feeBips / 10000)`, where `wad` comes from the WVC `Withdrawal(src = router)` event, and `feeBips` and the payee are decoded from the transaction's `multicall` input. The router keeps nothing.
   - **C. Exact output.** For a net 10000 raw USDT, the formula asks the pool for a gross of 10050. The simulated swap's return value is its input in VC, and it equals the quoter's input. The trader got exactly 10000 and the payee 50. The VC spent equalled the quoted input, below `amountInMaximum`, and `refundETH` left no VC in the router.
   - **D. Multi-hop exact input,** WVC → VINU → VIN, with the intermediate VINU swept to the trader before the fee step. The gross equals the quote and the fee is `floor(gross × 50 / 10000)`. The router keeps no VIN, no intermediate VINU, and no WVC or VC.
   - **E. Zero fee.** There is no fee step, the payee is untouched, and the router is clean.
   - **F.** A fee of 101 bips fails the simulation, and the sent swap reverts with no funds moved.
   - **G.** A fee step whose `amountMinimum` is above the gross balance reverts.
   - **H.** If the payee is the router itself, the fee stays in the router, where anyone can sweep it with `sweepToken`.
   - **I.** Calldata of a different shape can send the whole output to another address, while a 1% fee step on the empty remainder still succeeds. The router's cap bounds the fee step only.
7. **The discount reads `tx.origin`.** `TieredDiscount.computeFee` calls `computeFeeFor(fee, tx.origin)`. The repo's tests prove that this holds through router → pool → OverridableFeeManager: an EOA that holds the discount token is discounted, and a calling contract that holds it is not (`test/vinuswap-deltas.spec.ts`, "TieredDiscount follows tx.origin through router -> pool -> OverridableFeeManager"). The live `OverridableFeeManager.defaultFeeManager()` is NoDiscount `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be`, and the USDT/WVC pool has no override, so the VINU discount is off today. The Phase 5 discount pilot would switch it on. VinuSwap-Frontend ADR 0002 already relies on `tx.origin` staying the trader's EOA.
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
   - a new approval target, because traders' existing allowances to the router don't carry over;
   - new attack surface.

   It would not protect traders from a malicious page either, because such a page need not call it (evidence case I). None of those gains is needed to meet F-WIDGET's acceptance criteria. Rejected.
2. **Off-chain attribution.** The widget would submit attribution records, and VinuSwap would reconcile them against swaps and pay integrators. Nothing enforces it on chain, so integrators must trust VinuSwap to pay. It needs a service, deduplication, reconciliation and a recurring payout operation that the owner would sign. Rejected.
3. **No referral fee.** This defeats the purpose of F-WIDGET. Rejected.

## User Stories

1. As an integrator, I want to set a referral fee in basis points in the widget's configuration, so that I earn from swaps on my site.
2. As an integrator, I want to set the payee address that receives my fee, so that I can use a treasury or splitter contract instead of my deployer key.
3. As an integrator, I want the fee paid in the same transaction as the swap, so that I don't have to claim, invoice or trust anyone.
4. As an integrator, I want the widget to refuse a fee above 100 bips at configuration time, so that I find my mistake before a trader's swap reverts.
5. As an integrator, I want the widget to refuse an invalid payee (the zero address, the router, WVC, or either token of the swap), so that my fees are never lost or left sweepable.
6. As an integrator, I want to set the fee to 0, so that I can embed the widget without charging.
7. As an integrator, I want my earnings to be visible on chain, so that I can account for them without a VinuSwap report.
8. As a trader, I want to see the integrator's fee as a percentage and as an amount of the token I receive, before I sign, so that I know what I pay.
9. As a trader, I want to see who receives the fee, so that I can check it is the site I am on.
10. As a trader, I want the amount I receive and my minimum received to be shown after the fee, so that the numbers I approve are the numbers I get.
11. As a trader, I want a swap that would pay me less than my displayed net minimum to revert, so that slippage plus the fee can't take more than I accepted.
12. As a trader using the official widget, I want its fee to be capped at 1% on chain, so that even a misconfigured embed can't charge me more.
13. As a trader, I want my VINU discount on the pool fee to work the same through the widget as on VinuSwap, so that using a partner site doesn't cost me my discount.
14. As a trader, I want to keep using the router allowance I already gave VinuSwap, so that the widget doesn't ask me to approve a new contract.
15. As a trader paying or receiving native VC, I want the widget to handle wrapping, unwrapping and refunds in one transaction, so that I don't end up holding WVC or leave VC behind.
16. As a trader asking for an exact output amount, I want to receive at least that amount after the fee, and to see and cap what I sell for it, so that exact-output swaps keep their meaning.
17. As a trader, I want the widget to simulate the transaction before my wallet opens, so that I am never asked to sign a swap that will revert or that differs from what I was shown.
18. As the owner, I want no new contract and no payout operation, so that the referral fee adds no audit cost, signing duty or treasury liability.
19. As the owner, I want to check one mainnet widget swap's fee from its transaction alone, so that I can run VinuSwap-Frontend#166's smoke without a back office.
20. As a VinuSwap maintainer, I want the fee rule to live in an immutable, ownerless contract, so that no key compromise can change it.

## Implementation Decisions

These bind F-WIDGET.

**Widget configuration.** It has two referral fields:

- `feeBips`: an integer from 0 to 100. The default is 0.
- `feeRecipient`: an EIP-55 address, required when `feeBips` is above 0.

The widget refuses to start, with an error naming the field, if:

- `feeBips` is not an integer in that range;
- `feeRecipient` is missing while `feeBips` is above 0;
- `feeRecipient` is not checksummed;
- `feeRecipient` is the zero address, the SwapRouter or WVC.

At quote time it also refuses a `feeRecipient` that equals either token of the swap.

**Transaction shape.** Every widget swap is one call to the SwapRouter's `multicall`, sent by the trader's own wallet (bring-your-own, per ADR 0002).

The swap's final recipient, for all four swap methods:

- **The trader** when the fee is 0 and the output is an ERC-20 token.
- **The router** otherwise: whenever the fee is above 0, and for native VC output at any fee, because the router must unwrap the WVC.

Step order inside the `multicall`:

1. The swap.
2. For multi-hop exact input, a `sweepToken(token, 0, trader)` for each intermediate token.
3. For native VC input, `refundETH()`.
4. The fee step, or plain `unwrapWETH9(netMin, trader)` for zero-fee native output.

The fee step always comes last, after the refund and every intermediate balance have been returned to the trader. The fee step pays the payee before the trader, and a payee contract can re-enter the router (for example through `refundETH` or `sweepToken`, which pay whoever calls them). Run last, it finds only the trader's remaining output. The router must deliver that output right after the fee (`PeripheryPaymentsWithFee`), so if a re-entering payee takes it, the delivery fails and the whole transaction reverts.

The fee step:

- **Fee above 0, ERC-20 output:** `[swap with recipient = router, sweepTokenWithFee(tokenOut, grossMin, trader, feeBips, feeRecipient)]`.
- **Fee above 0, native VC output:** `[swap with tokenOut = WVC and recipient = router, unwrapWETH9WithFee(grossMin, trader, feeBips, feeRecipient)]`.
- **Fee of 0:** no fee step. For ERC-20 output the swap pays the trader directly, and for native output plain `unwrapWETH9` pays the trader. The router reverts on `feeBips` = 0, so the widget must never send it.

The swap step:

- **Single hop** (`exactInputSingle`, `exactOutputSingle`): `recipient` is the final recipient above, and `sqrtPriceLimitX96` is 0. With a limit of 0, an exact-input swap spends the whole input unless the pool runs out of liquidity, and `exactOutputSingle` reverts unless it delivers the full amount.
- **Multi-hop exact input** (`exactInput`): the path runs from `tokenIn` to `tokenOut`. The router holds each intermediate output between hops and pays the last hop's output to `recipient`. The intermediate sweeps (step 2) mean a hop that runs out of liquidity can't leave the trader's tokens in the router. Fork case D shows nothing is left after a full fill.
- **Multi-hop exact output** (`exactOutput`): the path is reversed, from `tokenOut` to `tokenIn`. The output swap runs first and pays `recipient`, and each earlier hop is paid inside nested callbacks.

Native VC input:

- `msg.value` is the exact input amount, or `amountInMaximum` for exact output.
- Every native-input swap includes `refundETH()` (step 3). The router wraps only the VC a swap actually uses, and any unspent VC left in it could be taken by anyone's `refundETH`.

**Minimums are gross.** The router checks the swap's `amountOutMinimum` and the fee step's `amountMinimum` against the gross output, before the fee. For a net amount `n`, the smallest sufficient gross is:

`grossFor(n) = 0` when `n = 0`, and otherwise `grossFor(n) = floor((n − 1) × 10000 / (10000 − feeBips)) + 1`.

This is the smallest gross for which `gross − floor(gross × feeBips / 10000) ≥ n`. It was checked against a brute-force search over 360,000 cases and against fork case A2. The widget sets both minimums to `grossFor(netMin)`, where `netMin` is the net minimum it displays. A rounded-up formula would also be safe, but it can reject fills that meet the trader's minimum. The protection doesn't depend on the router starting empty: the fee step charges the router's whole balance, and `balance − floor(balance × feeBips / 10000)` never decreases as the balance grows, so a pre-existing balance can only raise the trader's net.

**Exact output.** For a requested net amount `want`:

- the swap's `amountOut` is `grossFor(want)`, and the fee step's `amountMinimum` is the same gross;
- `amountInMaximum` is the quoter's input for that gross output plus the trader's slippage tolerance;
- the widget displays that maximum as "Maximum sold", and uses it as `msg.value` for native input.

**Fee amount.**

- The fee is charged on the router's whole balance of the output token when the fee step runs: the swap's gross output plus any balance the router already held (normally none).
- For exact output, the gross is fixed, so the fee is `floor((grossFor(want) + existing) × feeBips / 10000)`, where `existing` is that pre-existing balance, read during simulation. It is exact for the simulated state.
- For exact input, the gross can move within slippage, so the fee shown is an estimate, `floor((quotedGross + existing) × feeBips / 10000)`, marked "≈".
- What the trader signs is guaranteed: the rate, the payee and the net minimum.
- When the fee rounds to 0, nothing is transferred, and the widget shows 0.

**Display before signing.** On the confirmation step, before the swap button enables, the widget shows:

- an "Integrator fee" row with the percentage, to two decimals, and the amount of the output token ("≈" for exact input);
- the payee, shortened, with a link to it on the explorer;
- "You receive", net of the fee;
- "Minimum received", net of the fee, for exact input, or "Maximum sold" for exact output.

The rate it shows is the rate after the fee. The rows are present whenever `feeBips` is above 0, and the integrator can't hide them through configuration.

**Quotes and simulation from the trader's address.** The quoter executes `pool.swap`, and a `tx.origin`-keyed fee manager prices that swap for whoever `tx.origin` is. So every quoter call, initial and refreshed, is an `eth_call` from the trader's address. Once the discount pilot is on, an anonymous quote can disagree with the trader's simulation for a trader who is eligible for a discount.

**Simulation.** Before asking the wallet to sign, the widget runs `eth_call` on the exact transaction it will send, from the trader's address, with the same value.

- The simulation succeeds only if its result decodes as `multicall`'s `bytes[]`. Some client libraries hand back a revert's empty data (`0x`) as if it were a result: ethers v5 against Hardhat does, which is why fork case F decodes.
- On failure, the widget shows the decoded reason and does not open the wallet. This catches a payee that can't receive native VC, slippage beyond the minimum, a fee above the cap, and a missing allowance.
- The widget compares the swap step's return value, from the `multicall` results, with the matching quoted figure:
  - an exact-input method returns its output, so the widget compares it with the quoted gross output;
  - an exact-output method returns its input (`amountIn`), so the widget compares it with the quoted input. Its output is the signed `amountOut`.
- It also reads the router's balance of the output token (WVC for native output) before the swap, because the fee step splits the router's whole balance: a pre-existing balance never lowers either share, and can raise either one (see **Fee amount**).
- If the simulated figures differ from the displayed ones, or the quote is a stale quote, the widget refreshes the figures and asks the trader to confirm again.

**`tx.origin` and the VINU discount.** The trader's EOA sends the transaction, so `tx.origin` is the trader. Any `tx.origin`-keyed fee manager (TieredDiscount, if the pilot enables it) prices the pool fee exactly as on VinuSwap's own swap route. The referral fee is computed by the router on the output and is never discounted.

The widget must not route swaps through a relayer, bundler or smart account. That would move `tx.origin` off the trader and cost them the discount (ADR 0002). A fee-taking wrapper contract would also have kept `tx.origin`. The discount is not why that option was rejected.

**Allowances.** ERC-20 inputs are approved to the SwapRouter, the same spender as VinuSwap's own swap route, so a trader's existing allowance works. The widget introduces no new spender.

**Attribution record.** The swap transaction itself is the record.

- **ERC-20 output, fee above 0:** the receipt holds `Transfer(from = SwapRouter, to = feeRecipient, value = fee)` from the output token. A fee that rounds to 0 emits no transfer.
- **Native VC output:** there is no transfer log. The fee is `floor(wad × feeBips / 10000)`, where `wad` is the WVC `Withdrawal(src = SwapRouter)` in that transaction, and `feeBips` and `feeRecipient` are decoded from the `multicall` input (fork case B). A transaction trace shows the same internal transfer.
- **Balance changes:** the payee's balance change equals the fee only for a passive payee. A splitter that forwards VC at once shows no net change. Test fixtures therefore use a passive payee, and attribution uses the logs and decoded input above.

F-WIDGET and the owner's check in VinuSwap-Frontend#166 use these.

**Guarantees and their scope.** The router caps the fee step and checks the minimum. It does not bind the swap's recipient, and it does not force the remainder to the trader. So the 1% cap and the net minimum protect the trader only when the transaction has the shape above. VinuSwap's own code builds that shape: the iframe mode (`/embed`) and the published SDK, unmodified.

A site that runs modified code can ask the wallet to sign any calldata, for example a swap that pays the whole output to another address (fork case I), exactly as any web page can ask a wallet to sign any transaction. No fee mechanism removes that risk, and a wrapper contract wouldn't either, because a malicious page need not call it. There, the trader's protection is their wallet's display of what it signs.

So the official widget's guarantee is on chain, and the display is the disclosure.

## Testing Decisions

- **Seam.** Test at the widget's public boundary: configuration in, the signed `multicall` and on-chain balances out. Don't test internal helpers.
- **Successful widget swaps (fork).** F-WIDGET's tests run against a local fork of chain 207, as its brief already requires, and assert balance deltas and receipts, not calldata strings. The cases mirror evidence cases A to E (exact input and exact output, single and multi-hop, native in and out, zero fee), with a passive payee.

  The pass conditions are:
  - the payee's delta equals `floor(gross × feeBips / 10000)`, with the router starting empty;
  - the trader's delta is at least the displayed net minimum, or exactly the requested amount for exact output;
  - the router's balance of every touched token, intermediates included, and of VC, is 0 afterwards;
  - for exact input, the gross output equals the quote and the same swap without a referral, from a snapshot;
  - for exact output, the input spent equals the quoter's input for the same gross target, and the referral-free control asks for that same gross;
  - for native output, the fee recomputed from the receipt and the decoded input equals the payee's delta.
- **Configuration rejection (unit).** Each invalid `feeBips` and `feeRecipient` listed above, including a fee above 100 and the router as payee, is refused before any transaction is built, with an error naming the field.
- **Simulation (unit or fork).** A transaction that reverts with empty data counts as a failed simulation, and the wallet does not open. A simulated figure that differs from the displayed one forces a refresh.
- **Router behaviour (this spec's evidence, not widget tests).** Cases F to I show what the router itself does with a fee above the cap, a gross minimum above the balance, the router as payee, and arbitrary calldata. The widget never builds those transactions, so its suite doesn't repeat them.
- **Display test.** The fee row's amount equals the amount the fork swap pays the payee for the quoted gross output, and the rows render before the swap button enables.
- **Prior art.** The fork simulation behind evidence item 6 is recorded in this spec's PR, script included. In this repo, the `*WithFee` cases in `test/periphery/SwapRouter.spec.ts` build the same `multicall` (swap to the router, then the fee step) against a local deployment.

## Out of Scope

- A VinuSwap share of integrator fees. It would need a new contract, and none is planned.
- Input-side fees, and fees in a token other than the output token.
- Fee granularity finer than one basis point.
- Standing builder approvals in Hyperliquid's style.
- An off-chain attribution or payout service.
- Earnings dashboards for integrators. The on-chain transfers are the record, and any indexer can read them.
- Fee-on-transfer output tokens. Uniswap v3-style pools don't support them, and the widget's token list follows the registry.

## Further Notes

- **Follow-on tickets: none.** The mechanism needs neither a contract nor an off-chain service. Its implementation is F-WIDGET (VinuSwap-Frontend#149), and the mainnet check is VinuSwap-Frontend#166, both already on the map. This decision confirms the retirement of VinuSwap-Backend#35, the fee-contract audit and deploy ticket.
- **Whole-balance sweep.** `sweepTokenWithFee` and `unwrapWETH9WithFee` send the router's whole balance of the token, so a donation sitting in the router would be split the same way. The widget's fee figure accounts for that (see **Fee amount**), and the trader's minimum still holds (see **Minimums are gross**). A swap in one `multicall` leaves nothing behind, as fork cases A to E show.
