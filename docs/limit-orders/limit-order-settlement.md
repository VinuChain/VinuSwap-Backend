# Limit-order settlement (L-SPEC)

This is the specification for keeper-filled limit orders on VinuSwap (chain 207). It covers the settlement contract, how orders reach keepers, keeper incentives and monitoring, the custody model and the threat model. It also covers how fills interact with VinuChain's `tx.origin`-keyed **VINU discount** and sender-keyed **Gas refund**.

- Ticket: [VinuSwap-Backend#26](https://github.com/VinuChain/VinuSwap-Backend/issues/26), part of the [Phase 4 map](https://github.com/VinuChain/VinuSwap-Frontend/issues/169).
- Implemented by: [#27](https://github.com/VinuChain/VinuSwap-Backend/issues/27) (contract and tests), [#77](https://github.com/VinuChain/VinuSwap-Backend/issues/77) (deployment and handover tooling), [#29](https://github.com/VinuChain/VinuSwap-Backend/issues/29) (keeper), [VinuSwap-Frontend#145](https://github.com/VinuChain/VinuSwap-Frontend/issues/145) (Limit tab). Deployed by [#45](https://github.com/VinuChain/VinuSwap-Backend/issues/45). Keeper provisioned by [#47](https://github.com/VinuChain/VinuSwap-Backend/issues/47).
- Normative interfaces: [`ILimitOrderSettlement.sol`](ILimitOrderSettlement.sol), which holds `ILimitOrderSettlement` (trading) and `ILimitOrderSettlementAdmin` (ownership and pause). Comparison of audited designs: [`research-audited-designs.md`](research-audited-designs.md).
- **Changes go here first.** #27 follows this spec exactly. Any deviation is a pull request against this file before code changes.

The words **must**, **must not** and **may** are normative. Glossary terms (**VC**, **WVC**, **Payback**, **Refund quota**, **Gas refund**, **Fee manager**, **VINU discount**, **VinuSafe**, **Deployer EOA**, **Registry**) follow [VinuSwap-Frontend GLOSSARY.md](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/GLOSSARY.md). This spec adds the following terms:

| Term | Meaning |
| --- | --- |
| Limit order | A trader's standing instruction to sell `amountIn` of `tokenIn` for at least `minAmountOut` of `tokenOut` by `deadline`. |
| Settlement contract | `LimitOrderSettlement`, the contract specified here. It escrows orders and settles fills. |
| Fill | A transaction that swaps part or all of an order's remaining escrow through the SwapRouter and delivers the output to the order's recipient. |
| Keeper | Any account that sends fills. VinuSwap runs one production keeper (#29, #47), but filling is permissionless. |
| Keeper fee | VC the trader escrows at placement. It is paid pro rata to whoever fills. |
| Self-fill | A fill sent by the order's owner (or any wallet the trader controls). |

## 1. Decisions at a glance

| # | Decision | Section |
| --- | --- | --- |
| D1 | **On-chain placement with escrow.** The trader's own transaction places the order and escrows the tokens. There is no off-chain order book and no signed-order API, so there is no OpenAPI file. | §3, §7 |
| D2 | **Permissionless fills through the live SwapRouter** `0x48f450475a8b501A7480C1Fd02935a7327F713Ad`, against current-factory pools only. | §5.4 |
| D3 | **Minimum net proceeds are checked at the recipient.** The recipient's measured `tokenOut` balance increase must be at least `ceil(minAmountOut × fillIn / amountIn)`. All output goes to the recipient, so price improvement and any filler discount accrue to the trader. | §5.4 |
| D4 | **The keeper fee is VC escrowed at placement** and paid pro rata to the filler. There is no protocol fee. | §5.4, §8 |
| D5 | **Partial fills are opt-in per order** (`minFillIn > 0`), with a no-dust rule. | §5.4 |
| D6 | **Replay protection comes from on-chain state.** Order ids are never reused and remaining amounts only shrink. No signatures exist to replay. | §5.7 |
| D7 | **The owner cancels at any time; anyone cancels after the deadline.** Escrow always returns to the owner. Cancel is never paused. | §5.5 |
| D8 | **VinuSafe owns the contract through two-step ownership** (OpenZeppelin `Ownable2Step`). Its only powers are pause and unpause of placement and fills, plus ownership transfer. It cannot move escrow. | §9 |
| D9 | **Deploy paused, hand over, then unpause.** The deployer starts the transfer, VinuSafe accepts, and only then does VinuSafe unpause. | §9.3 |
| D10 | **Solidity 0.8.x with `evmVersion: shanghai`**, OpenZeppelin Contracts 5.x, immutable (no proxy). | §5.1 |
| D11 | Fills are keyed to the filler, and two identities matter. The **VINU discount** follows the transaction sender (`tx.origin`), and so does the **Gas refund**. The keeper fee goes to `fill`'s `msg.sender`, which is a contract when the fill is forwarded (for example the keeper's `KeeperBatch`, §8.2). The order's guarantee never depends on any of these. | §6 |

## 2. Facts this design rests on

Each fact was checked against its primary source on 2026-12-24. Chain reads are read-only `eth_call`, `eth_getCode`, `eth_getTransactionReceipt` and `vc_` calls against `https://rpc.vinuchain.org` (chain id 207). That endpoint is not an archive node, so historical block reads can fail with `missing trie node`. Every chain fact below was read again at head (blocks 15717053–15717297) with identical results. Re-run them from the repo root (after `npm ci`) with the scripts in [`evidence/`](evidence/). Each script asserts the values stated here, exact where the source is immutable (receipts, gas measurements) and as stated bounds otherwise. It exits 1 on any mismatch or RPC error. Reads labelled *informational* in the output (the current gas price and the Safe's nonce) change over time, so they are checked only against a lower bound (`>= MinGasPrice`, `>= 22`), not an exact value.

- `chain_reads.js`: F1 for every current-factory pool, F3 for all six legacy pools, F6–F8, F10, F13 (log range, state retention, block time), and the §10 fee-path owners;
- `tx_origin_proof.js`: F2;
- `payback_receipts.js`: F4–F6;
- `evm_opcodes.js`: F9;
- `gas_sample.js`: F11, from 40 pinned transaction hashes, asserting the exact counts, per-hop ranges and block range;
- `payout_gas.js`: the §5.9 payout values against the live WVC, asserting the 60,000 execution revert, the exact gas left at 80,000 and 100,000, the delegated-EOA remainder, the return bomb with enough gas (VC) and at the lowest passing gas (WVC), and the revert-bomb and EOA outcomes;
- `compile_interface.js`: both interfaces compile;
- `fill_math_model.py`: §5.4 arithmetic.

| # | Fact | Evidence |
| --- | --- | --- |
| F1 | Every current-factory pool asks `OverridableFeeManager` `0xA15770c5692646667c195446996e1fE9D210374c` for its fee. That contract's default is `NoDiscount` `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be`, with no per-pool override. **VINU discounts are inactive on current pools today.** `OverridableFeeManager` and the Controller are owned by the Deployer EOA `0x12BD0b15D5010De455DCe7944265Fe1D35a84023` (§10). | Block 15717093: all 47 pools in the factory's `PoolCreated` logs (including `0x2f50…7112` USDT/WVC and `0x5174…B9cC` VINU/WVC) return `feeManager() = 0xA157…374c`, with `feeManagerOverride(pool) = 0x0`. `defaultFeeManager()` is `0xb961…a1be`, and `computeFee(3000)` called as a pool returns 3000. Matches [`docs/OWNERSHIP.md`](../OWNERSHIP.md) "Live state". |
| F2 | `TieredDiscount` keys the discount on **`tx.origin`**, not `msg.sender`. | Source: [`contracts/periphery/TieredDiscount.sol`](../../contracts/periphery/TieredDiscount.sol) `computeFee` returns `computeFeeFor(fee, tx.origin)`. Live proof at block 15716403, using `eth_call` with a state-override forwarder contract that holds 0 VINU and calls the deployed `TieredDiscount` `0x58818859dD0179498c530f549270F40fEB48579E`: `computeFee(2500)` returns **625** (75% off) when `tx.origin` is a wallet holding about 795T VINU, and **2500** when `tx.origin` is `0x…01`. Through the same forwarder, `NoDiscount.computeFee(3000)` returns 3000 for both origins. |
| F3 | The six legacy pools call `TieredDiscount` `0x5881…579E` directly, so the discount **is live there**. The current SwapRouter cannot reach them. | All six legacy pools in [`docs/deployments/vinuchain-207.json`](../deployments/vinuchain-207.json) return `feeManager() = 0x5881…579E`, and their `factory()` is one of the legacy factories `0x822F…5939` or `0x9070…54C5`. `SwapRouter.factory()` is `0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe` (the current factory). |
| F4 | The **Gas refund** is computed from the Refund quota of **the transaction sender** (`msg.From()`) and credited to that sender. Callee contracts play no part. Failed transactions are refunded too. Refunds are suppressed when the base fee is above the floor. | VinuChain node at [`183d158`](https://github.com/VinuChain/VinuChain/tree/183d158e3ed9924956f5dbe5263743d8b7e46212): [`evmcore/state_processor.go#L155`](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_processor.go#L155) `GetAvailablePaybackByAddress(msg.From(), evm)`. [`evmcore/state_transition.go#L440-L498`](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L440-L498) `refundGas` computes `feeRefund = min(fee, availableQuota)` and calls `AddBalance(st.msg.From(), …)`. The congestion guard is at L466-L471 (no refund while `baseFee > BaseFeeFloor`). |
| F5 | Live receipts agree with F4. Senders who have staked in Payback get a `feeRefund`, including on contract calls through the SwapRouter. Unstaked senders get 0. | Full refund: [`0x0cc7…357b`](https://vinuexplorer.org/tx/0x0cc7fefebf7a310768a5256f5f8239ff30e7047489b3202032f855d43fb9357b) (sender stakes 2000 VC; fee = `feeRefund` = 5611968870400000 wei). Partial refund: [`0x5716…f662`](https://vinuexplorer.org/tx/0x5716c631381988fb0fe21742e14aa82bd4c58ce4a671ac2621027550429ef662) (fee 5529920244960000, `feeRefund` 2704849262320000). Refund on a reverted tx (status 0): [`0x53ac…8427`](https://vinuexplorer.org/tx/0x53ac3249f61856b2b980813592bd299c9e04db50f0ba8e479a9ac4b5f8c78427). Zero: [`0x79b3…ea1c`](https://vinuexplorer.org/tx/0x79b3188d720c1bd3320b1436246bf529f1f365ee7204812d45e943b3c9beea1c) (sender stake 0, `vc_getPaybackBalance` 0). |
| F6 | The Payback contract is `0x5D989A2d65d049e2198D91d8ddc31C918f2544AB`, `minStake()` is 10 VC, and `Economy.MinGasPrice` is 40 gwei. | `vc_getRules("latest")` returns `Economy.QuotaCacheAddress = 0x5d98…44ab` and `NetworkID = 207`. `minStake()` returns `0x8ac7230489e80000` (10e18). `MinGasPrice = 40000000000`, equal to the base fee at block 15716413. Consistent with [VinuChain-Docs `feeless-transactions.md`](https://github.com/VinuChain/VinuChain-Docs/blob/338cafc810915b7380c2a3b00bea656b1573b074/technical-docs/smart-contracts/feeless-transactions.md). |
| F7 | `SwapRouter` `0x48f4…13Ad` is wired to `WETH9() = WVC 0xEd8c5530a0A086a12f57275728128a60DFf04230` and `factory() = 0xd74d…3EEe`. Its `exactInput` charges `msg.sender` for the first hop, checks `deadline` and `amountOutMinimum`, and only accepts callbacks from pools derived from its factory. Two behaviours matter here. Intermediate hops are custodied by the router itself (`hasMultiplePools ? address(this) : recipient`). When the token owed is WVC and the router holds at least that much VC, it pays the pool from its own VC instead of pulling from the payer. Its `sweepToken` and `refundETH` are callable by anyone. | Chain reads at block 15716288. Source: [`contracts/periphery/SwapRouter.sol`](../../contracts/periphery/SwapRouter.sol) L132-L166 (`payer = msg.sender`, `checkDeadline`, `'Too little received'`, intermediate custody at L147). The callback is checked through `CallbackValidation.verifyCallback` (L65). [`base/PeripheryPayments.sol`](../../contracts/periphery/base/PeripheryPayments.sol) has VC-first `pay` at L58-L61, plus public `sweepToken` (L30) and `refundETH` (L44). |
| F8 | Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3`, the Arachnid CREATE2 deployer `0x4e59…956C` and the canonical Safe v1.4.1 MultiSend `0x3886…B526` and MultiSendCallOnly `0x9641…02e2` have **no code** on chain 207. | `eth_getCode` returns empty at block 15717093. |
| F9 | Chain 207 executes PUSH0, TSTORE/TLOAD and MCOPY but rejects BLOBBASEFEE (`0x4a`). It is post-Shanghai but not full Cancun. | `eth_call` of creation code at block 15716382: `0x5f5ff3` OK, the TSTORE/TLOAD probe returns 1, MCOPY OK, and `0x4a…` fails with "invalid opcode: opcode 0x4a not defined". |
| F10 | VinuSafe `0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a` is a Safe `VERSION() = 1.4.1` with threshold 2 and 3 owners. Its singleton is the non-canonical `0x4C8E030234284C3A857cFA413b0D793aB8844429`. | Block 15716288: `getThreshold() = 2`, `getOwners()` returns 3 addresses, `nonce() = 22`. Storage slot 0 is `0x…4c8e0302…4429`. |
| F11 | A successful single-hop SwapRouter swap costs 133,951–154,098 gas on chain 207. Two-hop swaps cost 218,074–233,863 (8 transactions) and three-hop swaps 305,209–309,838 (2 transactions). The gas price is about 40.98 gwei. | Receipts of the 40 most recent SwapRouter transactions as of 2026-12-24 (blocks 15622276–15715065), pinned by hash in `gas_sample.js`, with hop counts decoded from calldata: 25 successful single-hop, 10 successful multi-hop, 5 reverted. `eth_gasPrice` = 40975720000. |
| F12 | ADR 0002 rules out relayers and sponsored gas *for the trader's own transactions*. It exists because a relayer would move `tx.origin` off the trader. | [VinuSwap-Frontend `docs/adr/0002-bring-your-own-wallets.md`](https://github.com/VinuChain/VinuSwap-Frontend/blob/main/docs/adr/0002-bring-your-own-wallets.md). |
| F13 | `https://rpc.vinuchain.org` rejects `eth_getLogs` when `toBlock − fromBlock > 100000` ("too wide blocks range, the limit is 100000"): an inclusive span of 100,001 blocks is accepted and 100,002 is rejected. Consumers use chunks of at most 100,000 blocks. It retains only recent state, and how much varies. `eth_getBalance` 10 blocks back succeeded in every probe. At blocks 15717290–15717297, 20, 30, 50, 64, 100, 128, 200, 500, 1,000 and 10,000 blocks back all failed with `missing trie node`. At block 15717009, 50 blocks back also failed, but one probe near block 15717234 succeeded at 50. No consumer may rely on state older than 10 blocks. Blocks averaged about 8.85 s over the last 10,000, so `MAX_LIFETIME` (180 days) is about 1.76M blocks. | Read at block 15717009. Probes on 2026-12-24. `chain_reads.js` asserts the exact range boundary, a 10-block-back success, a 10,000-block-back failure and an average block time between 7 and 11 s. |
| F14 | **Finality assumption.** A block the network has decided is final as long as no more than 1/3 of the validator stake is Byzantine. Two forked events cannot both be forkless-caused by one event unless more than 1/3 of the stake is Byzantine, and the election returns an error in that case instead of deciding again. A decided block takes the next block index and is stored once. The block-record path only fills in a block the node does not have, and only if its record hash matches the voted result. No code path replaces a decided block, and the removed-logs notification is declared but never posted. The §9.3 explorer check before unpausing relies on this: a decided block that is replaced is outside the assumption, and an RPC that serves a history the network never decided is the consistently lying RPC outside the handover's trust boundary. This is not a claim that a reorganisation can never happen. | VinuChain node source, read 2026-12-25: lachesis-base [`dag_indexer.go` L29-L30](https://github.com/VinuChain/lachesis-base/blob/e32f1c1c7ca570d84a47af2c1915a27794ec19fd/abft/dagidx/dag_indexer.go#L29-L30) and [`election_math.go` L67](https://github.com/VinuChain/lachesis-base/blob/e32f1c1c7ca570d84a47af2c1915a27794ec19fd/abft/election/election_math.go#L67), [L79](https://github.com/VinuChain/lachesis-base/blob/e32f1c1c7ca570d84a47af2c1915a27794ec19fd/abft/election/election_math.go#L79); VinuChain [`block_processor.go` L257](https://github.com/VinuChain/VinuChain/blob/8b88cc49d11e56635385413fe8f9eaec1969c1ac/gossip/block_processor.go#L257) and [L836](https://github.com/VinuChain/VinuChain/blob/8b88cc49d11e56635385413fe8f9eaec1969c1ac/gossip/block_processor.go#L836), [`c_llr_callbacks.go` L127](https://github.com/VinuChain/VinuChain/blob/8b88cc49d11e56635385413fe8f9eaec1969c1ac/gossip/c_llr_callbacks.go#L127) and [L142-L154](https://github.com/VinuChain/VinuChain/blob/8b88cc49d11e56635385413fe8f9eaec1969c1ac/gossip/c_llr_callbacks.go#L142-L154), [`evmcore/notify.go` L35-L36](https://github.com/VinuChain/VinuChain/blob/8b88cc49d11e56635385413fe8f9eaec1969c1ac/evmcore/notify.go#L35-L36) (declared; no publisher in the node source). |

## 3. Options considered

Range orders (single-tick LP positions) are not a limit-order mechanism. The position converts back if the price reverses before withdrawal, so they are excluded (map 116, "Out of scope").

[`research-audited-designs.md`](research-audited-designs.md) compares the two audited designs the brief names, from their source and audits. Each option, measured against VinuChain:

| | A. UniswapX-style signed orders | B. 1inch LOP v4-style signed orders | **C. On-chain escrow (chosen)** |
| --- | --- | --- | --- |
| Placement | Off-chain EIP-712 signature, through an order API | Off-chain EIP-712 signature, through an order API | Trader's own `placeOrder` transaction |
| Funds before fill | Trader's wallet, pulled via Permit2 at fill | Trader's wallet, pulled via allowance at fill | Escrowed in the contract |
| Replay protection | Permit2 unordered-nonce bitmap | Bit or remaining-amount invalidators, epochs | Order id plus stored remaining amount (§5.7) |
| Partial fills | None: the Permit2 nonce is spent on the first fill | Allowed unless the maker sets `NO_PARTIAL_FILLS`. Several fills need `ALLOW_MULTIPLE_FILLS`. The taker amount rounds up, in the maker's favour. A 1-wei fill can kill a partial order that is not multi-fill. | Opt-in, `requiredOut` rounds up, with a `minFillIn` floor and a no-dust rule (§5.4) |
| Cancel | On-chain nonce invalidation (no off-chain cancel exists) | On-chain `cancelOrder`, bit invalidation and epochs. Not paused. | On-chain `cancelOrder`, final when mined, never paused |
| Filler pay | Spread only, no fee field | Spread only, no fee field | Explicit keeper fee in VC (§8.1) |
| Owner powers | Sets the fee controller (fee ≤ 5 bps). One-step ownership. | Pauses fills. One-step ownership. | Pauses placement and fills. Two-step ownership (§9) |
| Needs on chain 207 | **Permit2, which is absent (F8)**, plus a reactor. Its new-chain playbook deploys Permit2 through the CREATE2 deployer, also absent. | The LOP contract (solc 0.8.30, OpenZeppelin 5.1) | Settlement contract only |
| Off-chain infrastructure | Order API with admission, persistence, cancel and status | Same | None. The chain is the order book. |
| Placement cost | Gasless (approval only) | Gasless (approval only) | Measured by #27 at 232,016 to 283,316 executed gas (the first order on a fresh contract costs most), about 0.010 to 0.012 VC at today's 41 gwei before the penalty on unused gas (F11, [`gas-report.md`](gas-report.md)). Refundable through Payback (F4). |
| Fill guarantee | Reactor delivers exactly the signed outputs: an ERC-20 `transferFrom` from the filler, or a native transfer from the reactor's balance for native outputs. No balance-delta check. | Contract pulls exactly the taking amount from the taker on the ordinary ERC-20 path. With WETH as the taker asset, it can take `msg.value` from the taker and can deliver native ETH to the maker's receiver. No balance-delta check. | Recipient balance delta (D3) |

Neither audited codebase is adopted. UniswapX needs Permit2, which is absent. 1inch LOP's signed-order model brings the off-chain transport, signatures and invalidators that option C avoids. Both push the risk of tokens that charge fees on transfer onto users. Their patterns carry over, as research's "Lessons" section lists:

- the domain is bound into replay protection;
- state is marked before external calls, behind `nonReentrant`;
- rounding favours the order owner;
- partial fills have a floor;
- owner powers stay away from user funds;
- cancel works while paused;
- there are no hard-coded gas stipends.

This spec adopts each of those, and adds a recipient balance-delta check, which neither design has.

**Why C.**

1. On VinuChain, the usual reason for signed orders, gasless placement, mostly falls away. Placement costs a measured 0.010 to 0.012 VC (§3), and Payback refunds it for staked wallets (F4–F6). The trader's own placement transaction also keeps them inside ADR 0002: no relayer, and `tx.origin` stays theirs (F12).
2. C needs no Permit2, which chain 207 lacks (F8). It needs no signature verification, so EIP-712, EIP-1271 and signature malleability all leave the attack surface. It also needs no off-chain order store, whose loss or compromise would lose orders.
3. A cancel is final the moment it is mined, and the chain is the single source of status. Every step's evidence is a transaction hash (§7.5).
4. Anyone can fill, including the trader. A dead keeper never strands an order (T4).

**Costs of C, accepted:**

- Escrow concentrates open-order funds in one contract. This is mitigated by escrow invariants (§5.2), a small surface and the audit (#28).
- Placing and cancelling cost gas. This is mitigated by Payback.
- Orders are public before they fill. The trader's limit is the guarantee (T2).

## 4. Order model

An order is created from `PlaceParams` (see the interface) and stored as `Order`. It has these fields:

| Field | Type | Rule at admission |
| --- | --- | --- |
| `owner` | address | `msg.sender` of `placeOrder`. Only the owner can cancel before the deadline. Refunds always go to the owner. |
| `tokenIn` | address | Non-zero, has code, and differs from `tokenOut`. Must equal `WVC` when `nativeIn` is set. |
| `tokenOut` | address | Non-zero and has code. The output for VC is WVC, which is never unwrapped (non-goal N4). |
| `recipient` | address | Non-zero, not the settlement contract and not `ROUTER` (the router would keep the output). It receives every fill's output. The UI defaults it to the owner. |
| `amountIn` | uint128 | Greater than 0. The escrow must receive exactly this amount (fee-on-transfer tokens are rejected, §5.3). |
| `minAmountOut` | uint128 | Greater than 0. The minimum **net** `tokenOut` for the whole `amountIn`. The limit price is `minAmountOut / amountIn`. |
| `minFillIn` | uint128 | 0 means all-or-nothing. A value greater than 0 enables partial fills with this minimum chunk. Must be at most `amountIn`. |
| `keeperFee` | uint128 | VC (wei), may be 0. Escrowed with the call. |
| `deadline` | uint64 | Strictly after `block.timestamp` and at most `block.timestamp + MAX_LIFETIME`. Fills are allowed while `block.timestamp <= deadline`. |
| `nativeIn` | bool | If true, `msg.value` must equal `uint256(amountIn) + keeperFee` and the contract wraps `amountIn` into WVC. If false, `msg.value` must equal `keeperFee`. |

Status: `Open` → `Filled`, or `Open` → `Cancelled`. Both are terminal. `Expired` is derived, never stored: it is an `Open` order with `block.timestamp > deadline`. "Partially filled" is an `Open` order with `filledIn > 0`.

Constants: `MAX_LIFETIME = 180 days`, `MAX_HOPS = 3`.

**Arithmetic width.** Every product and every sum of two order amounts is computed in `uint256`, with an operand widened **before** the operation. Solidity evaluates `uint128 × uint128` and `uint128 + uint128` in `uint128` and would revert on overflow. This covers `uint256(minAmountOut) × fillIn`, `uint256(keeperFee) × fillIn`, `uint256(amountIn) + keeperFee` at native placement and `uint256(refundIn) + refundFee` for the combined cancel payout. #27 tests each at `type(uint128).max`.

## 5. Settlement contract

### 5.1 Toolchain and form

- Solidity **0.8.x** with checked arithmetic. #27 pins the exact version at 0.8.24 or later (0.8.26), and Hardhat 2.26 in this repo supports it. Use **`evmVersion: "shanghai"`**. Chain 207 rejects BLOBBASEFEE (F9), so `cancun` must not be targeted. The contract and the OpenZeppelin 5.x sources it imports get that compiler through per-file overrides in `hardhat.config.ts`, beside the existing 0.7.6 builds. It is not a compiler-list entry, because Hardhat would then compile every open-pragma source (such as `ISwapRouter` at `>=0.7.5`) with it instead of 0.7.6.
- OpenZeppelin Contracts **5.x**, added as a separate, npm-aliased dependency so the 0.7.6 build keeps OpenZeppelin 3.4. Use `Ownable2Step`, `Pausable`, `ReentrancyGuard`, `SafeERC20` (`forceApprove`) and `Math.mulDiv` / ceiling division.
- The SwapRouter is called through the repo's `ISwapRouter` interface (`pragma >=0.7.5`, which compiles under 0.8).
- **No proxy, no `selfdestruct`, no `delegatecall`.** The router, WVC and factory are constructor immutables.
- Constructor: `(address router, address wvc, address factory, address initialOwner)`. It must require `IPeripheryImmutableState(router).WETH9() == wvc` and `IPeripheryImmutableState(router).factory() == factory`, otherwise reverting `RouterMismatch`, using [`contracts/periphery/interfaces/IPeripheryImmutableState.sol`](../../contracts/periphery/interfaces/IPeripheryImmutableState.sol) (`ISwapRouter` does not declare these getters). It must record `DEPLOY_BLOCK = block.number` as an immutable, and it must start **paused**.

### 5.2 State and invariants

State:

- `orders[id]`.
- `nextOrderId`, which starts at 1.
- `escrowedToken[token]`, the sum of `amountIn − filledIn` over `Open` orders with that `tokenIn`.
- `escrowedNative`, the sum of `keeperFee − keeperFeePaid` over `Open` orders.

Invariants, which #27 tests as fuzz or invariant properties:

- **I1** For every token: `IERC20(token).balanceOf(this) >= escrowedToken[token]`.
- **I2** `address(this).balance >= escrowedNative`.
- **I3** For every order: `filledIn <= amountIn`, `keeperFeePaid <= keeperFee`, and both only grow. A `Filled` order has `filledIn == amountIn` and `keeperFeePaid == keeperFee`.
- **I4** A fill lowers the contract's `tokenIn` balance by exactly `fillIn`, does not lower its `tokenOut` balance, and leaves the router's balance of every intermediate token of the path unchanged, counting the router's VC together with its WVC (§5.4 post-checks). A cancel lowers the contract's `tokenIn` balance by exactly the refunded amount (§5.5). Apart from those and the keeper-fee payout (§5.9, which may deliver WVC through the fallback), the contract approves and transfers no token during a fill.
- **I5** Summed over an order's fills, the recipient received at least `ceil(minAmountOut × filledIn / amountIn)` (each fill rounds up, §5.4). That is `minAmountOut` for a `Filled` order, and the pro-rata minimum for a partially filled or cancelled one. Keeper fees paid sum to at most `keeperFee`, and to exactly `keeperFee` if the order fills completely.
- **I6** No privileged function changes any order, `escrowedToken` or `escrowedNative`, or moves any token or VC.

### 5.3 `placeOrder(PlaceParams) payable → orderId`

The function is `nonReentrant` and `whenNotPaused`. It runs these steps in order:

1. Validate every admission rule in §4, reverting with the matching error from the interface.
2. Set `orderId = nextOrderId++` and store the order as `Open`. Add `amountIn` to `escrowedToken[tokenIn]` and `keeperFee` to `escrowedNative`.
3. Pull the escrow. If `nativeIn`, call `WVC.deposit{value: amountIn}()`. Otherwise read `balanceOf(this)`, call `safeTransferFrom(owner, this, amountIn)`, and require the balance increase to equal `amountIn` exactly. Otherwise revert `TransferAmountMismatch`.
4. Emit `OrderPlaced`.

The trader approves exactly `amountIn` beforehand (the UI must not request an unlimited approval). With `nativeIn`, no approval is needed.

### 5.4 `fill(orderId, fillIn, path) → amountOut`

The function is `nonReentrant` and `whenNotPaused`. Anyone may call it. It runs these steps in order:

1. **Checks.**
   - The order exists (`UnknownOrder`), is `Open` (`OrderNotOpen`), and `block.timestamp <= deadline` (`OrderExpired`).
   - Let `rem = amountIn − filledIn`. Then `0 < fillIn <= rem`.
   - If `minFillIn == 0`, then `fillIn == rem` (all-or-nothing).
   - Otherwise, `fillIn >= minFillIn`, and `rem − fillIn` is either 0 or at least `minFillIn` (no dust). Admission (`minFillIn <= amountIn`) and the no-dust rule keep every open remainder at or above `minFillIn`, so the final remainder always meets the chunk minimum and needs no exception.
   - Any failed amount rule reverts `InvalidFillAmount`.
   - `path` is a Uniswap-v3 path of length `20 + 23·h` with `1 <= h <= MAX_HOPS`, whose first token is `tokenIn` and last token is `tokenOut` (`InvalidPath`).
2. **Amounts.**
   - `req = ceilDiv(uint256(minAmountOut) × fillIn, amountIn)`. The product of two uint128 values cannot overflow uint256.
   - `fee = (fillIn == rem) ? keeperFee − keeperFeePaid : floor(uint256(keeperFee) × fillIn / amountIn)`. The result is at most `keeperFee`, so it fits uint128.
3. **Effects, before any external call.**
   - Add `fillIn` to `filledIn` and `fee` to `keeperFeePaid`.
   - Subtract `fillIn` from `escrowedToken[tokenIn]` and `fee` from `escrowedNative`.
   - If `filledIn == amountIn`, set `status = Filled`.
4. **Interactions.**
   - Snapshot `bIn = tokenIn.balanceOf(this)`, `bOut = tokenOut.balanceOf(this)` and `bRcpt = tokenOut.balanceOf(recipient)`. For each intermediate token `t` of the path (at most `MAX_HOPS − 1`), also snapshot the router's holding `rt`: `t.balanceOf(ROUTER)`, or `WVC.balanceOf(ROUTER) + ROUTER.balance` when `t` is WVC.
   - Call `forceApprove(ROUTER, fillIn)`.
   - Call `ROUTER.exactInput({path, recipient: recipient, deadline: block.timestamp, amountIn: fillIn, amountOutMinimum: req})`.
   - Call `forceApprove(ROUTER, 0)`.
5. **Post-checks.**
   - `bIn − tokenIn.balanceOf(this) == fillIn` and `tokenOut.balanceOf(this) >= bOut`, otherwise revert `EscrowViolation`. This is I4, and it protects every other order's escrow. The exact debit also rejects a fill where the router paid from its own VC (F7).
   - For each intermediate `t`, the router's holding (measured as in the snapshot) equals `rt`, otherwise revert `EscrowViolation`. An increase means a later hop stopped at its price limit and stranded part of the trader's swap in the router, where anyone can sweep it (F7). A decrease means a hop was paid from tokens already in the router, for example after a taxed transfer delivered less than the pool reported. Counting the router's VC with its WVC lets a fill through when the router pays a WVC hop from stray VC (F7): the router then keeps the hop's WVC instead, the sum is unchanged, and the trader's swap is unaffected.
   - I1 holds for `tokenIn` and `tokenOut`.
   - `amountOut = tokenOut.balanceOf(recipient) − bRcpt` and `amountOut >= req`, otherwise revert `InsufficientOutput`. Measuring at the recipient catches fee-on-transfer output tokens that the router's own `amountOutMinimum` check would miss.
6. Pay `fee` in VC to `msg.sender` (§5.9). Emit `OrderFilled(orderId, msg.sender, fillIn, amountOut, fee, amountIn − filledIn)`.

Consequences, stated so that the frontend and keeper rely on them:

- The **limit price holds per fill**: `req / fillIn >= minAmountOut / amountIn` (rounding up). All output goes to the recipient, so any price improvement and any **VINU discount** the filler earns raise the trader's proceeds. Nobody else captures them inside the contract.
- The keeper chooses `fillIn` and `path`. The keeper may pick any path that meets `req`, so price improvement beyond the limit is **not** guaranteed (T2).
- Pools are only those the router derives from the current factory (F7). Legacy pools are out of reach (F3, N2).
- The arithmetic was property-tested over 200,000 random orders and 268,839 fills, sampling amounts across the whole uint128 range. Per-fill price was never below the limit, fees summed exactly to `keeperFee`, the sum of `req` stayed within `[minAmountOut, minAmountOut + fills − 1]`, and dust and all-or-nothing rules held ([`evidence/fill_math_model.py`](evidence/fill_math_model.py)). #27 must port that test into its suite.

### 5.5 `cancelOrder(orderId)`

The function is `nonReentrant` and **not** paused.

1. Checks, in this order: the order exists (`UnknownOrder`), is `Open` (`OrderNotOpen`), and the caller is `owner` or `block.timestamp > deadline` holds (`NotOrderOwner`).
2. Effects: set `status = Cancelled`, then subtract `refundIn = amountIn − filledIn` from `escrowedToken` and `refundFee = keeperFee − keeperFeePaid` from `escrowedNative`.
3. Refund to **`owner`**, never to the caller or the recipient, in this order:
   1. Snapshot `b = tokenIn.balanceOf(this)`.
   2. Move the escrow: `WVC.withdraw(refundIn)` if `nativeIn`, otherwise `safeTransfer(tokenIn, owner, refundIn)`.
   3. Immediately, **before any VC payout**, require `b − tokenIn.balanceOf(this) == refundIn` and I1 for `tokenIn`, otherwise revert `EscrowViolation`. Placement only checks what the contract receives, so a token that charges the **sender** extra on outgoing transfers would otherwise take the extra from other orders' escrow of the same token. Running the check before the payout keeps the payee's code out of the measured window, and keeps the token's `balanceOf` calls out of the payout reserve (§5.9).
   4. Pay VC (§5.9): `uint256(refundIn) + refundFee` as **one** payout if `nativeIn`, otherwise `refundFee`. The payout is the last external call before the event.
   - The owner's credit is deliberately **not** checked. A token that starts charging a fee on receipt after placement then delivers less to that order's owner. Checking the credit would instead make that order impossible to cancel, and lock its funds for good. The shortfall falls only on the owner of an order in that token.
4. Emit `OrderCancelled(orderId, msg.sender, refundIn, refundFee, block.timestamp > deadline)`.

After the deadline, the keeper, VinuSafe or anyone may cancel expired orders to return the funds. `MAX_LIFETIME` bounds how long an order can stay open, and with it how long anyone but its owner must wait to return its funds. It is not a guaranteed exit. Cancel still depends on the contract's cancel path and on `tokenIn` transferring correctly, so a bug there, or a token that blocks or overcharges transfers, can leave that order's funds stuck (T12, T16).

### 5.6 Status and views

`getOrder`, `statusOf`, `remainingIn`, `requiredOut`, `feeFor`, `nextOrderId`, `escrowedToken`, `escrowedNative`, `ROUTER`, `WVC`, `FACTORY`, `DEPLOY_BLOCK`, `MAX_LIFETIME`, `MAX_HOPS`, `owner`, `pendingOwner` and `paused` are the full read surface. `requiredOut` and `feeFor` compute exactly what `fill` would use, so a keeper and the UI never re-derive the rounding.

An id is **unknown** when it is 0 or at least `nextOrderId`. Each view behaves as follows in every state:

| View | Unknown id | `Open`, before the deadline | `Open`, past the deadline (`Expired`) | `Filled` | `Cancelled` |
| --- | --- | --- | --- | --- | --- |
| `getOrder(id)` | reverts `UnknownOrder` | the stored `Order` | the stored `Order` (`status` reads `Open`) | the stored `Order` | the stored `Order` |
| `statusOf(id)` | `None` | `Open` | `Expired` | `Filled` | `Cancelled` |
| `remainingIn(id)`: escrow still held | reverts `UnknownOrder` | `amountIn − filledIn` | `amountIn − filledIn` (still escrowed until cancelled) | 0 | 0 |
| `requiredOut(id, fillIn)` and `feeFor(id, fillIn)` | revert `UnknownOrder` | the value `fill` would use. Reverts `InvalidFillAmount` if `fillIn` breaks a §5.4 amount rule | revert `OrderExpired` | revert `OrderNotOpen` | revert `OrderNotOpen` |

The error precedence for `requiredOut` and `feeFor` is the same as `fill`'s: `UnknownOrder`, then `OrderNotOpen`, then `OrderExpired`, then `InvalidFillAmount`.

### 5.7 Replay protection

- No signatures exist, so nothing can be replayed across chains or contracts. Every action is a transaction signed by its sender under the chain's own replay protection (account nonce and EIP-155 chain id).
- Order ids increment and are never reused.
- `filledIn` only grows and terminal states are final. Replaying the calldata of a fill can therefore only fill **remaining** escrow, under the same minimum-proceeds rule. A repeated `cancelOrder` reverts `OrderNotOpen`.
- An order cannot be filled after it is cancelled. Cancel and fill are both transactions, and whichever is mined first wins (T6).

### 5.8 Failure handling

Every failed check reverts the whole transaction. No partial state is written, and the escrow stays put.

| Situation | Result | Who acts |
| --- | --- | --- |
| Price is worse than the limit | `InsufficientOutput` (or the router's `Too little received`) | The keeper simulates first and does not send. |
| Order expired, filled or cancelled | `OrderExpired` / `OrderNotOpen` | The keeper drops it. The owner or anyone cancels an expired order. |
| Recipient cannot receive `tokenOut` (blocklisted token, reverting hook) | The fill reverts | The keeper backs off the order (§8.2). The owner cancels. |
| A token that charges fees or rebases | Placement reverts `TransferAmountMismatch` when the contract receives less than `amountIn`. A token that charges the sender extra on outgoing transfers passes placement, but its fills and cancels revert `EscrowViolation` (exact-debit checks, §5.4, §5.5), so that order's funds stay escrowed and no other order pays for it. On output, a fee is acceptable only while the recipient's **net** receipt is still `>= req`; below that the fill reverts `InsufficientOutput`. Rebasing breaks escrow accounting. | The UI lists only Registry tokens. **Supported** input tokens transfer exactly the amount asked, both into and out of the contract. Fee-charging (in either direction) and rebasing input tokens are unsupported. |
| Contract paused | `placeOrder` and `fill` revert (Pausable) | Owners can still cancel. |
| VC payout rejected by the receiver | Paid as WVC instead (§5.9) | None. |
| Path malformed or reaching a non-factory pool | `InvalidPath`, or the router's callback validation reverts | The keeper fixes its path set. |
| Path well formed, but a hop's fee tier has no pool | The router calls the computed pool address, which has no code, so the call reverts and the revert propagates. The settlement does not check pool existence itself, and nothing moves. | The keeper builds candidates only from pools in the factory's `PoolCreated` logs. |

### 5.9 Native VC

- Native input is wrapped at placement. Output is always the ERC-20 `tokenOut`, and WVC is never unwrapped on fills.
- VC payouts (the keeper fee to the filler, and on cancel one combined payout to the owner of the unfilled `nativeIn` escrow plus the unpaid fee) are skipped when the amount is 0. Otherwise the native payout is **always attempted first**:
  - The function requires `gasleft() >= PAYOUT_GAS_RESERVE + PAYOUT_MIN_CALL_GAS`, otherwise it reverts `InsufficientPayoutGas`.
  - It then makes an assembly `call` that **does not copy return data** (this defeats return-data bombs) and forwards `gasleft() − PAYOUT_GAS_RESERVE`.
  - The reserve must cover everything that happens after that point, even if the payee burns all the gas it was given:
    - the CALL's own charges, which come out of the reserve and not out of the forwarded gas: 9,000 for the value transfer, 2,600 for cold access ([EIP-150](https://eips.ethereum.org/EIPS/eip-150), [EIP-2929](https://eips.ethereum.org/EIPS/eip-2929)), and another 2,600 when the payee is an EOA with [EIP-7702](https://eips.ethereum.org/EIPS/eip-7702) delegated code and its delegate is cold. Chain 207's EVM executes such delegations: an `eth_call` to an address whose code is `0xef0100‖delegate` runs the delegate. A payee that fails has code, or delegated code, so the 25,000 new-account charge never applies on the fallback path;
    - the fallback with both WVC balances starting at zero (`deposit`, `transfer` and `NativePayoutWrapped`);
    - all bookkeeping after the payout (events and the reentrancy-guard exit). No token calls happen after a payout: `fill`'s post-checks and `cancelOrder`'s debit check both run before it.
  - `PAYOUT_GAS_RESERVE` is at least **100,000**. Measured against the live WVC with a cold, gas-burning payee and zero WVC balances ([`evidence/payout_gas.js`](evidence/payout_gas.js)), the payout reverts with a reserve of 60,000, leaves 7,826 gas after the fallback with 80,000, and leaves 27,826 with 100,000. A gas-burning EIP-7702 delegated EOA leaves 25,226 with 100,000, which is the extra 2,600 for the cold delegate. With enough gas forwarded, a successful 65,536-byte return delivers VC. At the lowest gas that passes the check, the same payee cannot pay for its own memory expansion, so its call fails and the payout falls back to WVC. A 65,536-byte revert delivers WVC. #27 measured the complete worst-case path in `fill` and `cancelOrder`, which must finish with at least 10,000 gas to spare. The value is **100,000**: every §11 payout case at its lowest passing gas leaves at least 22,386, the smallest being an ERC-20 cancel paying a gas-burning EIP-7702 delegated EOA ([`gas-report.md`](gas-report.md)).
  - `PAYOUT_MIN_CALL_GAS` is at least 10,000, enough for any EOA or ordinary `receive()`.
  - **What the gas check guarantees.** An EOA payee **without delegated code** always receives VC, whatever gas the caller supplies. An EOA with EIP-7702 delegated code behaves like a contract payee. A contract payee whose `receive()` needs more than the gas forwarded can get WVC instead when the transaction's sender supplies little gas. For a direct keeper fill the payee is the transaction's sender. For a forwarded fill the payee is `KeeperBatch`, whose gas the keeper also controls. A cancel after the deadline may be sent by a stranger, who can underfund it so that a contract owner gets WVC rather than VC, but never less value. Either way the payout is delivered.
- A payee that returns a huge amount of data from a **successful** call still receives VC. Return data is never copied, so its size costs the settlement nothing ([EIP-211](https://eips.ethereum.org/EIPS/eip-211)).
- Only if that attempted call fails does the contract deposit the amount into WVC, transfer WVC to the same address and emit `NativePayoutWrapped`. A payee contract therefore cannot block a cancel or a fill by rejecting VC.
- `receive()` accepts VC only from WVC (for `WVC.withdraw` on cancel). Other plain transfers revert. VC forced in by other means is ignored by the accounting (I2 is a `>=`). `receive()` is **not** `nonReentrant`, and it must stay that way: WVC calls it from inside `cancelOrder`, which holds the guard. It writes no state and makes no calls, so it needs no guard. It is part of the normative ABI.

### 5.10 Events

`OrderPlaced`, `OrderFilled`, `OrderCancelled` and `NativePayoutWrapped` (`ILimitOrderSettlement`), plus OpenZeppelin's `OwnershipTransferStarted`, `OwnershipTransferred`, `Paused` and `Unpaused` (`ILimitOrderSettlementAdmin`). The three order events carry every field a consumer needs, so the full order book can be rebuilt from logs alone (§7.2).

## 6. VINU discounts and Gas refunds

Both chain features key on the sender of the transaction: the **VINU discount** on `tx.origin` (F2), and the **Gas refund** on the sender's Refund quota (F4, F5). For a keeper fill the sender is the keeper, not the trader. The keeper fee is a third identity: it goes to `fill`'s `msg.sender`, which differs from the sender when a contract forwards the fill. This spec makes all three explicit, and the order's guarantee depends on none of them:

| Action | Sender (= `tx.origin`) | VINU discount keyed on | Gas refund credited to | Keeper fee paid to |
| --- | --- | --- | --- | --- |
| `approve` (ERC-20 placement) | Trader | No swap | Trader | — |
| `placeOrder` | Trader | No swap | Trader | — |
| `fill` by the keeper | Keeper | **Keeper's** VINU balance, if the pool's Fee manager discounts. No pool discounts today (F1). | **Keeper** | Keeper |
| `fill` forwarded by a contract (for example `KeeperBatch`, §8.2) | The EOA that sent the transaction | That EOA's VINU balance | That EOA | The forwarding contract (`msg.sender`) |
| Self-fill (`fill` by the trader) | Trader | Trader | Trader | Trader |
| `cancelOrder` by the owner | Trader | No swap | Trader | — |
| `cancelOrder` after the deadline by another account | Caller | No swap | Caller | — |
| VinuSafe `acceptOwnership`, `pause`, `unpause` | The Safe owner EOA that executes | No swap | That EOA | — |

Rules:

1. **The guarantee is the limit, not the discount.** `minAmountOut` is enforced at the recipient whatever fee the pool charges. Quotes and the limit-price helper in the UI use the **undiscounted** pool fee. The UI must not promise the trader's own VINU discount on keeper fills.
2. **Discounts flow to the trader.** A fill sends all output to the recipient (D3), so a discount the filler holds raises the trader's proceeds. Whether the production keeper holds VINU to unlock a tier is an owner decision under #47. No VINU holding is required by this spec.
3. **Self-fill keeps the trader's own discount and refund.** The UI offers "Fill it yourself" whenever the order is fillable at the current price. Its fee goes to the filler, which is the trader themselves.
4. **Refunds.** The trader's placement, approval and cancel transactions get the trader's Gas refund, and the UI shows each receipt's `feeRefund` through VinuSwap-Frontend#128's shared display. The keeper's Gas refund lowers the keeper's cost only. It does not change the keeper fee, and the keeper must not count on it, because refunds can be partial or zero under congestion (F4). The keeper may stake for Payback (#47).
5. **ADR 0002 holds.** The trader's own transactions are self-sent from a bring-your-own wallet. No relayer submits them and nobody sponsors their gas. The keeper sends its own, separate fill transactions, paid for by the trader's explicit keeper fee.

## 7. Order transport interface

Placement is on-chain (D1). The contract is the order book, and this section specifies its interface for admission, persistence, cancellation and status. There is no off-chain order API, so there is no OpenAPI file. #29's conditional "order API" work does not apply.

### 7.1 Admission

An order is admitted when `placeOrder` succeeds. The rules are §4's admission rules, enforced in §5.3. The transaction hash and the `OrderPlaced` log are the admission record.

Keepers apply an additional, off-chain **service policy** (§8.1), which decides whether they will fill an admitted order. That policy never affects the order's validity or anyone else's right to fill.

### 7.2 Persistence

Orders persist in contract storage until they reach a terminal state, and as `Order` records forever after. Consumers (the keeper, the UI, the indexer) rebuild state with `eth_getLogs` over `OrderPlaced`, `OrderFilled` and `OrderCancelled`, starting at the contract's own `DEPLOY_BLOCK()` (an immutable read from the chain, so it needs no Registry field), and confirm it with `getOrder` at head. The contract address comes from the Registry (Vinuchain-Lists#118).

The RPC rejects log ranges wider than 100,001 blocks inclusive (F13), and one `MAX_LIFETIME` is about 1.76M blocks, so every scan **must** be chunked. Consumers use a conservative chunk size of at most 100,000 blocks. The keeper persists its **order projection** (every known order's id and last known state) together with the last fully scanned block, in one atomic write, keyed by chain id and settlement address. A settlement address it has no saved state for, for example after the Registry switches to a replacement deployment, starts from that contract's own `DEPLOY_BLOCK()`, and state saved for another address is never reused. The cursor never advances past orders that are not yet saved. After a restart it loads both and resumes from the cursor. If the projection is missing or unreadable, it ignores the cursor and replays from `DEPLOY_BLOCK()`. A consumer restart therefore loses nothing. #29 tests a crash between scanning and saving, a restart with an order placed before the saved cursor, and a restart after the Registry switches to a new settlement address.

### 7.3 Cancellation

`cancelOrder` (§5.5). It is final when mined. There is no off-chain cancel.

### 7.4 Status

`statusOf(id)` returns `None`, `Open`, `Filled`, `Cancelled` or `Expired`. Combined with `getOrder(id).filledIn` it also yields "partially filled". The UI lists a wallet's orders with `eth_getLogs` filtered on `OrderPlaced`'s indexed `owner`, in chunks of at most 100,000 blocks from `DEPLOY_BLOCK()` (F13), and refreshes each with `getOrder`. It may read the same events from an indexer instead, provided it confirms each order with `getOrder` at head.

### 7.5 Evidence for each step

| Step | Evidence |
| --- | --- |
| Placement | Transaction hash, plus its `OrderPlaced` log (order id and every field) |
| Fill (full or partial) | Transaction hash, plus its `OrderFilled` log (`fillIn`, measured `amountOut`, fee paid, remaining) |
| Cancellation (owner, or anyone after the deadline) | Transaction hash, plus its `OrderCancelled` log (refunded amounts, `afterDeadline`) |
| Status at a past block | The order's `OrderPlaced`, `OrderFilled` and `OrderCancelled` logs up to that block, compared with its deadline. The public RPC keeps state for only a few blocks (F13), so `eth_call` at an older block needs an archive node. |
| Status now | `statusOf(id)` and `getOrder(id)` `eth_call` at head |
| Pause or unpause | The VinuSafe transaction hash with `ExecutionSuccess`, and the contract's `Paused` / `Unpaused` log |
| Ownership handover | The deploy, `transferOwnership` and Safe `acceptOwnership` transaction hashes and logs, plus reads (§9.3) |

## 8. Keeper

### 8.1 Incentives

- **Revenue.** The keeper earns the keeper fee in VC, which is the gas currency, so it needs no price oracle to judge profitability. There is no protocol fee and no spread capture inside the contract.
- **Gas basis.** Every gas figure used for cost is gas **charged before EVM refunds**, never a bare gas limit. VinuChain charges 10% of a transaction's unused gas on top of the gas it executes ([`evmcore/state_transition.go` L373-L376](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L373-L376) at `183d158`). So for a transaction sent with gas limit `L` that executes `x` gas (the limit minus the gas left when execution ends, before any refund or penalty), `charged = x + floor((L − x) / 10)`.
  - The node then subtracts the EVM refund counter (storage-clearing refunds), capped at a fraction of `charged` (a fifth under EIP-3529, a half before it; [L378-L384](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L378-L384), [L440-L443](https://github.com/VinuChain/VinuChain/blob/183d158e3ed9924956f5dbe5263743d8b7e46212/evmcore/state_transition.go#L440-L443)), and reports the result as the receipt's `gasUsed`. So `charged` is a conservative upper bound on `gasUsed`, and a receipt's `gasUsed` is never used as `x`.
  - These EVM refunds are unrelated to the Payback Gas refund (F4), which the keeper does not count either.
  - `eth_estimateGas` returns the smallest passing limit, and the §5.9 check makes that about `PAYOUT_GAS_RESERVE + PAYOUT_MIN_CALL_GAS` higher than the gas actually executed. The keeper therefore estimates `x = est − PAYOUT_SLACK`, where `PAYOUT_SLACK` is a constant #27 measures: the smallest passing limit minus the executed gas, for a fill that pays an EOA or `KeeperBatch`.
  - It then computes `charged` from `x` and the limit `L` it will actually send.
- **Service floor.** One baseline serves every fee rule: `BASE_GAS(h) = FILL_GAS(h) + (tokenIn == WVC ? BATCH_GAS : 0)`, where `h` is the path's hop count. The keeper fills a chunk only when its pro-rata fee is at least `floor = max(charged, BASE_GAS(h)) × gasPrice × 1.2`. `charged` comes from that exact transaction (the plain fill, or for WVC input the `KeeperBatch` call, whose estimate already includes the batch overhead, so it is never added twice), so tick crossings and expensive tokens count. Neither EVM refunds nor the Payback Gas refund (F4) are counted. The cheap pre-filter used before simulating (§8.2) is the same rule without an estimate: the best-case fee must be at least `BASE_GAS(h) × gasPrice × 1.2`.
- **Gas bounds.** The transaction's gas limit is `L = min(ceil(1.25 × est), MAX_FILL_GAS)` with `MAX_FILL_GAS = 1,000,000`. A candidate whose estimate exceeds `MAX_FILL_GAS` is dropped. The keeper prices at the current gas price and checks the floor again at send time.
- **Constants.** `FILL_GAS` and `BATCH_GAS` are on the charged basis at the keeper's own limits. `PAYOUT_SLACK` is the exception: it is a difference in **executed** gas, as defined above, because the formula adds the penalty itself.
  - `FILL_GAS(1) = 295,000`, `FILL_GAS(2) = 413,000` and `FILL_GAS(3) = 529,000`, measured by #27 ([`gas-report.md`](gas-report.md));
  - `BATCH_GAS = 40,000` (**provisional**, #29 measures it), the extra cost of `KeeperBatch` (`refundETH()`, the wrapper call and forwarding to the keeper EOA);
  - `PAYOUT_SLACK = 99,872`, measured by #27.
  These replace the provisional values (`FILL_GAS(h) = 260,000 + 100,000 × (h − 1)`, `PAYOUT_SLACK = 100,000`). [`gas-report.md`](gas-report.md) has the method and every measurement. In short: plain fills on a chain-207 fork are sent at `L`. `x` is the executed gas from a trace, never the receipt's `gasUsed` (on chain 207 that includes the penalty and subtracts EVM refunds; a Hardhat fork applies no penalty but still subtracts refunds). `FILL_GAS(h)` is 1.1 × the largest `charged` over **real-token** plain fills with `h` hops, rounded up to 1,000, where each fill's `L` is computed with the 1,000,000 cap (that is what "capped limits included" means). A row at the cap checks the formula, not the baseline: no measured real-token fill at up to three hops comes near the cap (the largest measured estimate is 556,235), and the report's capped row uses a synthetic gas-burning token, sent at `L = 1,000,000` and charged on it. Expensive or hostile tokens are covered by the floor's `charged` term, from that fill's own estimate, not by `FILL_GAS`; [`fee-floor.spec.ts`](../../test/limit-orders/fee-floor.spec.ts) shows a capped fill paying the floor covers the keeper's cost, and a fill whose real use outgrows `L` reverts with nothing settled. `PAYOUT_SLACK` is the **smallest** `est − x`, 99,872 (an EOA payee; a contract payee with a plain `receive()` measured 102,087). The keeper estimates `x = est − PAYOUT_SLACK`, so the smallest measured slack never understates `x` for the measured fills. For the three calls measured at the same state (two router swaps and the settlement's creation), the lowest passing gas limit on the Hardhat fork matches chain 207's own node exactly ([`evm-parity.json`](evm-parity.json)). #29 measures `BATCH_GAS` on the charged basis for batched fills, through a PR to this file.
- **UI fee rule** (VinuSwap-Frontend#145). The UI cannot estimate a fill before the order exists, so it uses `uiFloor = ceil(1.2 × BASE_GAS(2) × max(eth_gasPrice, MinGasPrice))`:
  - The default fee for an all-or-nothing order is `2 × BASE_GAS(2) × max(eth_gasPrice, MinGasPrice)`, which is at least `uiFloor`. At today's 40.98 gwei, with #27's measured `FILL_GAS(2) = 413,000`, that is about 0.034 VC (0.037 VC when `tokenIn` is WVC, with the provisional `BATCH_GAS`).
  - For a partial-fill order, the default is scaled up until `floor(fee × minFillIn / amountIn) >= uiFloor`.
  - That scaled default can be enormous for a tiny `minFillIn` (with `amountIn = 10^24` and `minFillIn = 1` it exceeds `type(uint128).max`). The UI caps the default at the smaller of `type(uint128).max` and the trader's spendable VC. When the cap applies, it warns that chunks of `minFillIn` fall below the UI's fee estimate (`uiFloor`, a two-hop estimate), so the keeper may not fill them; a chunk on a cheaper one-hop path may still clear the keeper's actual floor. If the capped fee is at least `uiFloor`, it suggests the smallest `minFillIn` that clears `uiFloor` at that fee, `ceil(uiFloor × amountIn / fee)`, which is then at most `amountIn`. If the capped fee is below `uiFloor` (including 0), no chunk can clear `uiFloor`, so the UI suggests no `minFillIn`, says the keeper may not fill any part, and offers self-fill. The order can still be placed with any representable fee. #145 tests both boundaries.
  - The trader may set any fee, including 0. Below `uiFloor`, the UI warns that the keeper may not fill and offers self-fill. It also warns that unusually heavy gas can need more than `uiFloor`.
  - The production keeper only tries the direct pool and two-hop paths (§8.2), so an order that only a three-hop path can fill gets no keeper fill at any fee. The UI says so and offers self-fill. Another filler may still fill it, because the contract allows up to `MAX_HOPS`.
- Competing keepers race. When competing fills would together exceed the remainder or break the no-dust rule, the first one mined wins and the rest revert. Keepers simulate first to avoid that. Partial fills that stay legal after each other can all succeed.

### 8.2 Operation (#29 implements this)

1. **Discover.** Rebuild open orders from logs (§7.2), then follow new blocks.
2. **Evaluate eligibility** each block.

   An order is **eligible** when all of these hold:
   - it is `Open`, `block.timestamp + 15 s <= deadline`, and the contract is not paused;
   - the fee for the chunk being considered clears the floor;
   - for some candidate `path` (the direct pool, or two hops via WVC or USDT among current-factory pools), the simulated transaction passes for **one** candidate chunk. The transaction is `fill` (`eth_call` from the keeper address), or `KeeperBatch.refundAndFill` when `tokenIn` is WVC.

   Candidate chunks are the full remainder and, for a partial-fill order, a bounded sample of legal sizes: the remainder minus `minFillIn`, `minFillIn`, and the legal sizes nearest to 1/2, 1/4 and 1/8 of the remainder, each adjusted to satisfy the no-dust rule. The full remainder and a partial chunk are alternatives. Fillability is **not** monotonic in size, because `req` rounds up per chunk while pool output rounds down, so the keeper samples rather than binary-searching. It does not promise to find the largest fillable chunk. "Eligible" and the alert in §8.3 are defined over this candidate set.

   Use `VinuSwapQuoter.quoteExactInput` to rank paths and chunks before simulating.

   **Scheduling.**
   - Each block the keeper has a simulation budget (#29 sets it).
   - Orders whose best-case fee cannot clear the §8.1 pre-filter at the current gas price (`BASE_GAS(h) × gasPrice × 1.2`, which includes `BATCH_GAS` when `tokenIn` is WVC) are set aside without simulation.
   - The rest are evaluated **least-recently-evaluated first**, skipping only those still in back-off. Every order is therefore re-evaluated within 10 minutes for as long as the budget keeps up, and `lo_max_evaluation_age_seconds` (§8.3) shows when it does not.
   - **Eligibility is retained across transient failures, and cleared by deterministic ones.**
     - Any passing candidate makes an order eligible at once, whether the rest of the evaluation completed or not. It stays eligible from that passing simulation through execution back-off. An eligible order whose fills keep failing therefore keeps ageing and trips the §8.3 alert.
     - It stops being eligible as soon as a deterministic condition rules it out: it closes, it passes `deadline − 15 s`, the contract is paused, its best-case fee fails the pre-filter at the current gas price, or a **complete** evaluation finds no passing candidate.
     - An evaluation is complete only when every candidate path and chunk returned a conclusive result: a simulation revert, a fee below the floor, or an estimate above `MAX_FILL_GAS`. An evaluation with any RPC error or timeout, or with a candidate skipped for budget, is incomplete. If an incomplete evaluation found no passing candidate, eligibility stays as it was, so it cannot suppress the §8.3 alert. #29 tests an incomplete evaluation with no passing candidate for a previously eligible order (stays eligible) and for a newly discovered one (stays ineligible), and one where a candidate passes while another times out (becomes eligible in both cases).
3. **Send.** Re-simulate against `latest` and send the best-paying legal fill.
   - **Back-off.** Back off per (order, path, chunk), exponentially from 1 block up to 10 minutes. No simulation result suppresses an order permanently: `EscrowViolation` can be transient (thin liquidity at a hop's price limit, or stray VC in the router, T18) and so can token reverts.
   - **WVC-input orders go through `KeeperBatch` (T18).** Only a fill whose `tokenIn` is WVC can be blocked by stray VC in the router. Intermediates count VC and WVC together (§5.4).
     - The keeper simulates **and** sends every fill of a WVC-input order as `KeeperBatch.refundAndFill(orderId, fillIn, path)`, whatever the router's balance is when it looks. An attacker can deposit VC just before the keeper's transaction and withdraw it just after, so a balance read never shows the risk. `refundETH()` costs almost nothing when the router holds no VC.
     - The floor is computed from the batch's own estimate. The VC that `refundETH()` returns is not counted as revenue.
     - The keeper never sends `refundETH()` on its own.
   - **`KeeperBatch`** (#29 writes it, #47 deploys it). It is a keeper-owned helper with one function, callable only by the keeper EOA. That function calls `ROUTER.refundETH()`, then `fill(orderId, fillIn, path)` on the settlement, then sends the helper's whole VC and WVC balances to the keeper EOA.
     - The clear and the fill are atomic, so nobody can put VC back between them, and any VC sitting in the router when the batch runs ends up with the keeper.
     - The helper holds nothing between transactions and has no role in the settlement. Its `receive()` accepts the router's refund and the §5.9 payout.
4. **Housekeeping.** The keeper may cancel expired orders after `deadline` (the funds return to their owners). It is not paid to do so.
5. **Key and assets.** The keeper's dedicated EOA (#47) has **no role** in the contract, and a compromise of it never reaches escrow.
   - What a compromise does expose is everything the key controls: its gas float, and, if #47 chooses to use them, a Payback stake (with the right to withdraw it) and VINU held for a discount tier (§6 rule 2).
   - #47 records any stake or VINU holding with its amount and keeps each at the minimum its purpose needs.
   - `KeeperBatch` holds nothing between transactions.
6. **Spam.** Placement is cheap. The pre-filter, the per-block simulation budget and least-recently-evaluated scheduling bound the cost of spam, and stale evaluations show up in monitoring instead of silently dropping orders.

### 8.3 Monitoring

The keeper exports these Prometheus-style metrics on `/metrics`, and `/healthz` returns 200 only when the last processed block is less than 60 s old:

| Metric | Meaning |
| --- | --- |
| `lo_open_orders` | Open orders known to the keeper |
| `lo_eligible_orders` | Orders currently eligible (§8.2, retained across back-off) |
| `lo_max_evaluation_age_seconds` | Longest time any open order above the pre-filter has gone without an evaluation |
| `lo_stale_orders` | Open orders above the pre-filter not evaluated in the last 10 minutes |
| `lo_oldest_eligible_unfilled_seconds` | Age of the longest continuously-eligible unfilled order |
| `lo_fills_total{result}` | Fills sent, by `success` / `reverted` |
| `lo_simulation_failures_total{reason}` | Simulation failures by error |
| `lo_keeper_balance_wei` | Keeper VC balance |
| `lo_keeper_payback_quota_wei` | `vc_getPaybackBalance(keeper)` |
| `lo_last_block_age_seconds` | Age of the newest processed block |

Alerts (#29 wires them, #47 turns them on):

- **Unfilled eligible order:** `lo_oldest_eligible_unfilled_seconds > 300` for two consecutive evaluations. This is the ticket's "eligible orders unfilled past their window" alert. The window is 300 s.
- **Low float:** `lo_keeper_balance_wei < 50 × FILL_GAS(3) × MinGasPrice`.
- **Stalled:** `lo_last_block_age_seconds > 60`.
- **Evaluation lag:** `lo_max_evaluation_age_seconds > 900`. The simulation budget is not keeping up, so eligibility may be stale.

#29 tests that an eligible order whose fills keep failing stays eligible through a back-off longer than the 300 s window, and trips the unfilled-eligible alert.

### 8.4 What this changes in #29 and #47

Both tickets predate this spec, and these requirements here supersede theirs:

- **#29's "holds only its gas float".** The keeper EOA holds its gas float, plus a Payback stake and VINU only if #47 decides to use them (§8.2 step 5). Either way it has no role in the contract.
- **#29's conditional order API** does not apply (D1, §7).
- **#29 also writes `KeeperBatch`** (§8.2), with tests, including T18's `KeeperBatch` tests, and measures `BATCH_GAS` (§8.1).
- **#47 deploys and verifies `KeeperBatch`**, and records:
  - the deploy transaction hash and address;
  - a source verification, or a runtime-code-hash match against #29's build;
  - its keeper address read back;
  - an `eth_call` of `refundAndFill` from a non-keeper address that reverts.
- **#47 records any Payback stake or VINU** held by the keeper, with amounts (§8.2 step 5).

## 9. Custody

### 9.1 Owner and ownership model

- **Owner: VinuSafe** `0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a` (2-of-3, F10).
- **Two-step ownership** (`Ownable2Step`). `transferOwnership(new)` only nominates. The nominee must call `acceptOwnership()`. A mistyped address therefore never takes control, and the Safe's acceptance is the proof that it controls the contract.
- `renounceOwnership()` reverts `RenounceDisabled`, so the contract can never become unpausable by accident.

### 9.2 Privileged functions

| Function | Holder | Effect | Cannot |
| --- | --- | --- | --- |
| `pause()` | Owner | Blocks `placeOrder` and `fill` | Touch escrow, block `cancelOrder`, change orders |
| `unpause()` | Owner | Re-enables placement and fills | Same as `pause()` |
| `transferOwnership(address)` | Owner | Nominates a new owner (pending) | Take effect without acceptance |
| `acceptOwnership()` | Pending owner | Completes the transfer | Be called by anyone else |
| `renounceOwnership()` | Nobody | Always reverts | — |

There is **no** function for the owner to withdraw, sweep, rescue tokens, change fees, change the router, WVC or factory, upgrade, or edit or cancel other people's orders. Tokens sent to the contract outside `placeOrder` are unrecoverable. The UI never does this, and the docs say so. The keeper holds no role.

### 9.3 Deploy-and-handover sequence

#45 executes this sequence exactly, as rehearsed on a chain-207 fork in #77 and again after fixes in #44. Each step names its evidence.

1. **Pre-deploy comparison** (#45 step 1). Check the commit and the creation bytecode hash against the audit's report (#28) and the values the rehearsal printed, and the constructor arguments against these:
   - `router = 0x48f450475a8b501A7480C1Fd02935a7327F713Ad`
   - `wvc = 0xEd8c5530a0A086a12f57275728128a60DFf04230`
   - `factory = 0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe`
   - `initialOwner` = the deploying **Deployer EOA**
2. **Deploy** from the Deployer EOA. Evidence: the deploy transaction hash and the address. The hash is a required input to step 4 (`LO_DEPLOY_TX` for the validation script). Reads: `paused() == true`, `owner() == deployer`, `pendingOwner() == 0`, and `ROUTER()`, `WVC()`, `FACTORY()` equal to step 1. The deployed runtime code matches the audited build (`eth_getCode`, with immutables accounted for).
3. **Nominate.** The Deployer EOA calls `transferOwnership(0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a)` (selector `0xf2fde38b`). Check the address character by character. Evidence: the transaction hash and `OwnershipTransferStarted`. Read: `pendingOwner() == VinuSafe`.
4. **Accept** (Safe transaction 1). `to` = the settlement contract, `value 0`, `data = 0x79ba5097` (`acceptOwnership()`), operation CALL, `nonce = VinuSafe.nonce()` read when proposing. Regenerate the file if another Safe transaction executes first. #77 commits this file and its validation script, which must pass an `eth_call` of the call from the Safe; the handover runbook, [`handover/README.md`](handover/README.md), says how to run it and what each outcome means. Owner 1 signs with `approveHash`. **Pre-accept check (T8)**, immediately before owner 2 executes: confirm that step 2's transaction is a contract creation sent by the Deployer EOA, that it succeeded and created the settlement in a canonical block, that its input is the audited creation code followed by the step 1 constructor arguments, and that `DEPLOY_BLOCK()` equals its block (matching runtime code alone does not prove the audited constructor ran); then, all at one block hash, confirm the runtime code and immutables as in step 2 and read `owner() == deployer`, `pendingOwner() == VinuSafe`, `paused() == true` and `nextOrderId() == 1`. Event logs are not part of the checks (see below). **Abort** on any difference: do not execute. If the reads show the contract unpaused or an order placed, the Deployer EOA first pauses it and checks `paused() == true`, and any order follows §9.4 steps 2-3. Then abandon this deployment and restart from step 1 with a new one, but if nobody on the team can explain that unpause or order, treat the Deployer EOA's key as compromised and first put a new Deployer EOA in this spec and in the scripts. Otherwise owner 2 executes. Evidence: the pre-accept reads with their block number, the Safe transaction hash with `ExecutionSuccess` and `OwnershipTransferred(deployer, VinuSafe)`. Reads after acceptance, before step 5 and before anything is published: the same deploy-transaction checks, then, at one block hash at or after the acceptance block, the code checks, `owner() == VinuSafe`, `pendingOwner() == 0`, and again `paused() == true` and `nextOrderId() == 1`. This closes the window between the pre-accept check and the Safe transaction being mined. Then #45 checks owner 2's recorded acceptance transaction on an independent explorer (F14): it must be in a block at or before the post-acceptance run's block, and its receipt must show `ExecutionSuccess` from VinuSafe and the settlement's `OwnershipTransferred(deployer, VinuSafe)`. If the explorer is lagging or unavailable, wait or use another independent explorer, with nothing published or unpaused meanwhile. If any post-acceptance check or the explorer's result differs, or the acceptance is confirmed absent, do not publish and do not proceed to step 5. Instead: if `paused()` is false, the account that `owner()` names executes `pause()` (selector `0x8456cb59`): the Safe once the acceptance has executed, otherwise still the Deployer EOA. #45 verifies `paused() == true`; if any order was placed (`nextOrderId() > 1`), that deployment follows §9.4 steps 2-3 so its owners can exit. #45 then abandons the deployment, redeploys from step 1 (from a new Deployer EOA if the key may be compromised, as above), and records the incident.
5. **Unpause**, only after step 4's post-acceptance checks and explorer check pass (Safe transaction 2, separate, because no canonical MultiSend exists on chain 207 per F8). `data = 0x3f4ba83a` (`unpause()`), next Safe nonce. Evidence: the Safe transaction hash with `ExecutionSuccess` and `Unpaused`. Read: `paused() == false`.
6. **Record.** Post the address and every transaction hash on #45. The Registry entry follows in Vinuchain-Lists#118, and source verification in #46.

Until step 4, the Deployer EOA can only pause, unpause or nominate. The contract is expected to stay paused and empty during that window. A compromised deployer could break that, which is why step 4's pre-accept check confirms it before the Safe accepts (T8).

**The state carries step 4's safety claim.** `nextOrderId` is written only by its initialiser (`= 1`, `LimitOrderSettlement.sol` line 70) and by `nextOrderId++` in `placeOrder` (line 102), and never goes down. `fill` and `cancelOrder` revert `UnknownOrder` for an order that does not exist (lines 307-310; `fill` also reverts while paused, line 152). The owner can only pause, unpause and transfer ownership, and `pause` and `unpause` change only the paused flag (lines 268-275). So, for a contract created by step 2's verified deploy transaction (so the audited constructor set the initial state; matching runtime code alone does not prove that), the audited code at the address, `owner()`, `pendingOwner()`, `paused() == true` and `nextOrderId() == 1`, all read at one block hash, show that no order was ever placed and that the contract is paused at that block. A past pause, unpause or ownership change leaves nothing else behind, so event logs are not read. An unpause that was undone before the check leaves the contract paused and empty, and the check passes.

**Freshness.** No pre-accept check can fully close the window before acceptance, because the Deployer EOA owns the contract until then. Before owner 2 executes, #45 compares the pre-accept run's block with an independent view of the chain head. The post-acceptance check is the deciding one: it reads state at or after the acceptance block, and nothing is published or unpaused until it and the explorer check pass. Under F14 the acceptance's block, once decided, cannot be replaced by a competing history.

The commands, outcomes and trust boundary of the validation script are in the handover runbook, [`handover/README.md`](handover/README.md).

### 9.4 Emergency procedure

1. VinuSafe executes `pause()`. Placement and fills stop, and every owner can still cancel.
2. Users exit with `cancelOrder`. After each deadline, VinuSafe, the keeper or anyone cancels the stragglers, and funds return to their owners.
3. A fix ships as a **new deployment** through this spec's process (audit, then §9.3). The old contract stays paused. Its orders all expire within `MAX_LIFETIME`, after which anyone can cancel them to return their escrow, provided the cancel path and the token still work (§5.5, T16).

## 10. Threat model

**Assets.** Escrowed tokens (`escrowedToken`), escrowed keeper fees in VC (`escrowedNative`), traders' allowances to the contract (exactly `amountIn`, consumed at placement), and the keeper's assets (gas float, plus any Payback stake or VINU, §8.2).

**Actors.** The trader (owner), the recipient, the keeper, any third-party filler, a malicious token or pool creator (pool creation is permissionless through `createStandardPool`), a price manipulator or MEV searcher, VinuSafe signers, the Deployer EOA, **the owner of `OverridableFeeManager` and the Controller** (today the Deployer EOA `0x12BD…4023`, a single key, F1), and a compromised frontend, Registry entry or RPC endpoint.

**Trust assumptions.**

- **The SwapRouter and current-factory pools behave as the deployed VinuSwap sources say.** Four different assurances back this, and none of them is an audit of the fork:
  - *Upstream audits* cover Uniswap v3-core and v3-periphery, not VinuSwap's own contracts.
  - *Local modifications*: `VinuSwapPool`, `VinuSwapFactory`, `VinuSwapPoolDeployer`, `NoDelegateCall`, `NonfungiblePositionManager`, `SwapRouter` and `VinuSwapQuoter` are VinuSwap's own sources, with no upstream file in the fingerprint script's npm comparison base (upstream versions exist on GitHub; see the next bullet). `VinuSwapPool` adds an external, non-`view` `IFeeManager(feeManager).computeFee` call on every swap step ([`contracts/core/VinuSwapPool.sol`](../../contracts/core/VinuSwapPool.sol) L667).
  - *Fingerprint checks*: [`scripts/check_periphery_purity.js`](../../scripts/check_periphery_purity.js) pins those sources' sha256 in CI. Its comparison base, the `@uniswap/v3-core` 1.0.1 and `@uniswap/v3-periphery` 1.4.4 npm packages, does not ship pool, factory or router sources. Upstream versions do exist on GitHub ([`UniswapV3Pool.sol`](https://github.com/Uniswap/v3-core/blob/main/contracts/UniswapV3Pool.sol), [`SwapRouter.sol`](https://github.com/Uniswap/v3-periphery/blob/main/contracts/SwapRouter.sol)), and `VinuSwapPool` differs from them at least by the fee-manager call. The fingerprints are a local drift check: they show the sources have not changed since they were pinned, not that they match audited code or the deployed bytecode.
  - *Deployed bytecode*: [`docs/deployments/vinuchain-207.json`](../deployments/vinuchain-207.json) records `keccak256(eth_getCode)` for the factory, router and the other singleton contracts, and the **live** pool init code hash. Its own note says the local build's init hash differs, so local sources do not reproduce the live pools exactly. No per-pool runtime hash is recorded.
  The settlement's own audit (#28) must cover its interaction with these contracts.
- **The fee path can be changed by one key.** The owner of `OverridableFeeManager` can point any pool at any contract, which then runs in the middle of every swap on that pool (T19).
- WVC is WETH9-like.
- VinuSafe's signers act in good faith but are slow: a 2-of-3 Safe transaction takes human time.

| # | Threat | Mitigation | Verified by (#27 tests unless noted) |
| --- | --- | --- | --- |
| T1 | **Escrow drain through `fill`.** A malicious path, token callback or reentrancy pulls more than `fillIn`, or pulls other orders' tokens. | `nonReentrant` on `placeOrder`, `fill` and `cancelOrder`. `receive()` is exempt because WVC calls it inside `cancelOrder`: it accepts VC only from WVC, writes no state and makes no calls (§5.9). Effects before interactions. Approval of exactly `fillIn`, reset to 0. Router callbacks only from factory-derived pools (F7). Post-checks I4 (`EscrowViolation`) and I1. | Reentrancy via a hooked token. A malicious intermediate token. A path through an attacker pool. Invariant fuzzing of I1–I6. |
| T2 | **Price manipulation or sandwich at fill.** A keeper or searcher pushes the price to the limit, then fills. | The trader's guarantee is the limit (`req` per fill, at the recipient). Price improvement is not promised (stated in the UI). No oracle is used, so there is no oracle to manipulate. | Sandwich fork test: the fill succeeds only at `>= req`. |
| T3 | **Dust or partial-fill griefing.** Tiny chunks waste the order or leave unfillable remainders. | Partial fills are opt-in. `minFillIn` sets the chunk floor. The no-dust rule applies. The keeper fee is pro rata, so tiny chunks earn tiny fees. | Partial-fill legality matrix. Property test (§5.4). |
| T4 | **Keeper unavailable or censoring.** | Filling is permissionless, and self-fill is in the UI. Cancel is always available. The monitoring alert covers unfilled eligible orders (§8.3). | The alert fires in #47. A fork test of a third-party fill. |
| T5 | **Replay.** | §5.7: no signatures, ids never reused, monotonic `filledIn`, terminal states. | Replaying fill calldata fills only the remainder. A repeated cancel reverts. |
| T6 | **Cancel versus fill race** (a fill front-runs a cancel). | Both are on-chain. A fill that lands first honours the limit. The cancel then refunds whatever remains, or reverts if the order filled. The UI says a cancel is final only when mined. | Fork test of both orderings. |
| T7 | **Owner (VinuSafe) malice or compromise.** | The owner can pause (denial of service) but never move funds or block cancel (I6, §9.2). Ownership is two-step. Renounce is disabled. | Every admin function is tested against I6. Cancel works while paused. |
| T8 | **Deployer EOA compromise during handover.** | The contract deploys paused and empty. The deployer can only nominate or unpause before acceptance. The deployer keeps unpause power until acceptance, so before the Safe accepts, #45 runs §9.3 step 4's pre-accept check: the deploy transaction, and at one block hash the runtime code, `owner() == deployer`, `pendingOwner() == VinuSafe`, `paused() == true` and `nextOrderId() == 1`. An order placed moves `nextOrderId`, and an unpause that is not undone leaves `paused() == false`; an unpause that is undone leaves nothing at risk, so no event logs are read. **Abort** on any difference: do not accept; if the contract is unpaused or holds an order, the Deployer EOA pauses it first and any order follows §9.4 steps 2-3; then abandon the deployment and redeploy, from a new Deployer EOA if nobody on the team can explain that unpause or order. | Handover rehearsal (#77), including the abort path before acceptance (a stop on an unpaused contract with an order placed, the Deployer EOA's pause, and the owner's cancel) and a state change (an unpause, or an order placed) injected between the pre-accept check and acceptance, which the post-acceptance check must catch. That rehearsal also runs the recovery: the Safe's `pause()` and its verification, owners cancelling any injected order (§9.4 steps 2-3), and abandoning the deployment. The reads in #45 (§9.3 step 4). |
| T9 | **Fee-on-transfer or rebasing tokens**, including a token that charges the sender extra on outgoing transfers and so passes placement. | Input requires an exact received amount. Fills and cancels require an exact debit of the contract (§5.4, §5.5), so an outgoing charge can never be paid from other orders' escrow. Output is measured net at the recipient, so a transfer fee on output can never push the trader below `req`. Rebasing tokens can break I1 for that token's orders, so they are unsupported and the UI lists only Registry tokens. Residual: an order in a sender-charging token cannot be filled or cancelled, so its own funds stay escrowed. | FoT input reverts `TransferAmountMismatch`. FoT output passes when the net amount is `>= req` and reverts `InsufficientOutput` when it is below. Two orders in one token that charges the sender on outgoing transfers: cancelling one reverts `EscrowViolation`, and the other's escrow is intact. Two taxed-intermediate fixtures, each with a pre-seeded router balance. When only the pool-to-router delivery is taxed, the fill reverts `EscrowViolation`. When the router-to-pool payment is taxed too, the next pool's `IIA` payment check (`VinuSwapPool.sol` L787, L793) reverts first. |
| T10 | **A VC payout reverts, bombs or burns gas** (a payee contract rejects VC, returns huge data, or consumes all gas forwarded). | Assembly call without copying return data. A reserve that covers the CALL's own charges, the WVC fallback and the remaining bookkeeping (§5.9). WVC fallback. | Unless a case states otherwise, each of these runs at the lowest gas that passes the `InsufficientPayoutGas` check, for both fill and cancel, and each transaction succeeds:<br>• a rejecting payee, which gets WVC;<br>• a payee that **reverts** with a huge payload, given enough gas to produce it (the test confirms the full revert data is produced at that gas), which gets WVC;<br>• the same payee at the lowest passing gas, which may run out of gas before reverting and also gets WVC;<br>• a payee that **returns** a huge payload successfully, given enough gas to produce it, which gets VC with no return data copied;<br>• the same payee at the lowest passing gas, which cannot afford its payload and gets WVC;<br>• a cold gas-burning payee with zero WVC balances, which gets WVC;<br>• an EOA with gas-burning EIP-7702 delegated code, which gets WVC;<br>• a cancel of an ERC-20 order whose token has an expensive (but valid) `balanceOf`, owned by a gas-burning contract. |
| T11 | **Discount or refund misattribution** (traders expect their own VINU discount or Gas refund on keeper fills). | §6 rules. The UI copy. The guarantee does not depend on the discount. Self-fill is available. | VinuSwap-Frontend#145 copy test. A fork test of self-fill versus keeper fill with a discounting Fee manager. |
| T12 | **Blocklisted recipient or owner** (for example, a USDT-style blocklist). | Fills revert, so the owner cancels. If the owner is blocklisted for `tokenIn`, the refund fails until they are unblocked. This is inherent to the token and documented. | Fork test with a blocklisting mock. |
| T13 | **Keeper key compromise.** | The keeper has no contract role, so escrow is never at risk. What is at risk is what the key controls: the float, plus any Payback stake (and the right to withdraw it) and any VINU, which #47 records and keeps to the minimum (§8.2). `KeeperBatch` holds nothing between transactions. | — (operational, #47). |
| T14 | **Frontend, Registry or RPC spoofing** (a malicious approval spender, wrong contract address, fake status). | Showing a Registry address does not stop a compromised Registry. So the frontend pins the settlement address at build time from the #45 deployment record, and requires the Registry's entry to equal it. Before enabling approval or placement, it reads `ROUTER()`, `WVC()`, `FACTORY()` and the runtime code hash (`keccak256(eth_getCode)`), compares them with pinned values, and blocks on any mismatch. The wallet prompt shows the spender, so users can compare it with the published address. Status is read from the chain. Residual: a fully compromised frontend build can change both the pinned values and the checks. The runtime checks and status reads go through the same RPC they defend against, so a compromised RPC can also fake them. The build-time pin and the spender and calldata the wallet shows do not depend on the RPC. Users who need more can verify the address and code hash against an RPC they choose. All of this is outside the contract's control. | VinuSwap-Frontend#145 tests: a Registry mismatch and a code-hash mismatch each block approval. |
| T15 | **Spam orders** degrade the keeper. | The fee floor filter, bounded simulations per block and per-order backoff (§8.2). | #29 load test. |
| T16 | **An immutable contract with a bug.** | Pause stops new exposure. Cancel by the owner, and by anyone after the deadline (bounded by `MAX_LIFETIME`), is the exit path. A fix ships as a redeployment (§9.4). The audit is #28. Residual: if the bug is in the cancel path itself, or a token stops transferring, there is no exit for the affected orders. Nobody can rescue funds (I6), by design. | The §11 suite and the #28 audit. |
| T17 | **Timestamp skew.** | Deadlines are coarse (seconds to months). The keeper keeps a 15 s margin. | — |
| T18 | **Stray VC in the router blocks WVC-input fills.** When the router's VC balance is at least the WVC a hop owes, it pays from that VC instead (F7). Anyone can put VC there through the router's payable functions and take it back with `refundETH()`, which pays any caller, so this is a repeatable liveness attack that costs little more than gas. | Intermediates: the §5.4 check counts the router's VC and WVC together, so stray VC no longer blocks a fill through WVC, and a hop that stops at its price limit still reverts. WVC input: the exact-debit check still reverts `EscrowViolation` (fails safe, no escrow moves). The keeper sends every WVC-input fill as `KeeperBatch.refundAndFill` (§8.2), which clears the VC and fills in one transaction. A deposit cannot be slipped between the two, and any VC in the router when the batch runs goes to the keeper. Residual: a trader's **plain** self-fill of a WVC-input order can still be blocked this way. The UI's self-fill for such an order calls `ROUTER.refundETH()` first and warns that the fill may need a retry. The owner can always cancel. | Fork tests: VC forced into the router lets a fill via WVC as an intermediate (for example USDT → WVC → VINU) succeed, with the trader's proceeds unchanged. It makes a WVC-input plain fill revert `EscrowViolation`, and the same fill succeeds after `refundETH()` (using a test-only atomic helper where needed). #29 tests the real `KeeperBatch`: `refundAndFill` succeeds both with VC already in the router and with the router empty, and a WVC-input order first seen while the router holds blocking VC is eligible through `refundAndFill`, and is filled. |
| T19 | **The fee-path owner** (`OverridableFeeManager` and Controller owner, a single EOA today, F1) points a pool at a hostile fee manager. | The pool calls the fee manager on every swap step (L667), so a hostile one can make every fill on that pool revert (denial of service), or run code mid-swap. It cannot raise the fee above the pool's tier (`require(actualFee <= fee, 'IFV')`). Reentry into the settlement hits `nonReentrant`. Proceeds are still measured at the recipient against `req`, and cancel does not touch pools, so escrow and the limit are safe. Moving that ownership to VinuSafe is [#20](https://github.com/VinuChain/VinuSwap-Backend/issues/20), outside this spec. | Fork tests with a reverting fee manager (fill reverts, cancel works) and a reentrant fee manager (reentry reverts, nothing moves). |

## 11. Test obligations for #27

#27's suite must cover at least:

- every admission rule and error in §4 and §5.3;
- every fill rule in §5.4, including the all-or-nothing, `minFillIn`, no-dust and final-remainder cases, and the ported §5.4 property test;
- every product and sum in §4 "Arithmetic width" at `type(uint128).max` operands;
- the constructor reverting `RouterMismatch` for a router whose `WETH9()` or `factory()` differs;
- the §5.6 view matrix: every view in every state (unknown id, `Open`, expired, `Filled`, `Cancelled`), with illegal `fillIn` values, and the error precedence;
- cancel of an unknown id (`UnknownOrder`), and the cancel exact-debit check (T9), which runs before the VC payout;
- the I1–I6 invariants under fuzzing;
- T1, T2, T5, T6, T9, T10, T12 and T19 as listed, T18's settlement tests (the `KeeperBatch` tests are #29's), plus a two-hop fill whose second hop hits its price limit (must revert `EscrowViolation`, not strand tokens in the router);
- that the compiled ABI contains every function, event and error of both `ILimitOrderSettlement` and `ILimitOrderSettlementAdmin`, plus `receive()`, with the same parameter types, tuple layouts and `indexed` flags, and no other external function;
- that `receive()` accepts VC from WVC during `cancelOrder` (it is not `nonReentrant`) and reverts for any other sender;
- cancel by the owner before the deadline, by a stranger after the deadline, and by a stranger before the deadline (reverts);
- cancel while paused;
- `nativeIn` place and cancel, including a payee that rejects VC (WVC fallback), a cold gas-burning payee with zero WVC balances at the lowest gas that passes the check (WVC fallback, transaction succeeds, at least 10,000 gas to spare, §5.9), an EOA payee that always receives VC, and a call with too little gas reverting `InsufficientPayoutGas`. Each payout case runs for both `fill` and `cancelOrder`;
- a fill forwarded through a contract: the fee goes to the contract (`msg.sender`), while a fork-installed discounting Fee manager keys on the sending EOA (`tx.origin`);
- fork tests against chain-207 pools: USDT/WVC `0x2f50d5E141A5B9F148187008DE4795A4Be407112` single hop, and a two-hop path via WVC;
- a self-fill against a keeper fill with a fork-installed discounting Fee manager override, showing that the discount follows `tx.origin` (F2);
- coverage and gas reports, whose measured `FILL_GAS` values replace §8.1's provisional constants.

The §9.3 handover rehearsal from a fork-impersonated VinuSafe, and the acceptance-file validation script, are [#77](https://github.com/VinuChain/VinuSwap-Backend/issues/77)'s obligations.

## 12. What VinuSwap-Frontend#145 must show

Before the wallet prompt opens, each matching the call about to be signed:

- the keeper fee (VC), with the service floor and a self-fill note when the fee is below it;
- the recipient;
- the minimum net proceeds (`minAmountOut`) and the limit price;
- the deadline;
- the partial-fill policy (all-or-nothing, or `minFillIn`);
- the settlement contract address, after the T14 checks (build-time pinned address equal to the Registry entry, and matching `ROUTER()`, `WVC()`, `FACTORY()` and runtime code hash). Approval and placement stay blocked until they pass.

A quote change before signing updates these fields or blocks signing.

For a WVC-input order (including every `nativeIn` order), the self-fill action calls `ROUTER.refundETH()` first and warns that the fill may need a retry (T18).

**This spec replaced two of #145's criteria.** #145 was written before D1 and originally asked for a "signed-order flow" and a test that "a signed order is ingested". Under D1 there are no signed orders. Placement is the trader's own `placeOrder` transaction, discovery is through `OrderPlaced` logs (§7.2), and status is `statusOf` and `getOrder` at head (§7.4). #145's brief and that test were updated on 2026-12-24. The test now reads: on a fork with a local keeper, a placed order is discovered from its `OrderPlaced` log, shows its status, fills, and the status round-trips to the UI.

Copy follows §6: the trader's own VINU discount is not promised on keeper fills, and Gas refunds apply to the trader's own transactions. Every confirmed placement, approval, cancel or self-fill shows its refund through #128's shared receipt display.

## 13. Non-goals

- **N1** TWAP, take-profit and stop-loss orders. They wait for proven settlement ([#30](https://github.com/VinuChain/VinuSwap-Backend/issues/30)).
- **N2** Legacy-factory pools (F3).
- **N3** Order amendment. Cancel and re-place instead.
- **N4** Unwrapping WVC output to VC on fill.
- **N5** An off-chain order book or a signed-order API (D1).
- **N6** Protocol fees.
