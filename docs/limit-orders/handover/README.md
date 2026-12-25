# LimitOrderSettlement handover runbook

How to run the scripts behind spec §9.3 ([`limit-order-settlement.md`](../limit-order-settlement.md)). Deploying is owner ticket #45, after the audit in #28. The full sequence is rehearsed on a chain-207 fork in [`handover.fork.spec.ts`](../../../test/limit-orders/handover.fork.spec.ts).

## Files

- [`accept-ownership.template.json`](accept-ownership.template.json): the Safe transaction for §9.3 step 4. `safe-acceptance.ts` fills it in. Never sign a file that script has not just validated.
- [`LimitOrderSettlement.standard-input.json`](../LimitOrderSettlement.standard-input.json): the standard-JSON input for source verification.

## Steps

1. **Steps 1 to 3** (compare, deploy, nominate): `scripts/limit-orders/deploy.ts`. Its header lists the commands. Start with a dry run: it sends nothing and needs no key, and its `deployerNonce.latest` is the `LO_DEPLOY_NONCE` that a new deployment needs. Send mode prints a line before each send, with the nonce it will use, and each transaction's hash and nonce as soon as the transaction is sent, before its receipt: record both at once. The deploy transaction hash is what every later step needs as `LO_DEPLOY_TX`.

   Without `LO_RESUME_DEPLOY_TX`, send mode deploys a **new** contract, at `LO_DEPLOY_NONCE` or not at all: a command that already deployed is refused when it is repeated. Once a deployment may be on chain, never take a new nonce to retry it. To continue from a deployment that was mined, add `LO_RESUME_DEPLOY_TX=<its hash>`: the run deploys nothing, checks that deployment and nominates VinuSafe; it does not use `LO_DEPLOY_NONCE`. With `LO_RESUME_DEPLOY_TX` but without `LO_DEPLOY_SEND`, it only checks that deployment: it sends nothing, loads no key, and accepts `LO_RPC_URL`, which also works while the network's own RPC is down. A dry run with `LO_RPC_URL` loads no key either. A failed read is never a reason to deploy again. "Restart from step 1" below means a new deployment, starting with a new dry run, made only where the table says so.

   If a run fails, hangs or is interrupted, find the row for what it printed last:

   | What it printed last | Check first | Then |
   | --- | --- | --- |
   | nothing about sending (a refused send, a failed step 1 check) | the reason it printed, and whether an earlier run may have sent something | This run sent nothing: fix the reason and run the same command again. If the reason is a transaction that is not mined, or an `LO_DEPLOY_NONCE` that is not the next nonce, an earlier run may have deployed: look up the account's transactions on an explorer first. If one is a deployment, use the row below for a deployment hash; if one is a nomination, the row for a nomination hash. Otherwise wait until it is mined, then run again; a new deployment needs a new dry run. |
   | "sending the deployment", then a hang, an interruption or a failure with no hash | the Deployer EOA's latest nonce and transactions on an explorer | If no deployment from that account shows yet, it is undecided, and send mode is not run again, until one of these holds: the transaction appears (use the next row with its hash); another transaction has used the nonce the run printed and it does not appear (it was not mined: restart from step 1); or that nonce is still unused after at least 10 minutes, on an up-to-date explorer and with no pending transaction from the account on the node (treat it as not broadcast: restart from step 1). |
   | a deployment hash, then anything before "sending the nomination" | that transaction on an explorer | If it is still pending or not yet visible, it is undecided: wait until it is mined, or until another transaction from the Deployer EOA uses its nonce (a replacement). If neither has happened after 10 minutes, the Deployer EOA may settle it by sending a zero-value transfer to itself at that same nonce, which the run printed, with a gas price at least 10% higher (nodes usually refuse a smaller increase as underpriced): whichever of the two is mined decides, and a mined self-transfer counts as a different transaction that your team sent. If it succeeded, or a replacement with the same input did, run send mode with `LO_RESUME_DEPLOY_TX` set to the hash that was mined. If the RPC keeps failing or stays behind, run that same send mode command with `VINUSWAP_RPC_URL` set to another RPC. If it reverted, or a different transaction replaced it, this run created no contract: restart from step 1. If the checks find any problem other than a node that is behind, an RPC that contradicts itself about this transaction included, check the deployment again on another RPC, which sends nothing: set `LO_RESUME_DEPLOY_TX` and `LO_RPC_URL`, and leave `LO_DEPLOY_SEND` unset. If that run finds the problem too, abandon the contract, which the Deployer EOA still owns, and restart from step 1. If the two disagree, or there is no other RPC, nominate nothing and abandon nothing until an explorer or #45's own node shows which is right. Then, if the problem is real, abandon the contract and restart from step 1; if it is not, run send mode with `LO_RESUME_DEPLOY_TX`, with `VINUSWAP_RPC_URL` set to the RPC that is right and `LO_RPC_URL` unset. If the problems show it unpaused or with an order placed, handle it as an incident first: the Deployer EOA pauses it and checks `paused() == true`, and any order follows spec §9.4 steps 2-3. |
   | "sending the nomination", then a hang, an interruption or a failure with no hash | the Deployer EOA's latest nonce and transactions on an explorer | If no nomination shows yet, it is undecided, and send mode is not run again, until one of these holds: the transaction appears (use the next row with its hash); another transaction has used the nonce the run printed and it does not appear; or that nonce is still unused after at least 10 minutes, on an up-to-date explorer and with no pending transaction from the account on the node. In the last two cases it was not sent: run send mode with `LO_RESUME_DEPLOY_TX` set to the deployment's hash. |
   | a nomination hash, then anything else | that transaction on an explorer | If it is still pending or not yet visible, it is undecided: wait until it is mined, or until another transaction from the Deployer EOA uses its nonce (a replacement). If neither has happened after 10 minutes, the Deployer EOA may settle it by sending a zero-value transfer to itself at that same nonce, which the run printed, with a gas price at least 10% higher (nodes usually refuse a smaller increase as underpriced): whichever of the two is mined decides, and a mined self-transfer counts as a different transaction that your team sent. If it succeeded, or a replacement with the same input did, continue with step 4. If it reverted, or a different transaction that your team sent replaced it, run send mode with `LO_RESUME_DEPLOY_TX` set to the deployment's hash. |

   Every failure message names its transaction, when the node returned its hash, and the same next step. A replacement is named with its hash and whether its input was the same.

   **Pending transactions.** A dry run prints the account's `deployerNonce`: `latest` is its next nonce, and a higher `pending` means the node holds a transaction from it that is not mined. Send mode refuses to send while the two differ.

   **An unexplained unpause, order or replacement.** If nobody on the team can explain an unpause, an order placed, or a transaction that replaced the deployment or the nomination, treat the Deployer EOA's key as compromised: after any pause, stop, and do not deploy again until a new Deployer EOA is in the spec and in handover-lib.ts's EXPECTED. A restart from the same key would give whoever holds it the same access again.
2. **Step 4, generate and validate** the Safe file:
   `LO_APPROVED_BYTECODE_HASH=0x... LO_SETTLEMENT=0x... LO_DEPLOY_TX=0x... npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu`
   `LO_APPROVED_BYTECODE_HASH` is the creation bytecode hash the audit (#28) will approve, the same value `deploy.ts` requires. Take it from the audit's report, never from a script's output: a script only shows what your checkout compiles to. Every phase refuses a checkout whose compiled hash differs, and prints the hash as `bytecodeHash`, so a PASS means the chain matches the approved build, not just this checkout.
   It never overwrites a file. If one is already there, validate it; or, if it is superseded, make sure nobody signs it, move or delete it, and generate again.
3. **Step 4, validate again** immediately before the owners sign, and before owner 2 executes:
   the same command with `LO_SAFE_TX=<file>`. An empty `LO_SAFE_TX` is refused. Before owner 2 executes, also do the [freshness check](#freshness-before-owner-2-executes).
   Owner 1 approves only the `safeTxHash` in the file that just passed. The script computes that hash itself from the file's fields, and VinuSafe's own `getTransactionHash` must return the same one. If owner 2's execution then reverts, stop: no other owner approves anything until a new run passes and shows why.
4. **After execution**, run the post-acceptance checks:
   the same command with `LO_PHASE=post-accept`. Then check the acceptance on an independent explorer ([Before step 5](#before-step-5)). Step 5 (unpause) and publishing wait until both pass.

## Outcomes

Each run has two outcomes:

- **PASS** (exit code 0, `ok: true`).
- **STOP** (exit code 1), which prints the reasons and what to do.

Act only on a run that passes. On a STOP, fix and run again only if every reason is one of the fixable kinds that the STOP message names for its phase:

| Phase | Fixable kinds | Otherwise (§9.3 step 4) |
| --- | --- | --- |
| Before acceptance (generate or validate) | a wrong input, a stale file, a failed request, a node that is behind, a step not yet run | do not sign or execute; if the reasons show the contract unpaused or an order placed, the Deployer EOA first pauses it and checks `paused() == true`, and any order follows §9.4 steps 2-3; then abandon this deployment and restart from step 1, unless the key may be compromised (step 1 above) |
| After acceptance (`LO_PHASE=post-accept`) | a wrong input, a failed request, a node that is behind | do not publish or unpause; if it is unpaused, pause it from the account that `owner()` names (the Safe once the acceptance has executed, otherwise still the Deployer EOA) and check `paused() == true`; §9.4 for any order; then abandon |

One kind of reason decides nothing about the deployment: an RPC that contradicts itself or VinuSafe's hash (another transaction's hash, a lookup that returned another transaction or block, a deploy transaction and receipt that disagree on the block, a deploy block that is not the canonical one, a block that changed hash, one hash for two blocks, a latest block that went back). Sign and publish nothing, repeat the run on another RPC (`VINUSWAP_RPC_URL`), and decide from that run. If there is no other RPC, abandon nothing either, until an explorer or #45's own node shows what is right.

A run that ends with an error is a STOP too, with the same rule for its phase. The error message lists any problems found before the error; they still apply. Errors show a node's or library's code and, for a few messages an operator acts on (such as `missing trie node` or `execution reverted`), a fixed label, never the message's own text: it can carry the RPC URL and its key.

The script checks its inputs and the Safe file's schema before its first RPC request, and the RPC's chain id before anything else is read.

## What the checks read

Every check's read goes through [`strict-rpc.ts`](../../../scripts/limit-orders/strict-rpc.ts). A request that gets no answer (a network failure, HTTP 429 or 5xx) is asked again up to four times. An answer is never asked for again.

The reader accepts, and the checks compare:

- **The JSON-RPC answer:** an HTTP 200 response with one JSON-RPC 2.0 object, the request's id, no error and a result.
- **Each result:** the exact format its method defines. A view result must be its canonical ABI encoding.
- **The deployment:** the deploy transaction was sent by the Deployer EOA as a contract creation whose input is the audited creation code and the expected constructor arguments, its receipt shows success and this contract's address, the transaction and receipt agree on the block, and that block is the canonical block at its height.
- **State reads:** `eth_call` and `eth_getCode` run at one snapshot block, named by its hash with `requireCanonical`. That block must have the same hash at the end of the run. When validating a Safe file, the Safe nonce is read again at the latest block last: a latest block below the snapshot, the snapshot height with another hash, or a later height with the snapshot's hash stops the run.
- **Code:** the runtime equals the artifact with the immutables masked, every reference to one immutable holds the same value, and the immutables are the expected router, WVC, factory and deploy block.

No event logs are read: the state carries the safety claim, as the next section shows.

The public chain-207 RPC serves state only about 10 blocks back (blocks come only with transactions). If a run reaches it after that window, it stops with a "missing trie node" error. Run it again.

## Why the state carries safety

In [`LimitOrderSettlement.sol`](../../../contracts/limit-orders/LimitOrderSettlement.sol):

- `nextOrderId` is written only by its initialiser, `= 1` (line 70), and by `nextOrderId++` in `placeOrder` (line 102). It never goes down.
- `fill` and `cancelOrder` revert `UnknownOrder` for an order that does not exist (`_knownOrder`, lines 307-310; `fill` reaches it through `_fillableOrder`, line 314, and before that reverts while paused, `whenNotPaused` at line 152).
- `pause` and `unpause` change only the paused flag (lines 268-275).

So, for a contract created by the verified deploy transaction (the Deployer EOA's successful creation from the audited creation code and constructor arguments, so the audited constructor set the initial state: matching runtime code alone does not prove that), the audited runtime at the address, `owner()`, `pendingOwner()`, `paused() == true` and `nextOrderId() == 1`, all read at one block hash, show that no order was ever placed and that the contract is paused at that block. An order placed leaves `nextOrderId() > 1` (2 after one placement), and an unpause that is not undone leaves `paused() == false`: both stop the run (tested in `handover.spec.ts` and rehearsed in `handover.fork.spec.ts`).

Past pauses, unpauses or ownership changes leave nothing else behind, so event logs are not part of the checks (#77). An unpause followed by a re-pause with no order placed leaves the state clean, and the run passes (rehearsed in `handover.fork.spec.ts`): nothing is at risk, because the contract is paused, holds no order, and the Safe takes ownership next.

Optional extra evidence, not needed for the claim: the same read-only run repeated against a second RPC (below).

## Freshness before owner 2 executes

A node that is behind the chain head, but past the deployment, answers a consistent older state, and the checks cannot tell. Before owner 2 executes, compare the run's snapshot block (`state.block` and its own time, `state.blockTime`, in the output) with the latest block on an independent source, such as a block explorer. The explorer's latest block may be at most 2 minutes later than `state.blockTime`, both as block timestamps, so a quiet chain is not a problem. If it is later than that, run again and compare again. If a second run is still further behind, the node is behind: STOP, and use another RPC.

No pre-accept check can fully close this window: the Deployer EOA owns the contract until acceptance and can act after any check. The post-acceptance run is the deciding check. It reads at the latest block, and `owner() == VinuSafe` with `pendingOwner() == 0` can hold only at or after the acceptance block, so it cannot pass on a state from before acceptance. Nothing is published or unpaused until it passes.

## Before step 5

Take the acceptance transaction hash #45 recorded when owner 2 executed, and the post-acceptance run's snapshot block (`state.block`). On an independent explorer, check that the transaction is in a block at or before that snapshot block, and that its receipt shows `ExecutionSuccess` from VinuSafe and `OwnershipTransferred(Deployer EOA, VinuSafe)` from the settlement. If the explorer is lagging or unavailable, wait or use another independent explorer, with nothing published or unpaused meanwhile. If anything differs, or the acceptance is confirmed absent, STOP: do not publish or unpause, and follow §9.3 step 4's failure path. The comparison shows that the acceptance is in the network's history; it does not attest to the state reads (see below).

This rests on chain 207's finality (spec §2, F14): a block the network has decided is final as long as no more than 1/3 of the validator stake is Byzantine, so the acceptance's block cannot be replaced by a competing history. The explorer comparison catches an RPC that serves a history without the real acceptance (a history the network never decided). It does not check the state reads: an RPC that shows the real acceptance but lies about `paused()` or `nextOrderId()` is the consistently lying RPC described under the trust boundary below.

## Trust boundary

The checks stop on an RPC answer that is erroring or malformed, on a node that is behind the deployment, and on answers that disagree within a run: in every run, a snapshot block whose hash changes before the end and a deploy transaction whose block is not canonical; and when validating a Safe file, between the snapshot and the latest block, a latest block that goes back or that carries the snapshot's hash at another height. A node that is only behind the chain head is covered by the freshness step above. The checks cannot detect an RPC that lies consistently, giving answers that are wrong but agree with each other.

To cover that, repeat the read-only validation against a second, independently run chain-207 RPC with `LO_RPC_URL=<url>`: `safe-acceptance.ts` with `LO_SAFE_TX` set to the same file, and again with `LO_PHASE=post-accept` after execution. Act only if both pass. The output's `rpc` says which RPC a run read. With `LO_RPC_URL` set, generating a file is refused, and so is a URL on the same host as the network's own RPC. The script cannot tell more than that: a proxy in front of the same node, or another name for it, is not a second RPC. Unset it afterwards: it also counts when it comes from `.env`. `deploy.ts` refuses `LO_RPC_URL` in send mode, so its checks read the network its signer sends to. An RPC node that #45 runs itself qualifies as the second RPC.

**Stated limit:** on 2026-12-25, no second public chain-207 RPC served reads. The other endpoints in public chain lists did not answer, required a sign-up, or failed `eth_blockNumber`. Unless #45 runs its own node, a consistently lying RPC is not detected, except one whose history lacks the real acceptance, which the explorer comparison before step 5 catches.
