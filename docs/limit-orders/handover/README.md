# LimitOrderSettlement handover runbook

How to run the scripts behind spec §9.3 ([`limit-order-settlement.md`](../limit-order-settlement.md)). Deploying is owner ticket #45, after the audit in #28. The full sequence is rehearsed on a chain-207 fork in [`handover.fork.spec.ts`](../../../test/limit-orders/handover.fork.spec.ts).

## Files

- [`accept-ownership.template.json`](accept-ownership.template.json): the Safe transaction for §9.3 step 4. `safe-acceptance.ts` fills it in. Never sign a file that script has not just validated.
- [`LimitOrderSettlement.standard-input.json`](LimitOrderSettlement.standard-input.json): the standard-JSON input for source verification.

## Steps

1. **Steps 1 to 3** (compare, deploy, nominate): `scripts/limit-orders/deploy.ts`. Its header lists the commands. It prints the deploy transaction hash, which every later step needs as `LO_DEPLOY_TX`.
2. **Step 4, generate and validate** the Safe file:
   `LO_SETTLEMENT=0x... LO_DEPLOY_TX=0x... npx hardhat run scripts/limit-orders/safe-acceptance.ts --network vinu`
3. **Step 4, validate again** immediately before the owners sign, and before owner 2 executes:
   the same command with `LO_SAFE_TX=<file>`. An empty `LO_SAFE_TX` is refused.
4. **After execution**, run the post-acceptance checks:
   the same command with `LO_PHASE=post-accept`.

## Outcomes

Each run has two outcomes:

- **PASS** (exit code 0, `ok: true`).
- **STOP** (exit code 1), which prints the reasons and what to do.

Act only on a run that passes. On a STOP, fix and run again only if every reason is one the STOP message names as fixable: a wrong input, a stale file, a failed request, a node that is behind, or a step not yet run. Otherwise follow §9.3 step 4: abandon before acceptance, or pause and abandon after it.

A run that ends with an error is a STOP too. Any problems it found before the error are listed in the error message and still apply.

## What the checks read

Every read goes through [`strict-rpc.ts`](../../../scripts/limit-orders/strict-rpc.ts):

- **The JSON-RPC answer:** an HTTP 200 response with one JSON-RPC 2.0 object, the request's id, no error and a result.
- **Each result:** the exact format its method defines. A view result must be its canonical ABI encoding.
- **State reads:** `eth_call` and `eth_getCode` run at one snapshot block, named by its hash with `requireCanonical`. That block must have the same hash at the end of the run.
- **Logs:** the log scan requires the logs that must exist, because a node answers an empty list for blocks it does not have. These are the constructor's `OwnershipTransferred(0, Deployer EOA)`, then the nomination before acceptance, or the transfer to VinuSafe after it.

The public chain-207 RPC serves state only about 10 blocks back (blocks come only with transactions). If a run reaches it after that window, it stops with a "missing trie node" error. Run it again.

## Trust boundary

The checks stop on an RPC that is lagging, inconsistent, erroring or malformed. They cannot detect an RPC that lies consistently, giving answers that are wrong but agree with each other.

To cover that, repeat every run against a second, independently run chain-207 RPC, with `LO_RPC_URL=<url>`, and act only if both pass. An RPC node that #45 runs itself qualifies.

**Stated limit:** on 2026-12-25, no second public chain-207 RPC served reads. The other endpoints in public chain lists did not answer, required a sign-up, or failed `eth_blockNumber`. Unless #45 runs its own node, a consistently lying RPC is not detected.

## Remaining gap

Before acceptance, the nomination's log shows that the log scan reached the nomination block. If a backend's logs lag, an `Unpaused` event after the nomination could be missed until the post-acceptance run. That run requires the acceptance's own log, so its scan covers the whole window through acceptance (§9.3 step 4).
