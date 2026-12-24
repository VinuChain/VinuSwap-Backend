# One-click trading on session keys: design and no-relayer feasibility

Ticket: [VinuSwap-Backend#24](https://github.com/VinuChain/VinuSwap-Backend/issues/24), part of the [VinuSwap 100x map](https://github.com/VinuChain/VinuSwap-Frontend/issues/116). Owner decision: [VinuSwap-Backend#61](https://github.com/VinuChain/VinuSwap-Backend/issues/61). Written 2026-12-24.

## Verdict: not feasible

**VinuSwap cannot deliver one-click trading on session keys under #24's requirement that the trader send every transaction themselves (no relayer and no sponsor, ADR 0002).** Only the trader's own wallet could remove the prompt, by signing automatically (the second row below). No wallet offering that on chain 207 was found, and support for it there is unverified.

One-click means no wallet prompt per trade. A transaction the trader sends is signed by the trader's own key, and with **Bring-your-own wallets** that key is used only when the trader's wallet approves. So the trader either approves every trade, or their wallet approves for them by its own rules. That second path is a wallet feature, not something VinuSwap builds, and no wallet offering it on chain 207 was found (see below). Any session key that signs instead is a different sender. It fails the ticket's condition by definition, and on VinuChain it also moves the VINU discount check and the Payback refund, which both follow the signer of the outer transaction (F3, F4). EIP-7702 does not change who that signer is (F2).

| Who signs the outer transaction | Prompt per trade? | Whose VINU balance sets the fee (deployed contracts, pilot's TieredDiscount override on) | Who receives any Payback refund | Trader sends every transaction (ticket, ADR 0002)? |
|---|---|---|---|---|
| The trader's EOA, wallet asks each time | **yes** | the trader | the trader | yes |
| The trader's EOA, the wallet approves by rules the trader set | no | the trader | the trader | yes, but it is a wallet feature; none found on chain 207 |
| A session key: an app-held EOA calling the trader's delegated account or a session contract | no | **the session key** | **the session key** | **no**: the session key, not the trader, sends |
| A relayer or bundler | no with a pre-authorized session; otherwise it depends on how the account authorizes each action | the relayer or bundler | the relayer or bundler | **no** (ADR 0002 forbids it) |

**Wallet-side automatic signing.** It keeps everything with the trader, but VinuSwap cannot deliver it:

- geth's Clef "auto-approves any requests that meet the conditions defined in a set of authenticated rule files" ([Clef rules](https://geth.ethereum.org/docs/tools/clef/rules)).
- Phantom's browser SDK has a dapp-callable `enableAutoConfirm`, "only available when using the injected provider (Phantom browser extension)" and only for Phantom's supported chains (`@phantom/browser-sdk` 2.0.5 README, "Auto-Confirm Methods"). Phantom's EVM network list does not include VinuChain ([Phantom EVM networks](https://docs.phantom.com/ethereum-monad-testnet-base-and-polygon/getting-started)), and ADR 0002 ships plain wagmi connectors, not vendor SDKs.
- Whether any wallet used on chain 207 offers it was not surveyed (see Limits). Where one does, VinuSwap's normal swap flow already runs without prompts, with nothing for VinuSwap to build.

**What a session-key route would cost.** The fork run shows these costs on the deployed contracts. They are inputs for a revised direction, not part of the ticket's question.

- **VINU discount.** Today the VINU/WVC 1% pool has no discount at all (NoDiscount, F4). With the deployed contracts and the pilot's TieredDiscount #2 override switched on, as on the fork, the discount reads the session key's balance: case C pays the full fee. Two things restore it:
  - Put the VINU on the session key (case D). A hot browser key then holds VINU outside any session limit.
  - Change the protocol (case F). Case F restores 2,500 with the session key at 0 VINU. There are two owner actions, with different scope:
    - The TieredDiscount owner points `token` at a view that reports a linked holder's balance (`updateInfo`, owner only). This changes the balance source for every pool that uses TieredDiscount #2: both pilot pools once their overrides are on.
    - The **Fee manager** owner sets a **Fee override** to a new linked-balance fee manager, one pool at a time.
    - Either way it needs a new audited contract, an owner transaction and abuse controls. Those are: the trader's consent to each link, and the linked key's own consent to every link it is given, including any replacement of an existing link, so nobody can link someone else's address, or overwrite its existing link, and take away its discount; a cap on linked keys, so one large holder cannot lend their tier to many keys; expiry; and revocation, so revoking a session removes its link at once rather than at expiry.
- **Payback refund.** It is credited to the session key's address, from the session key's own **Refund quota**.
  - The trader can fund that quota and keep the principal. `QuotaContractV2.stakeFor(sessionKey)` credits the quota to the session key, and only the funder can take it back: `unstakeFor` opens a withdrawal request, and the funder's `withdrawStake(wrID)` pays the VC out once `holdTime()` has passed, 86,400 s (one day) on 207 ([QuotaContractV2.sol L164-L219](https://github.com/VinuChain/Vinuchain-Lists/blob/20b82c0f8c9c51f1a23097d80e2a8721bceec5b7/contracts/vinuchain/QuotaContractV2.sol#L164-L219) and [L235-L263](https://github.com/VinuChain/Vinuchain-Lists/blob/20b82c0f8c9c51f1a23097d80e2a8721bceec5b7/contracts/vinuchain/QuotaContractV2.sol#L235-L263); [VinuChain-Docs, Payback staking interface](https://github.com/VinuChain/VinuChain-Docs/blob/3d104210be1b9d4b4f8fbf53c47dd9e02c6208c7/technical-docs/smart-contracts/feeless-transactions.md#L115-L127)). The Payback contract at `vc_getRules`' `QuotaCacheAddress` has the `stakeFor` and `unstakeFor` selectors on both 207 and 206, and its `minStake()` is 10 VC on 207.
  - The **Gas refund** then tops up the session key's VC, which the trader funds for gas anyway, so the refund changes address and custody but is not necessarily lost. Whether that is acceptable is the owner's call.
  - No refund is guaranteed on any route: the node skips it when the base fee is above the chain's floor (F3).
- **Session account.** With 7702, the trader's wallet chooses the delegate (F2, F5), so VinuSwap cannot install its own session account in the trader's EOA.
  - A route without 7702 exists. The trader approves a VinuSwap session contract for a token and registers a session key, which costs prompts once. The session key then calls that contract, which enforces the limits, pulls the input with `transferFrom` and swaps with the trader as recipient.
  - That route needs a new audited contract, carries allowance risk, and uses WVC instead of native VC. The owner would also have to decide whether a browser-held session key counts as the "embedded wallet" ADR 0002 rules out. This route was not run on the fork.

As the ticket and the acceptance criteria require for a **not feasible** finding, this document gives the evidence and stops there. It names no account implementation and has no testnet script or review scope. The owner decides on **stop** or a revised direction in [#61](https://github.com/VinuChain/VinuSwap-Backend/issues/61). [Inputs for the owner's decision](#inputs-for-the-owners-decision) lists the options; it does not choose one.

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

- A type-4 transaction carries `authorization_list = [[chain_id, address, nonce, y_parity, r, s], ...]` (L68). For each tuple that passes validation (chain ID, nonce, signature, and the authority's code being empty or already delegated), the signer, the `authority`, gets the code "`0xef0100 || address`. This is a delegation indicator" (L118-L119); delegating to the zero address clears the code instead (L120-L123). A tuple that fails a check during authorization-list processing is skipped, and when one authority has several tuples, the last valid one wins (L126-L128); a tuple field outside its encoding bounds makes the whole transaction invalid instead (L84-L94).
- The outer transaction keeps its own secp256k1 signature (L76-L78). A delegated EOA may still originate transactions itself (L193-L196, "Transaction origination"), which is case B below. The EIP's rationale calls the case where the sender delegates its own account "self-sponsoring: allowing `tx.origin` to set code", which "allows users to take advantage of EIP-7702 without relying on any third party infrastructure" (L299-L303).
- "Applications **must not** expect that they can suggest the user sign an authorization, and therefore it is the duty of the wallet to not provide an interface to do so. **There is no safe way to provide this interface**." (L265-L269). If applications need custom wallet functionality, "they must use standardized extension / module systems built on top of the delegated code" (L275-L277).

Calling a delegated account from someone else's transaction runs the delegated code with the account's own address as `msg.sender` for its outgoing calls, but it does not make that account `tx.origin`. `tx.origin` stays the signer of the outer transaction, as VinuChain's node also implements (F3, `Origin: msg.From()`).

### F3. On VinuChain's node, `tx.origin` and the Payback refund are both the transaction sender

Source: [VinuChain/VinuChain](https://github.com/VinuChain/VinuChain) default branch `elemont` at `183d158e`. The same lines are unchanged in the commits that 207 (`8b88cc49`) and 206 (`19259dbb`) run.

- `tx.origin`: `NewEVMTxContext` sets `Origin: msg.From()` ([evmcore/evm.go L68-L72](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/evm.go#L68-L72)).
- Payback quota: `paybackCache.GetAvailablePaybackByAddress(msg.From(), evm)` ([evmcore/state_processor.go L155](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_processor.go#L155)).
- **Gas refund**: `refundGas` caps the refund at that quota and credits it to `st.msg.From()` ([evmcore/state_transition.go L440-L498](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L440-L498)); the receipt exposes it as `feeRefund` ([ethapi/api.go L1908-L1910](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/ethapi/api.go#L1908-L1910)). It pays nothing while the base fee is above the chain's floor, even with quota available ([L456-L470](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L456-L470)).
- 7702 is implemented: `applyAuthorization` writes `types.AddressToDelegation(auth.Address)`, or clears the code for the zero address ([evmcore/state_transition.go L423-L438](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L423-L438)).

### F4. The VINU discount reads the VINU balance of `tx.origin`

- [`TieredDiscount.computeFee`](../../contracts/periphery/TieredDiscount.sol) returns `computeFeeFor(fee, tx.origin)`, which looks up `IERC20(token).balanceOf(recipient)` against the tier table (lines 52-82). Each pool calls its **Fee manager**'s `computeFee` on every swap step ([`VinuSwapPool.sol` line 667](../../contracts/core/VinuSwapPool.sol)).
- Live on chain 207 (block 15,716,521): pools on the current factory, VINU/WVC 1% `0x5174703D6Ae67c044459bC41E55019A03b52B9cC` included, use `feeManager()` = OverridableFeeManager `0xA15770c5692646667c195446996e1fE9D210374c`, whose default is NoDiscount `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be` and whose **Fee override** for that pool is unset. So no discount applies there today.
- The VINU discount pilot (VinuSwap-Backend#18, open PR #65, `docs/owner-actions/discount-pilot.md`) plans to set the override for VINU/WVC 1% and VIR/WVC 0.3% to TieredDiscount #2 `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3`. That contract's live table starts at 100 B VINU for 500 bps and tops out at 10 T VINU for 7,500 bps (`thresholds(0)`, `discounts(0)`, `thresholds(4)`, `discounts(4)` read at block 15,716,521). Its runtime keccak is `0xb700cbec…b6ad29`. The pilot switches on only after setting tier table B (thresholds ÷100); the fork below keeps the live table A. Both give the same result for the balances the fork tests: no discount at an effective balance of 0 VINU, and 7,500 bps at effective balances of 10 T VINU or more (the trader's balance grows with each swap, and in case F the session key's effective balance is its linked holder's).

### F5. The wallet, not VinuSwap, picks the delegate, and without the trader signing, the audited session systems all make someone other than the trader `tx.origin`

- Under bring-your-own wallets, the trader's EOA delegates to whatever the trader's wallet chooses (F2, L265-L277). VinuSwap cannot make it delegate to a VinuSwap-chosen account with VinuSwap's session policy.
- The [account survey](one-click-trading/account-survey.md) checks every audited system the ticket and the wallet-vendor note name (Coinbase Smart Wallet through `base/eip-7702-proxy` and Spend Permissions, MetaMask Delegation Framework with ERC-7715, ZeroDev Kernel, Smart Sessions on Safe, Alchemy Modular Account v2, Porto/Ithaca). In every one, a session action is sent by the session key itself, by the signer of the outer transaction that submits the UserOp bundle to `EntryPoint.handleOps` (normally a bundler), by a relay (Porto/Ithaca's normal path, through its Orchestrator), or by the owner's own key. None makes the trader's EOA `tx.origin` without the trader's wallet signing.
- ERC-7715 (`wallet_requestExecutionPermissions`, formerly `wallet_grantPermissions`) grants the permission to "the DApp session account", which may "form a transaction or UserOp using whatever payment or relay infrastructure they prefer" ([ERC-7715 L16, L100, L309](https://github.com/ethereum/ERCs/blob/2adc3783667334a371eab433fecbe9953dc848e2/ERCS/erc-7715.md?plain=1)). MetaMask's supported-network list for these features does not include VinuChain (0 matches for "vinu" in [supported-networks.md](https://github.com/MetaMask/metamask-docs/blob/33298aaf7a1a8bb607d169572409192e797509ae/smart-accounts-kit/get-started/supported-networks.md?plain=1)).
- Porto is archived (`gh api repos/ithacaxyz/porto` → `archived: true`, last push 2026-08-19).

## Fork evidence

[`one-click-trading/fork-proof/fork-proof.sh`](one-click-trading/fork-proof/fork-proof.sh) forks chain 207 locally with `anvil --hardfork prague` and runs the cases below. Results: [`one-click-trading/fork-run.json`](one-click-trading/fork-run.json) (fork block 15,716,882, anvil 1.11.0).

Setup on the fork only: three throwaway keys made for the run (trader, session key, fixture deployer); 10 T VINU written into the trader's balance slot; the discount pilot's switch-on call, `OverridableFeeManager.setFeeManagerOverride(VINU/WVC pool, TieredDiscount #2)`, sent from the impersonated **Deployer EOA** (the same call; the tier table stays the live table A, see F4); and the trader wraps 5 VC. Each swap is 1 WVC into VINU on the VINU/WVC 1% pool (base fee 10,000). The delegate is [`SessionAccountFixture.sol`](one-click-trading/fork-proof/SessionAccountFixture.sol), a test fixture with self-only `execute`, a session key with expiry and a target allow-list, and an `Executed(txOrigin, caller, calls)` event. It is not an implementation candidate. Case F also uses [`LinkedBalanceFixture.sol`](one-click-trading/fork-proof/LinkedBalanceFixture.sol), a view whose `balanceOf(key)` returns the VINU balance of the holder that linked `key` (no caps, expiry, revocation or linked-key consent; not a candidate either).

`computeFee` is read from the call trace of each transaction (the value the pool actually received). The `tx.origin` column is the transaction's sender from the receipt; the fixture also reads `tx.origin` inside the delegated frame and emits it in `Executed`, which confirms it directly in cases B, C, D and F.

| Case | Outer transaction | `tx.origin` | `computeFee(10000)` returned | VINU went to |
|---|---|---|---|---|
| A | Trader's EOA → router, no delegation | trader | **2,500** (75% off) | trader |
| — | Trader self-sends type 4, authorizing the fixture; trader's code becomes `0xef0100 ‖ fixture` | trader | — | — |
| B | Trader → its own address: `execute([approve, exactInputSingle])` | trader | **2,500** | trader |
| — | Trader → its own address: `setSession(sessionKey, expiry, [WVC, router])` | trader | — | — |
| C | Session key (0 VINU) → trader's address: `executeAsSession([approve, exactInputSingle])` | **session key** | **10,000** (no discount) | trader |
| D | As C, after writing 10 T VINU into the session key's balance | session key | 2,500 | trader |
| — | Session key set back to 0 VINU; owner (impersonated) calls `TieredDiscount #2.updateInfo(linkedBalanceFixture, same tiers)`; trader calls `link(sessionKey)` | trader (link) | — | — |
| F | As C, session key at 0 VINU, linked to the trader | session key | **2,500** | trader |
| — | Trader self-sends type 4 authorizing the zero address; code becomes empty (`0x`) | trader | — | — |
| E | Session key → trader's address: `executeAsSession(...)` after the delegation is removed | session key | not called | nobody |

What the cases show:

- **B**: a self-sent 7702 batch keeps the trader as `tx.origin`, so the VINU discount holds. This is the property ADR 0002 relies on. It still needs the trader's own EOA to sign every outer transaction: a wallet prompt per trade, unless the trader's own wallet signs automatically under rules the trader set (the second row of the verdict table, and [wallet-side automatic signing](#verdict-not-feasible)). VinuSwap cannot build that, and no wallet was found that offers it on chain 207 through the connectors ADR 0002 ships.
- **C**: once a session key sends the transaction, the discount is computed on the session key, even though the tokens leave and arrive at the trader's account (`msg.sender` at the router is the trader's EOA).
- **D**: with the deployed contracts and the pilot's override on, the discount comes back only if the VINU sits on the session key.
- **F**: a protocol change (the owner re-pointing the discount's balance source to a linked view) brings the discount back with no VINU on the session key. It needs a new contract and an owner transaction, so it belongs to a revised direction.
- **E**: once the delegation is removed, the trader's code is empty and the session key's call succeeds (status 1) and does nothing, because a call to an address without code succeeds. The fixture's session registration is still in the account's storage; the case shows only the empty-code state. Any later design must not read "transaction succeeded" as "trade done".

The fork cannot show Payback (anvil has no Payback). F3 shows the refund is keyed on `msg.From()`, the same sender as `tx.origin`. On a session-key transaction it would come from the session key's **Refund quota**, which is zero unless Payback stake is credited to the session key, either by its own `stake()` or by the trader's `stakeFor(sessionKey)` (the trader keeps the principal, but the refund is still paid to the session key).

To reproduce (Foundry 1.11.0 and Node 18 or later; nothing is sent to a live network):

```
docs/design/one-click-trading/fork-proof/fork-proof.sh docs/design/one-click-trading/fork-run.json
```

The public RPC keeps only recent state (about 15 to 20 blocks), so the script forks at the head block it reads on start; an older `FORK_BLOCK` fails with "missing trie node". The public RPC may also throttle the run with HTTP 429, which surfaces as a failed deploy or a JSON parse error; retry later, or set `FORK_URL` to another chain 207 RPC. The output records only the RPC's host, never the full URL. Transaction hashes in the JSON exist only on that run's local fork.

## Inputs for the owner's decision

This section lists the options for [#61](https://github.com/VinuChain/VinuSwap-Backend/issues/61); it does not choose one. A link to this design at its merged commit is to be posted on #61 after merge, before #24 closes.

1. **Stop.** Retire one-click trading as #61 describes, downstream tickets first.
2. **Revise to one-confirmation trading.** The trader still approves each trade in their wallet, but approve and swap go in one self-sent transaction (case B's pattern, or the wallet's own batching). `tx.origin` and the VINU discount stay with the trader, any **Gas refund** stays the trader's (eligible, not guaranteed: quota and the congestion rule in F3 apply), and no session policy is needed. This is not one-click. A design ticket would have to check, for each bring-your-own wallet on chain 207, that a batched swap takes one wallet confirmation, lands as one outer transaction, and has the trader's EOA as its sender. Batching support alone does not prove that: for EIP-5792 `wallet_sendCalls`, "this proposal does not require that these calls be executed as part of a single transaction" ([EIP-5792 L405](https://github.com/ethereum/EIPs/blob/5b0c8dce4bc67d34082eff7950d44be928641207/EIPS/eip-5792.md?plain=1#L405), status Final). The wallet chooses the delegate (F2, F5), and MetaMask does not list VinuChain.
3. **Revise to session keys with protocol changes.** This drops the requirement that the trader send every transaction, so ADR 0002 would need amending. Each variant also needs: a session account (the route without 7702, since the wallet chooses the delegate), acceptance that the **Gas refund** is credited to the trader-funded session key (with `stakeFor` for its quota), and an audit. Two ways to keep the VINU discount:
   - **a. Linked discount.** A new balance view or fee manager that reports a registered session key's holder (case F), switched on by owner transactions: one `updateInfo` call on TieredDiscount #2 switches every pool that uses it (both pilot pools once enabled), or one `setFeeManagerOverride` call per pool sets a **Fee override** for that pool only. No router change. It needs the consent of both the trader and the linked key to every link and every replacement, caps, expiry, and links that end the moment their session is revoked.
   - **b. Discount keyed on the trader the session acts for.** The fee manager reads the VINU balance of the trader whose session it is. The router's callback `payer` is not enough. The router sets `payer: msg.sender` (`SwapRouter.sol` line 126) and hands the encoded callback data to the pool (line 108), but the pool passes only `fee` to its fee manager (`IFeeManager.computeFee(uint24 fee)`, called at [`VinuSwapPool.sol` line 667](../../contracts/core/VinuSwapPool.sol)), and on the route without 7702 that payer would be the session contract, not the trader. The trader's identity must come from a trusted source and be bound to the current swap, because a fee manager learns only `tx.origin`, the fee and its caller: the pool for the pool's own **Fee manager**, or the OverridableFeeManager for a **Fee override**, which it calls on the pool's behalf ([`OverridableFeeManager.sol` lines 31-36](../../contracts/periphery/OverridableFeeManager.sol)). Both mechanisms in option 3b need attribution authenticated for this specific swap, not just for the transaction: the fee manager reads the trader from an allow-listed session contract only through a mechanism that proves the fee call belongs to that contract's current swap, or the router carries authenticated trader attribution through the pool to the fee manager (a router and interface change). This document does not design either mechanism. The wallet-vendor note already names a non-`tx.origin` discount as the condition for revisiting self-hosted 7702 ([wallet-vendor.md line 100](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/plans/100x/wallet-vendor.md)).

## Limits of this evidence

- Payback is shown from source (F3), not by a run: anvil has no Payback. The verdict does not rest on it: it rests on who signs the outer transaction (F2, F3), which no session-key route can make the trader without the trader's wallet signing.
- The testnet run (#61) and a review scope are not prepared, because the acceptance criteria exclude them on **not feasible**.
- The account survey read audit reports for auditor, date and scope only, not findings. No implementation is chosen, so the findings do not affect the verdict.
- Wallet behaviour on chain 207 was not tested: whether any bring-your-own wallet delegates or batches there (it would matter for option 2), or offers automatic signing (it would give a trader prompt-free trading without any VinuSwap change, so it does not change what VinuSwap can build).
- Case F and the route without 7702 are sketches for the owner's decision, not designs: case F's fixture has no caps, expiry, revocation or linked-key consent, and the session-contract route was not run.
