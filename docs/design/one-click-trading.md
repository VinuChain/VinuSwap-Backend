# One-click trading on session keys: design and no-relayer feasibility

Ticket: [VinuSwap-Backend#24](https://github.com/VinuChain/VinuSwap-Backend/issues/24), part of the [VinuSwap 100x map](https://github.com/VinuChain/VinuSwap-Frontend/issues/116). Owner decision: [VinuSwap-Backend#61](https://github.com/VinuChain/VinuSwap-Backend/issues/61). Written 2026-12-24.

## Verdict: not feasible

**VinuSwap cannot build one-click trading on session keys while the trader sends every transaction themselves (no relayer and no sponsor, ADR 0002) and VINU discounts and Payback refunds stay with the trader.**

The reason is short. The VINU discount reads the VINU balance of `tx.origin`. VinuChain's Payback refund pays the sender of the transaction. Both are the address that signs the outer transaction, and EIP-7702 does not change that. So a trade can be sent in only these ways:

| Who signs the outer transaction | Wallet prompt per trade? | VINU discount and Payback refund go to | Allowed by ADR 0002? |
|---|---|---|---|
| The trader's own EOA (in their own wallet) | **Yes, every trade** | the trader | yes |
| A session key (a separate EOA the app holds) | no | **the session key** | no relayer or sponsor is involved, but the trader loses both |
| A relayer or bundler | no | the relayer or bundler | **no** |
| The trader's own EOA, signed automatically by the trader's wallet under rules the trader set | no | the trader | yes, but it is a wallet feature VinuSwap cannot build or request |

One-click means no prompt per trade. VinuSwap can build only the second row, and in that row the discount and the refund leave the trader:

- **VINU discount**: it reads `balanceOf(tx.origin)`, which cannot be delegated. Restoring it means holding VINU at or above a tier threshold in the session key itself (case D below), so a hot browser key holds VINU outside any session limit. That defeats the reason for having scoped session keys.
- **Payback refund**: it is paid to the session key, from the session key's own **Refund quota**. The trader can fund that quota without handing over the principal: `QuotaContractV2.stakeFor(sessionKey)` credits the quota to the session key while the funder keeps sole withdrawal rights through `unstakeFor` ([QuotaContractV2.sol L164-L219](https://github.com/VinuChain/Vinuchain-Lists/blob/20b82c0f8c9c51f1a23097d80e2a8721bceec5b7/contracts/vinuchain/QuotaContractV2.sol#L164-L219); [VinuChain-Docs, Payback staking interface](https://github.com/VinuChain/VinuChain-Docs/blob/3d104210be1b9d4b4f8fbf53c47dd9e02c6208c7/technical-docs/smart-contracts/feeless-transactions.md#L115-L127); the Payback contract at `vc_getRules`' `QuotaCacheAddress` on both 207 and 206 has the `stakeFor` and `unstakeFor` selectors in its code). The **Gas refund** itself is still credited to the session key's balance, not the trader's.

The last row would keep everything with the trader, but it is not something VinuSwap can deliver. Wallets that approve automatically do exist as signer software: geth's Clef "auto-approves any requests that meet the conditions defined in a set of authenticated rule files" ([Clef rules](https://geth.ethereum.org/docs/tools/clef/rules)). But under bring-your-own wallets the rules live in the trader's wallet, outside VinuSwap's control, and the standard dapp-facing permission request, ERC-7715, grants a permission to a separate "DApp session account" (F5), not automatic signing with the account's own key. Whether any wallet used on chain 207 offers rule-based automatic signing was not surveyed (see Limits). Where a trader's wallet does, VinuSwap's normal swap flow already runs without prompts, with no session keys and nothing for VinuSwap to build.

The [fork run](#fork-evidence) shows this on the deployed VinuSwap contracts. With the discount pilot's override switched on, a trader holding 10 T VINU pays a fee of 2,500 (in hundredths of a bip; 75% off 10,000) on a plain swap and on a self-sent batch through their delegated EOA. The same batch, sent by a session key with no VINU, pays the full 10,000.

As the ticket and the acceptance criteria require for a **not feasible** finding, this document gives the evidence and stops there. It names no account implementation, has no testnet script and no review scope. The owner decides on **stop** or a revised direction in [#61](https://github.com/VinuChain/VinuSwap-Backend/issues/61). [Options for that decision](#inputs-for-the-owners-decision) lists the inputs; it does not choose one.

## The question

The ticket asks for a design for one-click trading: a reviewed account implementation that the trader's EOA delegates to through EIP-7702, a session policy (spend and recipient limits, allowed contracts, expiry, revocation, recovery), a fallback to normal signing, and an account of how self-sent and relayed or batched calls interact with `tx.origin`-keyed VINU discounts and refunds. It asks first: does it work with the trader sending every transaction themselves? If not, say so and stop.

- **One-click trading**: after one approval of a session, the trader trades inside that session's limits without a wallet prompt per trade. The 100x plan models it on Hyperliquid's "one-click trading through a scoped signing key" and calls the VinuSwap version "Reviewed session keys" ([plan, lines 181 and 317](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/plans/100x/vinuswap-100x-plan.html)).
- **Constraints** ([ADR 0002](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/docs/adr/0002-bring-your-own-wallets.md)): **Bring-your-own wallets** only (`injected()` with EIP-6963, and `walletConnect()` if Reown's free plan allows); no embedded wallet, no sponsored stake, no relayer, no VC drip. The ADR's own reason: "VINU discounts key on `tx.origin` (which stops being the trader's EOA when a relayer or bundler submits the transaction […]; a self-sent EIP-7702 delegation keeps it)".

## Facts, each checked against its source

### F1. VinuChain runs Prague on both chains

`vc_getRules` returns `"Prague":true` on both networks (read 2026-12-24):

| Chain | RPC | Block | Client (`web3_clientVersion`) |
|---|---|---|---|
| 207 | `https://rpc.vinuchain.org` | about 15,716,288 | `go-opera/v2.0.49-elemont-8b88cc49-…` |
| 206 | `https://testnet-rpc.vinuchain.org` | about 1,764,826 | `go-opera/v2.0.49-elemont-19259dbb-…` |

### F2. EIP-7702 sets code on an EOA; it does not change who `tx.origin` is

From [EIP-7702](https://github.com/ethereum/EIPs/blob/bbc3f95844c37612a2f1b9e7477990bb717ecfa0/EIPS/eip-7702.md?plain=1) (status Final; file at commit `bbc3f958`):

- A type-4 transaction carries `authorization_list = [[chain_id, address, nonce, y_parity, r, s], ...]` (L68). Each tuple's signer, the `authority`, gets the code "`0xef0100 || address`. This is a delegation indicator" (L118-L119). Delegating to the zero address clears the code (L120-L123).
- The outer transaction keeps its own secp256k1 signature (L76-L78). A delegated EOA may still originate transactions itself (L193-L196, "Transaction origination"), which is case B below. The EIP's rationale calls the case where the sender delegates its own account "self-sponsoring: allowing `tx.origin` to set code", which "allows users to take advantage of EIP-7702 without relying on any third party infrastructure" (L299-L303).
- "Applications **must not** expect that they can suggest the user sign an authorization, and therefore it is the duty of the wallet to not provide an interface to do so. **There is no safe way to provide this interface**." (L265-L269). If applications need custom wallet functionality, "they must use standardized extension / module systems built on top of the delegated code" (L275-L277).

Calling a delegated account from someone else's transaction runs the delegated code with the account's own address as `msg.sender` for its outgoing calls, but it does not make that account `tx.origin`. `tx.origin` stays the signer of the outer transaction, as VinuChain's node also implements (F3, `Origin: msg.From()`).

### F3. On VinuChain's node, `tx.origin` and the Payback refund are both the transaction sender

Source: [VinuChain/VinuChain](https://github.com/VinuChain/VinuChain) default branch `elemont` at `183d158e`. The same lines are unchanged in the commits that 207 (`8b88cc49`) and 206 (`19259dbb`) run.

- `tx.origin`: `NewEVMTxContext` sets `Origin: msg.From()` ([evmcore/evm.go L68-L72](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/evm.go#L68-L72)).
- Payback quota: `paybackCache.GetAvailablePaybackByAddress(msg.From(), evm)` ([evmcore/state_processor.go L155](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_processor.go#L155)).
- **Gas refund**: `refundGas` caps the refund at that quota and credits it to `st.msg.From()` ([evmcore/state_transition.go L440-L498](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L440-L498)); the receipt exposes it as `feeRefund` ([ethapi/api.go L1908-L1910](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/ethapi/api.go#L1908-L1910)).
- 7702 is implemented: `applyAuthorization` writes `types.AddressToDelegation(auth.Address)`, or clears the code for the zero address ([evmcore/state_transition.go L423-L438](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L423-L438)).

### F4. The VINU discount reads the VINU balance of `tx.origin`

- [`TieredDiscount.computeFee`](../../contracts/periphery/TieredDiscount.sol) returns `computeFeeFor(fee, tx.origin)`, which looks up `IERC20(token).balanceOf(recipient)` against the tier table (lines 52-82). Each pool calls its **Fee manager**'s `computeFee` on every swap step ([`VinuSwapPool.sol` line 667](../../contracts/core/VinuSwapPool.sol)).
- Live on chain 207 (block 15,716,521): pools on the current factory, VINU/WVC 1% `0x5174703D6Ae67c044459bC41E55019A03b52B9cC` included, use `feeManager()` = OverridableFeeManager `0xA15770c5692646667c195446996e1fE9D210374c`, whose default is NoDiscount `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be` and whose **Fee override** for that pool is unset. So no discount applies there today.
- The VINU discount pilot (VinuSwap-Backend#18, open PR #65, `docs/owner-actions/discount-pilot.md`) plans to set the override for VINU/WVC 1% and VIR/WVC 0.3% to TieredDiscount #2 `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3`. That contract's live table starts at 100 B VINU for 500 bps and tops out at 10 T VINU for 7,500 bps (`thresholds(0)`, `discounts(0)`, `thresholds(4)`, `discounts(4)` read at block 15,716,521). Its runtime keccak is `0xb700cbec…b6ad29`.

### F5. The wallet, not VinuSwap, picks the delegate, and the audited session systems all make someone other than the trader `tx.origin`

- Under bring-your-own wallets, the trader's EOA delegates to whatever the trader's wallet chooses (F2, L265-L277). VinuSwap cannot make it delegate to a VinuSwap-chosen account with VinuSwap's session policy.
- The [account survey](one-click-trading/account-survey.md) checks every audited system the ticket and the wallet-vendor note name (Coinbase Smart Wallet through `base/eip-7702-proxy` and Spend Permissions, MetaMask Delegation Framework with ERC-7715, ZeroDev Kernel, Smart Sessions on Safe, Alchemy Modular Account v2, Porto/Ithaca). In every one, a session action is sent by the session key itself, by whoever calls `EntryPoint.handleOps` (normally a bundler), or by the owner's own key. None makes the trader's EOA `tx.origin` without the trader's wallet signing.
- ERC-7715 (`wallet_requestExecutionPermissions`, formerly `wallet_grantPermissions`) grants the permission to "the DApp session account", which may "form a transaction or UserOp using whatever payment or relay infrastructure they prefer" ([ERC-7715 L16, L100, L309](https://github.com/ethereum/ERCs/blob/2adc3783667334a371eab433fecbe9953dc848e2/ERCS/erc-7715.md?plain=1)). MetaMask's supported-network list for these features does not include VinuChain (0 matches for "vinu" in [supported-networks.md](https://github.com/MetaMask/metamask-docs/blob/33298aaf7a1a8bb607d169572409192e797509ae/smart-accounts-kit/get-started/supported-networks.md?plain=1)).
- Porto is archived (`gh api repos/ithacaxyz/porto` → `archived: true`, last push 2026-08-19).

## Fork evidence

[`one-click-trading/fork-proof/fork-proof.sh`](one-click-trading/fork-proof/fork-proof.sh) forks chain 207 locally with `anvil --hardfork prague` and runs the cases below. Results: [`one-click-trading/fork-run.json`](one-click-trading/fork-run.json) (fork block 15,716,671, anvil 1.11.0).

Setup on the fork only: three throwaway keys made for the run (trader, session key, fixture deployer); 10 T VINU written into the trader's balance slot; the discount pilot's switch-on step, `OverridableFeeManager.setFeeManagerOverride(VINU/WVC pool, TieredDiscount #2)`, sent from the impersonated **Deployer EOA**; and the trader wraps 5 VC. Each swap is 1 WVC into VINU on the VINU/WVC 1% pool (base fee 10,000). The delegate is [`SessionAccountFixture.sol`](one-click-trading/fork-proof/SessionAccountFixture.sol), a test fixture with self-only `execute`, a session key with expiry and a target allow-list, and an `Executed(txOrigin, caller, calls)` event. It is not an implementation candidate.

`computeFee` is read from the call trace of each transaction (the value the pool actually received), and `Executed` from the receipt.

| Case | Outer transaction | `tx.origin` | `computeFee(10000)` returned | VINU went to |
|---|---|---|---|---|
| A | Trader's EOA → router, no delegation | trader | **2,500** (75% off) | trader |
| — | Trader self-sends type 4, authorizing the fixture; trader's code becomes `0xef0100 ‖ fixture` | trader | — | — |
| B | Trader → its own address: `execute([approve, exactInputSingle])` | trader | **2,500** | trader |
| — | Trader → its own address: `setSession(sessionKey, expiry, [WVC, router])` | trader | — | — |
| C | Session key (0 VINU) → trader's address: `executeAsSession([approve, exactInputSingle])` | **session key** | **10,000** (no discount) | trader |
| D | As C, after writing 10 T VINU into the session key's balance | session key | 2,500 | trader |
| — | Trader self-sends type 4 authorizing the zero address; code becomes empty (`0x`) | trader | — | — |
| E | Session key → trader's address: `executeAsSession(...)` after revocation | session key | not called | nobody |

What the cases show:

- **B**: a self-sent 7702 batch keeps the trader as `tx.origin`, so the VINU discount holds. This is the property ADR 0002 relies on. It still needs the trader's own EOA to sign every outer transaction: a wallet prompt per trade, unless the trader's own wallet signs automatically under rules the trader set (the last row of the verdict table), which VinuSwap cannot build or request.
- **C**: once a session key sends the transaction, the discount is computed on the session key, even though the tokens leave and arrive at the trader's account (`msg.sender` at the router is the trader's EOA).
- **D**: the only way to restore the discount in the session-key path is to put the VINU on the session key.
- **E**: after revocation the session key's call succeeds (status 1) and does nothing, because a call to an address without code succeeds. Any later design must not read "transaction succeeded" as "trade done".

The fork cannot show Payback (anvil has no Payback). F3 shows the refund is keyed on `msg.From()`, the same sender as `tx.origin`. On a session-key transaction it would come from the session key's **Refund quota**, which is zero unless Payback stake is credited to the session key, either by its own `stake()` or by the trader's `stakeFor(sessionKey)` (the trader keeps the principal, but the refund is still paid to the session key).

To reproduce (Foundry 1.11.0 and Node 18 or later; nothing is sent to a live network):

```
docs/design/one-click-trading/fork-proof/fork-proof.sh docs/design/one-click-trading/fork-run.json
```

The public RPC keeps only recent state (about 15 to 20 blocks), so the script forks at the head block it reads on start; an older `FORK_BLOCK` fails with "missing trie node". The output records only the RPC's host, never the full URL. Transaction hashes in the JSON exist only on that run's local fork.

## Inputs for the owner's decision

This section lists the options for [#61](https://github.com/VinuChain/VinuSwap-Backend/issues/61); it does not choose one. The link to this design, at its merged commit, is posted on #61.

1. **Stop.** Retire one-click trading as #61 describes, downstream tickets first.
2. **Revise to one-confirmation trading.** The trader still approves each trade in their wallet, but approve and swap go in one self-sent transaction (case B's pattern, or the wallet's own batching). `tx.origin`, the VINU discount and the **Gas refund** all stay with the trader, and no session policy is needed. This is not one-click. A design ticket would have to check which bring-your-own wallets batch on chain 207, since the wallet chooses the delegate (F2, F5), and MetaMask does not list VinuChain.
3. **Revise the discount model, then revisit session keys.** Key the VINU discount on the account the swap is paid from instead of `tx.origin`. That means a new fee manager and router change, with an audit. The wallet-vendor note already names this as the condition for revisiting self-hosted 7702 ([wallet-vendor.md line 100](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/plans/100x/wallet-vendor.md)). Payback cannot be re-keyed by VinuSwap: a session key's transactions draw on the session key's own quota, which the trader can fund with `stakeFor(sessionKey)` while keeping the principal, and the refund lands in the session key's balance. Funding the session key's VC gas also remains the trader's job.

## Limits of this evidence

- Payback is shown from source (F3), not by a run: anvil has no Payback. The no-relayer verdict does not rest on it, because the VINU discount (F4 and case C) already fails.
- The testnet run (#61) and a review scope are not prepared, because the acceptance criteria exclude them on **not feasible**.
- The account survey read audit reports for auditor, date and scope only, not findings. No implementation is chosen, so the findings do not affect the verdict.
- Wallet behaviour on chain 207 was not tested: whether any bring-your-own wallet delegates or batches there (it would matter for option 2), or offers rule-based automatic signing (it would give a trader prompt-free trading without any VinuSwap change, so it does not change what VinuSwap can build).
