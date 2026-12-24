# LimitOrderSettlement handover runbook

How to run the scripts behind spec §9.3 ([`limit-order-settlement.md`](../limit-order-settlement.md)). Deploying is owner ticket #45, after the audit in #28. The full sequence is rehearsed on a chain-207 fork in [`handover.fork.spec.ts`](../../../test/limit-orders/handover.fork.spec.ts).

## Files

- [`accept-ownership.template.json`](accept-ownership.template.json): the Safe transaction for §9.3 step 4. `safe-acceptance.ts` fills it in. Never sign a file that script has not just validated.
- [`LimitOrderSettlement.standard-input.json`](LimitOrderSettlement.standard-input.json): the standard-JSON input for source verification.

## Steps

1. **Steps 1 to 3** (compare, deploy, nominate): `scripts/limit-orders/deploy.ts`. Its header lists the commands. It prints the deploy transaction hash, which every later step needs as `LO_DEPLOY_TX`. Once it has sent the deployment, never run send mode again: it deploys a new contract. Every failure after a send names the transaction and the next step. After the deployment and before the nomination (step 2: its receipt or its checks), nothing was nominated: abandon that deployment, which the Deployer EOA still owns, and restart from step 1. If its state is unknown, or the problems show it unpaused or with an order placed, handle it as an incident first: the Deployer EOA pauses it and checks `paused() == true`, and any order follows spec §9.4 steps 2-3. After the nomination is sent (step 3), check that transaction on an explorer: if it succeeded, continue with step 4; if not, abandon the deployment and restart from step 1.
2. **Step 4, generate and validate** the Safe file:
   `LO_SETTLEMENT=0x... LO_DEPLOY_TX=0x... npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu`
3. **Step 4, validate again** immediately before the owners sign, and before owner 2 executes:
   the same command with `LO_SAFE_TX=<file>`. An empty `LO_SAFE_TX` is refused.
4. **After execution**, run the post-acceptance checks:
   the same command with `LO_PHASE=post-accept`. Then compare the `state.acceptance` it prints with an independent explorer ([Before step 5](#before-step-5)). Step 5 (unpause) and publishing wait until both pass.

## Outcomes

Each run has two outcomes:

- **PASS** (exit code 0, `ok: true`).
- **STOP** (exit code 1), which prints the reasons and what to do.

Act only on a run that passes. On a STOP, fix and run again only if every reason is one of the fixable kinds that the STOP message names for its phase:

| Phase | Fixable kinds | Otherwise (§9.3 step 4) |
| --- | --- | --- |
| Before acceptance (generate or validate) | a wrong input, a stale file, a failed request, a node that is behind, a step not yet run | do not sign or execute; abandon this deployment and restart from step 1 |
| After acceptance (`LO_PHASE=post-accept`) | a wrong input, a failed request, a node that is behind | do not publish or unpause; pause from the Safe if unpaused, §9.4 for any order, then abandon |

A run that ends with an error is a STOP too, with the same rule for its phase. The error message lists any problems found before the error; they still apply.

The script checks its inputs and the Safe file's schema before its first RPC request, and the RPC's chain id before anything else is read.

## What the checks read

Every read goes through [`strict-rpc.ts`](../../../scripts/limit-orders/strict-rpc.ts):

- **The JSON-RPC answer:** an HTTP 200 response with one JSON-RPC 2.0 object, the request's id, no error and a result.
- **Each result:** the exact format its method defines. A view result must be its canonical ABI encoding.
- **State reads:** `eth_call` and `eth_getCode` run at one snapshot block, named by its hash with `requireCanonical`. That block must have the same hash at the end of the run. When validating a Safe file, the Safe nonce is read again at the latest block last: a latest block below the snapshot, or the snapshot height with another hash, stops the run.
- **Code:** the runtime equals the artifact with the immutables masked, every reference to one immutable holds the same value, and the immutables are the expected router, WVC, factory and deploy block.
- **Logs:** every returned log must be well formed, not removed, of a requested event, and in a block that is canonical at its height. Any `Unpaused` or `OrderPlaced` log stops the run. The ownership logs must be exactly, in order: the constructor's `OwnershipTransferred(0, Deployer EOA)` from the deploy transaction, in its block; the nomination `OwnershipTransferStarted(Deployer EOA, VinuSafe)`; and after acceptance `OwnershipTransferred(Deployer EOA, VinuSafe)`. A missing one stops the run too, because a node answers an empty list for blocks it does not have.

The logs corroborate. The state carries the safety claim, as the next section shows.

The public chain-207 RPC serves state only about 10 blocks back (blocks come only with transactions). If a run reaches it after that window, it stops with a "missing trie node" error. Run it again.

## Why the state carries safety

In [`LimitOrderSettlement.sol`](../../../contracts/limit-orders/LimitOrderSettlement.sol):

- `nextOrderId` is written only by its initialiser, `= 1` (line 70), and by `nextOrderId++` in `placeOrder` (line 102). It never goes down.
- `fill` and `cancelOrder` revert `UnknownOrder` for an order that does not exist (`_knownOrder`, lines 307-310; `fill` reaches it through `_fillableOrder`, line 314, and before that reverts while paused, `whenNotPaused` at line 152).
- `pause` and `unpause` change only the paused flag (lines 268-275).

So, for a contract created by the verified deploy transaction (the Deployer EOA's successful creation from the audited creation code and constructor arguments, so the audited constructor set the initial state: matching runtime code alone does not prove that), the audited runtime at the address, `owner()`, `pendingOwner()`, `paused() == true` and `nextOrderId() == 1`, all read at one block hash, show that no order was ever placed and that the contract is paused at that block. That holds whatever the node's log answer says, so safety does not depend on the log list being complete. A node that leaves out an `OrderPlaced` log still answers `nextOrderId() > 1` (2 after one placement), and one that leaves out the `Unpaused` log of a contract that is still unpaused still answers `paused() == false`: both stop the run (tested in `handover.spec.ts`).

The log checks stay. A bad or unexpected log that a node does return is still a STOP. An unpause followed by a re-pause with no order placed leaves the state clean; its `Unpaused` log is evidence of a compromised deployer and stops the handover (rehearsed in `handover.fork.spec.ts`).

Optional extra evidence, not needed for the claim:

- the log scan covered the deploy block to the snapshot in one chunk (fewer than 100,000 blocks), so one answer covers the window;
- the same read-only run repeated against a second RPC (below).

## Freshness before owner 2 executes

A node that is behind the chain head, but past the deployment, answers a consistent older state, and the checks cannot tell. Before owner 2 executes, compare the run's snapshot block (`state.block` in the output) with the chain head from an independent source, such as a block explorer, and run again if the head is further ahead than the time since the run allows.

No pre-accept check can fully close this window: the Deployer EOA owns the contract until acceptance and can act after any check. The post-acceptance run is the deciding check. It reads at the latest block, and `owner() == VinuSafe` with `pendingOwner() == 0` can hold only at or after the acceptance block, so it cannot pass on a state from before acceptance. Nothing is published or unpaused until it passes.

## Before step 5

The post-acceptance output prints `state.acceptance`: the acceptance transaction hash, its block number and its block hash. On an independent explorer, check that this is the Safe transaction owner 2 executed (the hash #45 recorded), in that block with that block hash, and that its receipt shows `ExecutionSuccess` from VinuSafe and `OwnershipTransferred(Deployer EOA, VinuSafe)` from the settlement. If anything differs, or the explorer cannot find it, STOP: do not publish or unpause. The comparison shows that the acceptance is in the network's history; it does not attest to the state reads (see below).

This rests on chain 207's finality (spec §2, F14): a block the network has decided is final as long as no more than 1/3 of the validator stake is Byzantine, so the acceptance's block cannot be replaced by a competing history. The explorer comparison catches an RPC that serves a history without the real acceptance (a history the network never decided). It does not check the state reads: an RPC that shows the real acceptance but lies about `paused()` or `nextOrderId()` is the consistently lying RPC described under the trust boundary below.

## Trust boundary

The checks stop on an RPC answer that is erroring or malformed, on a node that is behind the deployment, and on answers that disagree within a run (a changed block hash, a latest block that goes back, a log in a block that is not canonical). A node that is only behind the chain head is covered by the freshness step above. The checks cannot detect an RPC that lies consistently, giving answers that are wrong but agree with each other.

To cover that, repeat the read-only validation against a second, independently run chain-207 RPC with `LO_RPC_URL=<url>`: `safe-acceptance.ts` with `LO_SAFE_TX` set to the same file, and again with `LO_PHASE=post-accept` after execution. Act only if both pass. Never generate a second file this way. `deploy.ts` refuses `LO_RPC_URL` in send mode, so its checks read the network its signer sends to. An RPC node that #45 runs itself qualifies as the second RPC.

**Stated limit:** on 2026-12-25, no second public chain-207 RPC served reads. The other endpoints in public chain lists did not answer, required a sign-up, or failed `eth_blockNumber`. Unless #45 runs its own node, a consistently lying RPC is not detected, except one whose history lacks the real acceptance, which the explorer comparison before step 5 catches.
