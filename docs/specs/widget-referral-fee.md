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
| Fee cap | 1% (100 bips), enforced on chain by `require(feeBips > 0 && feeBips <= 100)`. The widget accepts 0 to 100 bips, and 0 means no fee. |
| Fee unit and side | Whole basis points, taken from the swap's **output** token, rounded down. |
| Payee | One address per integrator, set in the widget's configuration and paid in the same transaction. VinuSwap takes no share. |
| Shown before signing | The fee as a percentage and as an amount of the output token, the payee address, and the net amount and net minimum the trader receives. The widget simulates the exact transaction before it asks the wallet to sign. |
| `tx.origin` and VINU discount | Neither changes. The trader's own wallet sends the `multicall`, so `tx.origin` stays the trader. The VINU discount applies to the pool's swap fee only, never to the referral fee. |

## Problem Statement

A site owner who embeds the VinuSwap swap widget wants to earn a share of the swaps their visitors make, so the widget is worth embedding. A trader using the widget on a third-party site wants to know exactly what they pay that site before they sign, and wants no more than an agreed maximum to be taken. VinuSwap wants this without adding contract risk, a new audit, or an off-chain payout operation it would have to fund and run.

## Solution

The integrator puts their fee (in basis points, up to 1%) and their payee address in the widget's configuration. The widget then builds every swap as one router `multicall`: the swap step pays its output to the router, and a fee step then sends the trader their share and the integrator theirs, in the same transaction. The trader sees the fee, the payee and what they will receive before they sign. If the integrator's fee is above 1%, or the trader would receive less than their displayed minimum, the whole transaction reverts and no funds move. The integrator is paid at once, on chain, with nothing to claim.

## Evidence

All on-chain reads were taken from `https://rpc.vinuchain.org` (chain 207) on 2026-12-24, at blocks 15716274 to 15716320.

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
4. **Nobody can change or pause it.** The router has no owner, pause or upgrade function: the selectors for `owner()`, `transferOwnership(address)`, `pause()` and `upgradeTo(address)` are absent from its code. The fee rule can't change after the widget ships.
5. **Fork simulation.** All 14 checks passed on a local Hardhat fork of chain 207 at block 15716299, with a 50-bip fee on the USDT/WVC 0.3% pool:
   - **A. Native VC in, USDT out.** The gross output equals the same swap without a referral (87024 raw USDT), so the pool fee and price are unchanged. The fee was `floor(gross × 50 / 10000)` = 435 and the trader received 86589. The router kept nothing, and the receipt holds `Transfer(router → payee, 435)`.
   - **B. USDT in, native VC out** through `unwrapWETH9WithFee`. The fee is `floor(gross × 50 / 10000)`, and the router keeps no WVC or VC.
   - **C. Exact output.** To deliver a net 10000 raw USDT, the widget asked the pool for a gross of `ceil(10000 × 10000 / 9950)` = 10051. The trader got 10001 and the payee 50, and `refundETH` left no VC in the router.
   - **D.** A fee of 101 bips reverts the whole swap, and no funds move.
   - **E.** A fee step whose `amountMinimum` is above the router's balance reverts. The minimum is checked on the gross amount, before the fee.
   - **F.** If the payee is the router itself, the fee stays in the router, where anyone can sweep it with `sweepToken`. The widget must reject that payee.
6. **The discount reads `tx.origin`.** `TieredDiscount.computeFee` calls `computeFeeFor(fee, tx.origin)`. The live `OverridableFeeManager.defaultFeeManager()` is NoDiscount `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be`, and the USDT/WVC pool has no override, so the VINU discount is off today. The Phase 5 discount pilot would switch it on. VinuSwap-Frontend ADR 0002 already relies on `tx.origin` staying the trader's EOA.
7. **The protocol has no fee income to fund payouts.** `slot0().feeProtocol` is 0 on the USDT/WVC, VINU/WVC and VINU/USDT current-factory pools.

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
| Cap | "at most 0.1% on perps and 1% on spot" | 1% (100 bips), the same as Hyperliquid spot, enforced by the router. |
| Granularity | `f` is in tenths of a basis point. | `feeBips` is in whole basis points (1 to 100). |
| Which side pays | "only apply to fees that are collected in the quote or collateral asset"; not "the buying side of spot trades" | Always the swap's output token. |
| Payout | It accrues, and "Builders can claim fees from builder codes through the usual referral reward claim process." | It is paid in the swap transaction itself. There is nothing to claim. |
| Builder requirements | "at least 100 USDC in perps account value" | None beyond a payee address that can receive the output token, or VC for native output. |
| Splits | Up to 5 sub-builders, through the `s` field. | One payee. An integrator who wants a split can point the payee at their own splitter contract. |
| Disclosure | The fetched pages say nothing about showing the fee to the user. | The widget must show it before signing (see the display requirements below). |

**What we adopt from Hyperliquid:** an on-chain hard cap at the same 1% Hyperliquid uses for spot, enforcement in the settlement layer rather than by trust, and a per-swap fee field.

**What we don't adopt:** standing, revocable approvals. On Hyperliquid the fee field rides on each order, while the approval must come from the main wallet, "not an agent/API wallet"; our reading is that the approval is what caps fees on orders the main wallet does not sign itself. Here the trader's own wallet signs each swap's exact fee, so a standing approval would add state without adding protection. Adding one would also need a new contract.

## Alternatives considered

1. **A fee-taking router wrapper (new contract).** It would allow an input-side fee, a VinuSwap share, a dedicated event and a cap below 1%. It costs:
   - a new contract, plus its audit (an owner-paid vendor step), deploy, source-verify and registry tickets;
   - a new approval target, because traders' existing allowances to the router don't carry over;
   - new attack surface.

   None of those gains is needed to meet F-WIDGET's acceptance criteria. Rejected.
2. **Off-chain attribution.** The widget would submit attribution records, and VinuSwap would reconcile them against swaps and pay integrators. Nothing enforces it on chain, and integrators must trust VinuSwap. Payouts would come from the treasury, because protocol fee income is zero (`feeProtocol` = 0). It also needs a service, deduplication, reconciliation and a payout operation. Rejected.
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
12. As a trader, I want the fee to be impossible to exceed 1%, whatever the site's code does, so that a malicious embed can't drain my swap.
13. As a trader, I want my VINU discount on the pool fee to work the same through the widget as on VinuSwap, so that using a partner site doesn't cost me my discount.
14. As a trader, I want to keep using the router allowance I already gave VinuSwap, so that the widget doesn't ask me to approve a new contract.
15. As a trader paying or receiving native VC, I want the widget to handle wrapping, unwrapping and refunds in one transaction, so that I don't end up holding WVC or leave VC behind.
16. As a trader asking for an exact output amount, I want to receive at least that amount after the fee, so that exact-output swaps keep their meaning.
17. As a trader, I want the widget to simulate the transaction before my wallet opens, so that I am never asked to sign a swap that will revert.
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

**Transaction shape.** Every widget swap is one call to the SwapRouter's `multicall`, sent by the trader's own wallet (bring-your-own, per ADR 0002):

- **Fee above 0, ERC-20 output:** `[swap with recipient = router, sweepTokenWithFee(tokenOut, grossMin, trader, feeBips, feeRecipient)]`.
- **Fee above 0, native VC output:** `[swap with tokenOut = WVC and recipient = router, unwrapWETH9WithFee(grossMin, trader, feeBips, feeRecipient)]`.
- **Native VC input:** `msg.value` pays the swap. Exact-output swaps append `refundETH()`.
- **Fee of 0:** no fee step. The swap pays the trader directly, or the native output path uses plain `unwrapWETH9`. The router reverts on `feeBips` = 0, so the widget must never send it.

The swap step may be `exactInputSingle`, `exactInput`, `exactOutputSingle` or `exactOutput`. Multi-hop paths work the same way, because only the last hop pays the router.

**Minimums are gross.** The router checks the swap's `amountOutMinimum` and the fee step's `amountMinimum` against the gross output, before the fee. Call the trader's displayed net minimum `netMin`. The widget sets both minimums to `grossMin = ceil(netMin × 10000 / (10000 − feeBips))`, which guarantees `gross − floor(gross × feeBips / 10000) ≥ netMin`.

**Exact output.** For a requested net amount `want`, the swap's `amountOut` is `ceil(want × 10000 / (10000 − feeBips))`, and the fee step's `amountMinimum` is that same gross amount.

**Fee amount.** The fee is `floor(grossOut × feeBips / 10000)`, in the output token. The quote uses the same formula, so the amount shown is the amount paid for the quoted gross output. When it rounds to 0, nothing is transferred, and the widget shows 0.

**Display before signing.** On the confirmation step, before the swap button enables, the widget shows:

- an "Integrator fee" row with the percentage, to two decimals, and the amount of the output token;
- the payee, shortened, with a link to it on the explorer;
- "You receive", net of the fee;
- "Minimum received", net of the fee.

The rate it shows is the rate after the fee. The rows are present whenever `feeBips` is above 0, and the integrator can't hide them through configuration.

**Simulation.** Before asking the wallet to sign, the widget runs `eth_call` on the exact transaction it will send, from the trader's address, with the same value. If the call fails, the widget shows the decoded reason and does not open the wallet. This catches:

- a payee that can't receive native VC;
- slippage beyond the minimum;
- a missing allowance.

**`tx.origin` and the VINU discount.** The trader's EOA sends the transaction, so `tx.origin` is the trader. Any `tx.origin`-keyed fee manager (TieredDiscount, if the pilot enables it) prices the pool fee exactly as on VinuSwap's own swap route. The referral fee is computed by the router on the output and is never discounted.

The widget must not route swaps through a relayer, bundler or smart account. That would move `tx.origin` off the trader and cost them the discount (ADR 0002). A fee-taking wrapper contract would also have kept `tx.origin`. The discount is not why that option was rejected.

**Allowances.** ERC-20 inputs are approved to the SwapRouter, the same spender as VinuSwap's own swap route, so a trader's existing allowance works. The widget introduces no new spender.

**Attribution record.** The swap transaction itself is the record.

- For ERC-20 output, the receipt holds `Transfer(from = SwapRouter, to = feeRecipient, value = fee)` from the output token.
- For native VC output there is no log. The fee is the payee's VC balance change in that transaction, or it can be recomputed from the decoded `multicall` input (`feeBips`, `feeRecipient`) and the WVC `Withdrawal` amount.

F-WIDGET and the owner's check in VinuSwap-Frontend#166 use these.

**Open source and limits.** In iframe mode (`/embed`), VinuSwap's own code renders the display rows. An integrator who forks the npm SDK can change the display, but can't raise the fee above 1%, and the wallet still shows the trader the calldata it signs. The on-chain cap is the guarantee, and the display is the disclosure.

## Testing Decisions

- **Seam.** Test at the widget's public boundary: configuration in, the signed `multicall` and on-chain balances out. Don't test internal helpers.
- **Fork tests.** F-WIDGET's tests run against a local fork of chain 207, as its brief already requires, and assert balance deltas, not calldata strings. The cases are evidence cases A to F above, plus:
  - a multi-hop `exactInput` case;
  - a zero-fee case with no fee step.

  The pass conditions are:
  - the payee's delta equals `floor(gross × feeBips / 10000)`;
  - the trader's delta is at least the displayed net minimum;
  - the router's balance of every touched token, and of VC, is 0 afterwards;
  - the gross output equals the same swap without a referral, from a snapshot.
- **Configuration tests.** Each invalid `feeBips` and `feeRecipient` listed above is refused, with an error naming the field.
- **Display test.** The fee row's amount equals the amount the fork swap pays the payee for the quoted gross output, and the rows render before the swap button enables.
- **Prior art.** The fork simulation behind evidence item 5 is recorded in this spec's PR, script included. In this repo, the `*WithFee` cases in `test/periphery/SwapRouter.spec.ts` build the same `multicall` (swap to the router, then the fee step) against a local deployment.

## Out of Scope

- A VinuSwap share of integrator fees. It would need a new contract, and none is planned.
- Input-side fees, and fees in a token other than the output token.
- Fee granularity finer than one basis point.
- Standing builder approvals in Hyperliquid's style.
- An off-chain attribution or payout service.
- Earnings dashboards for integrators. The on-chain transfers are the record, and any indexer can read them.
- Fee-on-transfer output tokens. Uniswap v3-style pools don't support them, and the widget's token list follows the registry.

## Further Notes

- **Follow-on tickets: none.** The mechanism needs neither a contract nor an off-chain service. Its implementation is F-WIDGET (VinuSwap-Frontend#149), and the mainnet check is VinuSwap-Frontend#166, both already on the map. This decision retires the need for VinuSwap-Backend#35 (the retired fee-contract audit and deploy ticket) for good.
- **Source verification.** The router is not source-verified on the explorer yet (VinuSwap-Backend#21). This spec doesn't depend on it: the evidence above tests the live bytecode's behaviour directly.
- **Whole-balance sweep.** `sweepTokenWithFee` and `unwrapWETH9WithFee` send the router's whole balance of the token, so a donation sitting in the router would be split the same way. A swap in one `multicall` leaves nothing behind, as fork cases A to C show.
