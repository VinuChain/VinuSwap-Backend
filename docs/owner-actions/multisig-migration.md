# Ownership migration: deployer EOA → VinuSafe

Owner decision: move all contract ownership off the single deployer EOA
`0x12BD0b15D5010De455DCe7944265Fe1D35a84023` onto a Safe multisig, at minimum cost.

All reads were live on `https://rpc.vinuchain.org` (chain 207), starting at block
15,722,160 (2026-12-24 18:14 UTC; survey at 15,710,768, 2026-12-23); later reads
of the same run, including the final Safe nonce check, are at the live head. Data: [`migration-inventory.json`](migration-inventory.json).
Transactions: [`safe-tx-batch.json`](safe-tx-batch.json) and [`vinusafe/`](vinusafe/).
Regenerate with `npx ts-node --transpile-only scripts/owner-actions/migration.ts`
(`PILOT_INTENT=ownership` for only the canary and the EOA steps, which needs no
pilot pool to have liquidity; `PILOT_INTENT=stop` to emit only the pilot's OFF
transactions). It refuses to
write anything unless the target Safe matches the pinned, approved identity in
`scripts/owner-actions/safe-constants.ts` and every read and simulation passes,
and it then replaces only the `vinusafe/` files it owns. `PACKET.md`
(`packet.ts`) renders the result as one packet with the checks for the current
state.
Re-verify at any time with `check.ts ownership pre|progress|post` and `check.ts pools`, and audit every
payload, address and link with `audit.ts`. Nothing here signs or sends anything.

**Every literal Safe address and calldata in this document is for the
recommended Safe `0xA529…B93a`.** If the owner picks another Safe, regenerate
(section 2) and use only the regenerated `safe-tx-batch.json` and `vinusafe/`
files; the inline examples below are then wrong and must not be sent.

## Summary

| Item | Value |
|---|---|
| Safe infrastructure | **Already deployed**: VinuSafe, a Safe v1.4.1 port with chain-specific addresses. No deployment is needed. |
| Recommended owner | **VinuSafe `0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a`**, 2-of-3, already the sole payee of both Controllers |
| Alternative | A fresh 3-of-5 VinuSafe from the existing proxy factory: about 357.5k gas, **≈ 0.0146 VC** |
| Contracts to move | 17 VinuSwap `Ownable` contracts: 5 live, 12 from abandoned generations. Two more EOA-owned contracts belong to other products (VinuNFT Marketplace, VinuEarnFactory) and are flagged below. |
| How | One `transferOwnership(safe)` from the EOA per contract, canary first, with `owner()` verified after each step |
| Cost | 17 × ~28.7k gas = 487,444 gas **≈ 0.020 VC** at 40.98 gwei, from the EOA (balance 30.8 VC). Plus about 0.0047–0.0065 VC per Safe transaction afterwards, depending on the action (section 5). |
| Never | `renounceOwnership()`, `Controller.transferFactoryOwnership(...)`, `factory.setOwner(...)` |

## 1. Safe infrastructure on chain 207

`eth_getCode` returns **empty** at the Safe singleton factory
`0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`, at Arachnid's deterministic deployer
`0x4e59b448…956C`, and at every canonical Safe address, both v1.4.1 (`Safe 0x4167…461a`,
`SafeL2 0x29fc…C762`, `SafeProxyFactory 0x4e1D…ec67`, `MultiSend`, `MultiSendCallOnly`,
`CompatibilityFallbackHandler`, `SignMessageLib`, `CreateCall`, `SimulateTxAccessor`) and
v1.3.0. The full list with code sizes is in `state-snapshot.json` under `safeInfrastructure`.

The `MULTISIG` repo (VinuSafe Contracts, `version 1.4.1`) cannot deploy to the
canonical addresses here, because its `hardhat.config.ts` deploys through the
missing singleton factory. That doesn't matter, because VinuChain already runs
its own non-canonical deployment, recorded in `MULTISIG-P/src/config.json` →
`safeConfig["207"]` and confirmed on chain:

| Component | Address | Runtime size | Note |
|---|---|---|---|
| Safe master copy | `0x4C8E030234284C3A857cFA413b0D793aB8844429` | 23,579 B | `VERSION()` = `1.4.1` |
| SafeProxyFactory | `0xeAa0C090eE953b9F2fb803dd1A98D72cd8cf5Bed` | 3,054 B | first proxy at block 39,690 |
| MultiSend | `0x19D5aede763160EAe01614f8fb71ed77Ea9Dbc99` | 629 B | |
| MultiSendCallOnly | `0x9641920514969CC7F5A26c5419b0Da0809320f74` | 410 B | |
| CompatibilityFallbackHandler | `0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850` | 5,637 B | |
| SignMessageLib | `0x71697fA34Aa51A8E57b6d603b0f4802bcD93cDF6` | 966 B | |
| CreateCall | `0x9B6dC2ecAD218fEEF2DBBdA081120Dce361D2645` | 1,099 B | |
| SimulateTxAccessor | `0xe4E7A239c3Eff81e35cB7f5782D90405F6107b1D` | 850 B | |

The factory's `ProxyCreation` logs show seven Safes, all pointing at that master
copy, with no modules and no guard:

| Safe | Threshold | Nonce | Note |
|---|---|---|---|
| `0xEB24…eD7e` | 2-of-2 | 0 | |
| `0xB645…0Ab8` | 1-of-1 | 0 | |
| `0x62F8…cdcc` | 1-of-1 | 0 | |
| `0xa14e…C2Aa` | 1-of-1 | 0 | |
| `0x5f4a…32E1` | 3-of-3 | 6 | |
| `0x4bF2…aC76` | **1-of-3** | 0 | **Same three owners as `0xA529`, but threshold 1. Do not use it, and do not mistake it for `0xA529`.** |
| **`0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a`** | **2-of-3** | 22 | Sole payee of both Controllers |

## 2. Target Safe

**Recommended: `0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a`.** It needs no
deployment, its signers already operate it (nonce 22), and it already receives
all protocol fees from both Controllers.

| Read | Value |
|---|---|
| `masterCopy()` / storage slot 0 | `0x4C8E030234284C3A857cFA413b0D793aB8844429` |
| `VERSION()` | `1.4.1` |
| `getOwners()` | `0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279`, `0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE`, `0x864bDC3E088dcC201262F0102af61FbdAbB1A511`. All three are EOAs, all have sent transactions, all are funded. |
| `getThreshold()` | 2 |
| `nonce()` | 22 |
| modules / guard | none / `0x0` |
| fallback handler | `0xA5372D1F…F850` (the VinuSafe handler) |
| deployer EOA is an owner? | no |

A trade-off to weigh: one 2-of-3 Safe would then hold both the admin keys and
the fee treasury, so two keys can do everything. **Signer count and threshold are
an owner decision.** The brief's suggested 3-of-5 works either way:

- **Raise this Safe's threshold in place.** As Safe transactions on `0xA529`
  itself, before step 1: `addOwnerWithThreshold(newOwner1, 2)` (2-of-4), have
  `newOwner1` sign one harmless transaction to prove their key works, then
  `addOwnerWithThreshold(newOwner2, 3)` (3-of-5). Raising to 3 first would lock
  in a 3-of-4 before the second new key exists. Each costs one Safe transaction
  (see section 5). The payee address stays the same. Afterwards update
  `APPROVED_SAFE` in `safe-constants.ts` to the new owners and threshold and
  regenerate, because the Safe nonce has moved and `migration.ts` refuses a Safe
  that doesn't match the pinned identity.
- **Or create a fresh Safe** with `createProxyWithNonce(0x4C8E…4429, setup([5 owners], 3, 0x0, 0x, 0xA537…F850, 0x0, 0, 0x0), saltNonce)`
  on `0xeAa0…5Bed`. Measured at 357,510 gas (0.0146 VC) with five placeholder
  owners. Alternatively use VinuSafe UI → "Deploy a new multisig". Then run
  `TARGET_SAFE=<new safe> EXPECT_OWNERS=<o1,o2,o3,o4,o5> EXPECT_THRESHOLD=3 CONFIRM_SELECTION_CHANGE=yes npx ts-node --transpile-only scripts/owner-actions/migration.ts`
  to re-target every file (`CONFIRM_SELECTION_CHANGE=yes` is needed on that
  first run only, because the committed packet targets the VinuSafe); the owner list and threshold must be the ones the
  owner chose, and the run fails if the live Safe differs, has a module, a guard
  or another fallback handler, or is the 1-of-3 lookalike `0x4bF2…aC76`. Run
  `pilot.ts`, `check.ts`, `audit.ts` and `packet.ts` with the same three
  variables. At threshold 3 every Safe file is simulated with two owners'
  `approveHash` and a third owner's `execTransaction`, and `PACKET.md` lists the
  two approvers and the executor and tells two owners to "Sign On-Chain".
  **The two roles then split.** The new Safe becomes the *admin* (owner of every
  contract). The Controllers' *payee*, which receives and withdraws protocol
  fees, stays `0xA529`, because the payee list is fixed at construction:
  `migration-inventory.json` reads `shares(target)` live and records
  `isControllerPayee: false` for a fresh Safe. `collectProtocolFees` stays
  callable by either (owner or payee), but `withdraw` only by `0xA529`'s
  signers.

## 3. Inventory: what the EOA owns or controls

Method: compute the CREATE address for each of the EOA's 332 nonces, read
`eth_getCode` and `owner()` at each, and cross-check against every
`OwnershipTransferred` and `OwnerChanged` log on the chain that names the EOA.
73 contracts exist. **19 have `owner() ==` the EOA.** The logs show no ownership
ever transferred away from the EOA, apart from the 9 factories handed to their
Controllers at deploy time. No log names the EOA as owner of any contract it
didn't create. A contract with custom ownership that emits neither event would
not show up in that cross-check.

### Live VinuSwap: must move (steps 1–5)

| Step | Contract | Address | What owning it controls |
|---|---|---|---|
| 1 (canary) | TieredDiscount #2 | `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3` | Pilot tier table. No pool references it yet, so a mistake here costs nothing. |
| 2 | OverridableFeeManager | `0xA15770c5692646667c195446996e1fE9D210374c` | Fee policy of all 47 current-factory pools (default and per-pool overrides). Needed for the pilot toggles. |
| 3 | TieredDiscount #1 | `0x58818859dD0179498c530f549270F40fEB48579E` | Tier table that applies live to the 6 legacy pools |
| 4 | Controller | `0x47fF80713b1d66DdA47237AB374F3080E2075528` | Owns factory `0xd74d…3EEe` (47 pools): `createPool`, `initialize`, `setFeeProtocol`, `setDefaultFeeManager`/`TickSpacing`, `collectProtocolFees`, `transferFactoryOwnership` |
| 5 | Legacy Controller | `0x4bC45A5db58d4535FaF668F392035407d2a14E76` | Owns legacy factories `0x822F…5939` (5 pools) and `0x9070…54C5` (1 pool), including collection of their uncollected protocol fees (OWNERSHIP.md) |

### Factory ownership: leave as is

Factories are owned by their Controllers, not by the EOA:

- `0xd74d…3EEe`: owned by Controller `0x47fF…5528`.
- `0x822F…5939` and `0x9070…54C5`: both owned by legacy Controller `0x4bC4…4E76`.

Once the Safe owns the Controllers, it controls the factories and every pool
through them. **Do not call `Controller.transferFactoryOwnership`.** It would
detach a factory from its Controller, and the factory's single-step `setOwner`
has no recovery. The legacy Controller doesn't even have that function: its
dispatcher contains no `transferFactoryOwnership` or `setOwner` selector.

### Controller payees

Both Controllers have one payee, `0xA529…B93a`, with 1000/1000 shares. `accounts(1)`
reverts. Payees are fixed at construction and can't be changed. The recommended
target is the payee, so after migration a single Safe both collects
(`collectProtocolFees`, callable by owner or payee) and withdraws.

### Abandoned VinuSwap generations: move too (steps 6–17)

Earlier test and rehearsal deployments (2024-06 to 2024-12) are still owned by
the EOA. Each transfer is one more EOA transaction at about 0.0012 VC and needs
no Safe signatures. They're included because the decision covers *all*
ownership, and some of them still control live objects:

| Step | Address | Contract | Controls |
|---|---|---|---|
| 6 | `0x80eC2B3D1540e821eA39Bfad64E5F085280D73D3` | Controller (nonce 0) | factory `0x28f9…a997`, 0 pools |
| 7 | `0x437623BB855375031eeC8e604613f0C7ee5A3682` | Controller (nonce 4) | factory `0xAe48…3C42`, 5 pools, none with liquidity |
| 8 | `0x0FF7fe919b73001c58Df1366b26678B9FA406E61` | TieredDiscount (nonce 11) | fee manager of factory `0xAe48…3C42`'s 5 pools (none with liquidity) |
| 9 | `0x2534D552942fda31B45845c7Eab7C587999D17b9` | Controller (nonce 32) | factory `0x9252…b5Ae`, 3 pools, **1 with liquidity** (`0xA82d…`, L = 9,400,828, fee manager `0x5Ad5…`) |
| 10 | `0x5Ad5Ee945f9369Dee868E713C209884f662c8773` | TieredDiscount (nonce 39) | fee manager of those pools |
| 11 | `0x71c3698d3F454f24EA85eb6657988C09Abd91A85` | Controller (nonce 65) | factory `0xdF4C…10e5`, 1 pool, no liquidity |
| 12 | `0x43ee0DA720f86E3C65556b97672Fb7269631e8B9` | TieredDiscount (nonce 72) | fee manager of factory `0xdF4C…10e5`'s 1 pool (no liquidity) |
| 13 | `0x92f0b30d68f6D59d72e0Ab9542d252D5B08911E9` | Controller (nonce 231) | factory `0x2bFe…D386`, 0 pools |
| 14 | `0x04F806E320705aAD4F9B3aFb126571C768Ff3edb` | TieredDiscount (nonce 238) | nothing: no pool of the nine factories references it |
| 15 | `0xb35A86BdC32683C07Dd65449D2BdD45736FB5345` | Controller (nonce 240) | factory `0xbACa…975e`, 0 pools |
| 16 | `0xfd1854E205a5C39720320a2C92f75aa0b92A319A` | TieredDiscount (nonce 247) | nothing: no pool of the nine factories references it |
| 17 | `0x122B5f5347aC4456A9E7BdC6610B4d2214f81199` | OverridableFeeManager (nonce 249) | default `0x8D24…71d6` (NoDiscount) |

### EOA-owned, not VinuSwap: not in this batch

| Address | What | Action |
|---|---|---|
| `0xcA396A95E0EB8B6804e25F9db131780a60564047` | **VinuNFT Marketplace** (`VinuNFT-Backend/deployments/vinuchain-207.json`) | Transfer it in the VinuNFT workstream. `transferOwnership(safe)` from the EOA simulates successfully. Its owner is not stored in slot 0, so the Safe-side override check in this repo doesn't apply to it. |
| `0xd6b0fAc41dA0298e1804ea4AF56AE986a37b4cb9` | **VinuEarnFactory** (VinuEarn staking, PancakeSwap SmartChef v1 based): deployer nonce 142, block 1,050,609, 20,654 B. Its dispatcher has `VinuEarn/contracts/VinuEarnFactory.sol`'s `deployTokenPool(...)` (`0x5f957307`) and `deployLpPool(...)` (`0x7f4e2088`) plus the SmartChef pool interface, and all 8 of its transactions are `deployTokenPool` calls from the EOA (2024-06-28 and 2024-08-17, VINU staked for WVC rewards). | Transfer it in the VinuEarn workstream: its owner is the only address that can deploy staking pools. |

## 4. Transfer sequence

Every target is OpenZeppelin 3.4 `Ownable`. `transferOwnership(newOwner)` is one
atomic step and rejects `0x0`, so **no contract is ever ownerless**. The real
risk is a typo'd or wrong owner, because there's no `acceptOwnership` to catch
it. The sequence guards against that.

For every step still owned by the EOA, the inventory records these `eth_call`
checks, and `migration.ts` refuses to write anything unless all pass. All pass
for all 17 steps:

- **(a)** `transferOwnership(target)` from the EOA, today's owner, succeeds
  (with `eth_estimateGas`).
- **(b)** with storage slot 0 (`_owner`) set to the Safe, `owner()` reads the
  Safe, so slot 0 really is the owner slot.
- **(c)** in that state the Safe passes `onlyOwner`.
- **(d)** in that state the EOA is rejected.

Each step's slot 0 was also confirmed to hold the EOA today. `audit.ts`
independently decodes every step's calldata, checks the recipient is the target
Safe, simulates it from the current owner, and checks that an unrelated address
is refused.

**Step 0: before anything.**

1. If you're raising the threshold or creating a fresh Safe, do it now and
   regenerate the files (section 2).
2. Run `check.ts ownership pre`. It reads the target live and fails unless its
   runtime is the 171-byte VinuSafe proxy (keccak `0xaccf…868a`), `masterCopy()`
   is `0x4C8E…4429`, `VERSION()` is `1.4.1`, owners and threshold equal the
   approved ones, there is no module and no guard, the fallback handler is
   `0xA537…F850`, every step's calldata decodes to `transferOwnership(target)`,
   and every contract is still owned by the EOA.
3. Compare the address in `safe-tx-batch.json` with the approved one character by
   character. `0x4bF2…aC76` has the same owners but threshold 1.

**Step 1: canary (TieredDiscount #2).**

1. The EOA sends `eoaTransactions.steps[0]` from `safe-tx-batch.json`: `to`
   TieredDiscount #2 `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3`, data
   `transferOwnership(target)`, where the target is the Safe the regenerated
   `safe-tx-batch.json` names (`targetSafe.address`). For `0xA529…B93a` that
   data is
   `0xf2fde38b000000000000000000000000a529d46d97c9be7b93f44a9a0ca4672c4591b93a`;
   for another Safe it is `0xf2fde38b`, then the target address left-padded
   with zeros to 32 bytes, and `audit.ts` checks every step against it.
2. Verify `owner()` returns the target, and run `check.ts ownership progress`.
3. **The Safe proves control.** In the VinuSafe UI:
   - Connect to the target Safe and check the address the UI shows against the
     approved one. The UI loads any file into whatever Safe is connected; it does
     not compare the file's `safeAddress`.
   - Load `vinusafe/01-canary-td2-updateInfo-tiersB.json` (or
     `01alt-…-tiersA-noop.json` to keep tiers unchanged). The UI must show the
     nonce and the transaction hash listed for that file in
     `safe-tx-batch.json` (`safeTransactions[].nonce` / `.safeTxHash`). If either
     differs, stop and regenerate.
   - Owners who have not approved run "Sign On-Chain" (`approveHash`) one after
     another until threshold − 1 approvals exist (one for the approved 2-of-3
     Safe, two for a 3-of-5; the file's "Approvals at generation" row in
     `PACKET.md` says how many are still needed).
   - Right before "Execute", run the file's "Check before it executes" command
     from `PACKET.md`, and stop if it fails: `check.ts td2` (TieredDiscount #2
     is owned by the Safe and still holds table A with the VINU token, the state
     the file was built from), and for `01` also
     `PILOT_TD2_UNREFERENCED=yes check.ts pools` (nothing routes through
     TieredDiscount #2 when its table changes).
   - Then an owner who has not approved runs "Execute" (the threshold-th
     signature; an owner who already approved sees no Execute button).
4. Verify the execution, not just the absence of an error:
   - the receipt has `ExecutionSuccess(safeTxHash, 0)` from the Safe, with the
     listed `safeTxHash`, and no `ExecutionFailure`;
   - `nonce()` went up by one;
   - the file's "Check after it executes" command from `PACKET.md` passes
     (`pilot off B`, or `pilot off A` after the no-op file; `pilot mixed A` or
     `pilot on A` when an approved pilot pool was already on TieredDiscount #2,
     the `01alt`-only case: run the exact command the packet prints). It reads the whole
     tier table and the VINU token, not just `thresholds(0)`. An ownership
     packet prints it with `PILOT_ROUTING_ONLY=yes`, so a drained pool or a
     reverting quote never halts the migration; a start packet prints the full
     check;
   - `check.ts canary` passes. It recomputes the canary's `safeTxHash` (B and the
     A no-op) for every earlier nonce and finds the Safe's `ExecutionSuccess`
     log for it, so it proves the Safe executed it, even after the A no-op,
     where the table can't show that anything happened. `migration.ts` uses the
     same evidence (one shared function, `plan-constants.ts` `tableUpdates`): it
     drops the canary from regenerated files only then. It also finds every later
     pinned-table update the Safe executed (for example an A restore), and
     refuses to generate ON files if TieredDiscount #2 does not hold the table of
     the last one (someone else changed it). A stop does not read the table's
     history at all (it reads only what OFF needs). If an approved pilot pool's
     override already routes through TieredDiscount #2 before the canary, it
     generates only the table-A no-op, because table B would change that fee;
     any state `check.ts pools` refuses (a legacy pool's feeManager or OFM
     override, another pool's OFM override, the current Controller's default
     other than the OFM (`0x0` included, which disables `createStandardPool`),
     a legacy `createStandardPool` Controller's default other than `0x0`, a pool of the pinned
     `known-pools.json` baseline missing from the scan, or a scan that does not
     match a factory's nonce) aborts generation, because that
     check is a gate of every packet (the three scripts share its rules,
     `plan-constants.ts` `poolGate`). An OFM default other than NoDiscount aborts generation,
     before or after the canary, because every gate requires NoDiscount and OFF
     falls back to that default, so it would not restore the undiscounted fee. After the table-A
     canary, `PILOT_INTENT=start` emits only `01b` (table B), since the approved
     pilot runs under table B; with a pilot pool routing through
     TieredDiscount #2 a start aborts (the approved pilot runs only under
     table B, and table B would change that pool's fee), and `PILOT_INTENT=ownership`
     emits only the `01alt` canary before the canary, with a warning, and after
     it nothing, without one. ON files are generated only
     while table B is live, in their own regeneration: a file runs at a fixed
     nonce after whatever takes the earlier nonces, so an ON file queued behind
     `01` or `01b` would run under table A if `01alt`, or any other
     transaction, took that nonce. `audit.ts` re-checks both live,
     independently of `migration.ts`: a file that sets table B fails while
     anything routes through TieredDiscount #2, and an ON file fails unless
     table B is live with the VINU token.
   - `check.ts ownership` and `migration.ts` also look for contracts the EOA
     owns outside the plan, live: every CREATE address of a deployer nonce
     after the snapshot's, and every `OwnershipTransferred`/`OwnerChanged` to
     the EOA after the snapshot block. Any such contract fails the check and
     aborts generation until it is classified in `plan-constants.ts` `ROLE`.
5. **Stop here if the Safe can't execute.** Only TieredDiscount #2 is affected,
   and the canary leaves every fee unchanged: `01` sets table B only while
   nothing routes through TieredDiscount #2, and `01alt` rewrites table A as it
   is (the only canary generated when an approved pilot pool is already on it).

**Steps 2–5: live contracts, in this order.** Do not start step 2 until
`check.ts canary` passes.

For each step, the EOA sends the same `transferOwnership(target)` data as step 1
(the target Safe of the regenerated packet) to the contract, then verifies that
`owner()` returns that Safe:

| Step | Contract | After this step |
|---|---|---|
| 2 | OFM `0xA157…374c` | The Safe can run the pilot toggles. Run the pilot check `PACKET.md` Part 1 prints for this point, the canary's "Check after it executes" (`pilot off B` or `off A`; `pilot mixed A` or `on A` in the `01alt`-only case, where an approved pilot pool was already on TieredDiscount #2; with `PILOT_ROUTING_ONLY=yes` in an ownership packet): default still NoDiscount, and each pilot override as recorded for that file. Then `PILOT_TD2_UNREFERENCED=no check.ts pools` (Part 1 prints both): every pool of the nine pinned factories, enumerated live and including the pinned baseline; the current-factory pools route through the OFM with override `0x0`, except an approved pilot pool already on TieredDiscount #2, and no legacy pool references TieredDiscount #2 or carries an OFM override. |
| 3 | TieredDiscount #1 `0x5881…579E` | |
| 4 | Controller `0x47fF…5528` | Also verify factory `0xd74d…3EEe` `owner()` is still the Controller. |
| 5 | Legacy Controller `0x4bC4…4E76` | Also verify both legacy factories are still owned by it. |

**Steps 6–17: abandoned generations.** The same EOA transaction for each address
in the table above. They're independent of each other and of steps 1–5.

**Afterwards.**

1. `check.ts ownership post` must pass: the steps are exactly the 17 contracts
   of `plan-constants.ts` in plan order, each sent from the EOA with value 0,
   every one `SAFE`, the Safe still the approved identity, and all nine
   factories (three surveyed, six abandoned generations) still owned by their
   Controllers. Between steps, `check.ts ownership progress` checks the same and
   that the steps ran in order (all `SAFE`, then all `EOA`).
2. The EOA now owns nothing in VinuSwap.
3. Retire `VINUSWAP_OWNER_PRIVATE_KEY` from all automation:
   `scripts/main_scripts/*` assert that the signer is `owner()` and will refuse.
4. Update `docs/OWNERSHIP.md`, which still describes single-key custody, and
   `docs/deployments/vinuchain-207.json`.

The exact unsigned transactions (`from`, `to`, `data`, value 0, gas estimate) are
in `safe-tx-batch.json` under `eoaTransactions.steps`. Send them with whatever
tool the key holder normally uses.

## 5. What becomes a Safe transaction afterwards

| Action | Contract.function | File |
|---|---|---|
| Pilot tiers | `TieredDiscount#2.updateInfo` | `vinusafe/01-…json`, `01alt-…json`; `01b-td2-updateInfo-tiersB.json` after the table-A canary |
| Pilot ON | `OFM.setFeeManagerOverride(pool, 0xE86F…65E3)` | generated only while table B is live, one per selected pool still off; with both pools selected, `vinusafe/02-pilot-on-b5a8f3.json` and `03-pilot-on-517470.json` (the number follows the pool's place in the selection: VINU/WVC alone gives `02-pilot-on-517470.json`; use the regenerated names) |
| Pilot OFF | `OFM.setFeeManagerOverride(pool, 0x0)` | generated only by `PILOT_INTENT=stop`, one per selected pool that is on; with both pools selected, `vinusafe/90-pilot-off-b5a8f3.json` and `91-pilot-off-517470.json` (VINU/WVC alone gives `90-pilot-off-517470.json`; use the regenerated names) |
| Emergency fee-manager swap | `OFM.setDefaultFeeManager` for pools without an override; per-pool `setFeeManagerOverride` for pools with one (an override always wins over the default) | build in the UI (OWNERSHIP.md runbook) |
| Legacy tier tuning (changes legacy-pool fees immediately) | `TieredDiscount#1.updateInfo` | not in the UI's builder: it passes each typed input straight to `encodeFunctionData` (MULTISIG-P `TransactionBuilder.js:42`), so `updateInfo`'s two array arguments fail with `expected array value`. Write the file outside the UI the way `migration.ts` writes `vinusafe/01-…json` (calldata, `inputInfo` with each array as a JSON string, an explicit nonce), decode it and `eth_call` it from the Safe, then load it in the UI |
| New pools with custom params, `initialize`, `setFeeProtocol`, `setDefault*` | Controller | build in the UI. Permissionless `createStandardPool` keeps working with no signatures. |
| Protocol-fee collection | `Controller.collectProtocolFees` / legacy Controller, then `withdraw` | build in the UI. The Safe is owner and payee. |

Each Safe transaction costs one `approveHash` plus one `execTransaction`.
`approveHash` used 52.8k gas on each of this Safe's 31 past approvals
(`migration-inventory.json` → `safeTransactionGasFromHistory`). The
`execTransaction` cost depends on the action: `migration.ts` finds, per file,
the smallest gas limit, to the gas, at which the simulated execution still
succeeds (`safe-tx-batch.json` → `simulated.approveAndExecute.execTransaction`,
shown in `PACKET.md`). It measures at the Safe's live nonce with no nonce
override: an overridden slot is priced as already written (EIP-2200), which
made the earlier figures about 2,800 gas too low for files after the first.
Measured in the migration run starting at block 15,722,160: 105,200 for the table-B canary and 90,800 for the
A no-op; `PACKET.md` prints a "gas limit to use" per file, the minimum plus 20%:
127,000 and 109,000. ON files are generated only once table B is live and are
measured then; the `a9c33a7` reference (which still carried them) measured
80,128 for each pilot ON, limit 97,000. OFF files are
generated only by a stop, while their pool is on, so their simulation prices
the real slot clear. Round 5 measured an OFF while its pool was off at 60,142
gas, a no-op write that is 2,800 below a real clear, which suggests about 62,900
and a limit near 76,000 at stop time; the stop packet prints the measured
value.
With `safeTxGas` 0, a limit below the measured minimum fails: depending on
where the gas runs out, the inner call fails and the Safe reverts with `GS013`,
`execTransaction` reverts another way, or the transaction runs out of gas. The
20% margin above the minimum covers state that changes between generation and
execution, so set at least the limit to use.
This Safe's 22 past executions used 60.6k (median) to 85.6k, an observation
only, not a bound. At 40.98 gwei a pilot ON costs about 0.0054 VC, an OFF about 0.0047 VC and
the canary about 0.0065 VC.

## 6. Batch format: VinuSafe UI, not Safe Transaction Builder

The canonical Safe contracts aren't deployed on chain 207, so Safe{Wallet} and its
Transaction Builder app can't be used there. VinuChain signers use the VinuSafe
UI (`MULTISIG-P`, protocol-kit 1.3.0 with `contractNetworks = safeConfig`). Its
"Load a transaction file" accepts one JSON object per file:

```json
{ "to", "value": "0", "inputInfo": [{ "name", "type", "value" }], "functionName", "data",
  "name", "type": "contract", "safeAddress", "version": 1, "nonce" }
```

These are the fields `TransactionBuilder.js` exports and `TransactionManager.js`
imports. Import rejects `version < 1`. `ExecuteTransaction.js` builds
`safe.createTransaction({ to, value, data, nonce })` with operation CALL. protocol-kit 1.3.0
falls back to `nonce: tx.nonce ?? await safeContract.getNonce()`. Signing
happens **on chain** through `approveHash` by threshold − 1 owners, and the last
owner executes.

So:

- **`vinusafe/*.json`**: one loadable file per Safe transaction.
- **`safe-tx-batch.json`**: the ordered index. It holds the EOA steps; for each
  Safe file, a reference (path and `fileKeccak`, the keccak of the file's compact
  JSON) with its `to`, `data`, `functionName`, nonce, `safeTxHash`, the state the
  pilot is in after it, and its simulation results; the state at generation
  (ownership, canary evidence, tier table, which pools are on); the actions
  already done; and the "never send" list. The `vinusafe/` files themselves are
  the source; `audit.ts` checks each against its entry.
  This file isn't loadable itself: the UI has no multi-transaction import, so
  MultiSend batching isn't used.
- **What the UI shows.** `ExecuteTransaction.js` displays `Nonce:`, `Hash:` (the
  `safeTxHash` it computed) and "Arguments". The arguments come from the file's
  `inputInfo`, not from decoding `data`; `audit.ts` checks that every file's
  `inputInfo` and `functionName` match its decoded `data` exactly.
- **Nonces.** Every file carries an explicit nonce. `migration.ts` reads the
  Safe's nonce live and numbers only the actions still pending, in order: the
  canary (`01` and `01alt` share one nonce; execute only one of them; left out
  once the Safe's `ExecutionSuccess` for it is on chain), then `01b` (table B)
  if the Safe chose `01alt`, then each pilot ON
  whose override isn't set yet; never an OFF file. Only `PILOT_INTENT=stop`
  emits OFF files, one for each pool that is on, starting at the live
  nonce, so a regeneration mid-shutdown never schedules switching a pool back
  on. After the last OFF executes, the final check is that file's printed
  "Check after it executes" command, scoped to the pools the stop switched off
  (README, runbook step 6); `check.ts pools` is informational there. Actions already in effect are left out and listed under `alreadyDone`. So a regenerated set never
  has a gap, and `PILOT_POOLS=<one pool>` produces a gap-free set for that pool
  alone. A file whose nonce is above the Safe's current one can't execute until
  that nonce is reached. The UI checks only the nonce: it shows "Safe nonce is
  higher than transaction nonce" for a file whose nonce is already used (but
  never for a file with nonce 0, or while the Safe's nonce is 0:
  `ExecuteTransaction.js:129` tests both for truthiness, so compare the Safe's
  live `nonce()` with the file's nonce yourself), but if
  a transaction outside the packet takes an earlier nonce, the next file simply
  becomes current, and its hash stays valid even if that transaction changed
  what the file assumed (for example the tier table). So after each execution,
  confirm the receipt carries `ExecutionSuccess` with the expected file's
  `safeTxHash` and that its "Check after it executes" passes; after any Safe
  transaction that is not in the packet, regenerate before signing anything
  else. **Regenerate right before each signing session**, and in
  particular right before stopping the pilot, so the OFF files carry the then
  current nonces. Because each file has its own nonce, both OFF files can be
  signed in the same session without one invalidating the other.
