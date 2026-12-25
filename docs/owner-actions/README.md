# Owner actions (VinuSwap 100x makeover, phase 0)

These are read-only findings and prepared, **unsigned** owner transactions for
VinuSwap on VinuChain (chain 207). No transaction in this folder has been signed
or sent. The one outward action taken is source verification on the explorer,
approved by the owner: seven contracts are fully verified. Twelve more now reproduce
exactly and haven't been submitted yet (see verification.md).

**Owner decision (2026-12-23): nothing here is signed now.** The ownership
transfer ([#20](https://github.com/VinuChain/VinuSwap-Backend/issues/20)) and the
discount pilot switch ([#19](https://github.com/VinuChain/VinuSwap-Backend/issues/19))
are signed at the very end of the 100x transformation (label `phase-5`, the final stage). The
committed packet is a reference: its simulations go stale as the Safe nonce,
gas price, pool state and owners move. Sign only a packet regenerated and
re-simulated against live state, following the
[Final-phase signing runbook](#final-phase-signing-runbook) below.

| Doc | What |
|---|---|
| **[PACKET.md](PACKET.md)** | **The owner's packet** (reference copy; regenerate it with the runbook before signing): every EOA and Safe transaction with decoded calldata, its simulations from the real sending addresses, nonce and `safeTxHash`, and the exact VinuSafe UI steps |
| [discount-pilot.md](discount-pilot.md) / [.json](discount-pilot.json) | VINU fee-discount pilot on two pools: live fee-manager state, both TieredDiscount tier tables, impact estimate, toggle calldata and post-checks |
| [multisig-migration.md](multisig-migration.md) / [safe-tx-batch.json](safe-tx-batch.json) / [vinusafe/](vinusafe/) | Moving every EOA-owned contract to VinuSafe `0xA529…B93a`: inventory, ordered steps, VinuSafe UI transaction files |
| [verification.md](verification.md) / [verification/](verification/) | Which commit reproduces each deployed runtime, the keccak of each standard-JSON input, explorer verification status, [how to verify a new contract](verification.md#verifying-a-new-contract) and [how to refresh the explorer snapshot](verification.md#refreshing-the-snapshot) |
| [state-snapshot.json](state-snapshot.json), [migration-inventory.json](migration-inventory.json) | Survey data behind the docs (swaps aggregated per pool and `tx.origin`). `state-snapshot.json` (block 15,710,768) predates `survey.ts` ignoring pools with no liquidity when it prices a token: that rule drops only the prices of `0x6BC3…4d00` and `0x9EAF…85BE`, each set by a pool holding 2 wei of WVC with no swaps in the window (TVL under 1e-16 VC), so no figure in these docs changes. The next `survey.ts` run (runbook step 1) rewrites it |
| [audit.json](audit.json) | Every calldata decoded and simulated, every Safe file's nonce and `safeTxHash`, every address and link checked |

Scripts live in `scripts/owner-actions/`. Each one reads through a provider that
refuses non-read RPC methods. Owner-approved values are pinned in code, not
re-derived from the chain: the target Safe's identity in `safe-constants.ts`,
the pilot pools and both tier tables in `pilot-constants.ts`, and the 17-step
migration order, the canary payloads, the nine factory → Controller pairs and
the exact names of the generated Safe files in `plan-constants.ts`, and the
62 pools those factories had created at block 15,718,614 in `known-pools.json`.

| Script | Does |
|---|---|
| `survey.ts` | Writes the snapshot: owners, Safes, fee managers, pools, 90 days of swaps. Several minutes. A pool token without `decimals()` or `balanceOf()` never blocks it: that valuation is null, and a swap paying an unpriced token in is counted as unvalued (`unvaluedSwaps`), not as 0 VC. |
| `pilot.ts` | Writes the pilot JSON (live state: every current-factory pool from the factory's `PoolCreated` logs, and both TieredDiscount tables and tokens read live), simulations, per-tier gas overhead (against a pilot-off baseline, whatever the live state) and calldata. Stops if a pilot pool has no liquidity or a quote reverts; simulates toggles from the OFM's live owner. `PILOT_HOLDER` pins the VINU evidence holder (default: the largest live VINU balance among the survey's traders; if none reaches a tier of table B, the largest among every EOA in VINU's whole `Transfer` history; if no live address does, a fork-funded fallback (a synthetic address given VINU by state override, labelled as diagnostic); a pinned holder that reaches no tier while a live address does stops the run). Not needed to stop the pilot. |
| `migration.ts` | Writes the inventory, the batch and `vinusafe/*.json` for the pending actions, with nonces from the live Safe nonce. Detects the canary and later table updates from the Safe's own `ExecutionSuccess` logs. `PILOT_INTENT=start` (default: the canary, or `01b` after the table-A canary, or the ON files once table B is live, never OFF; each ON file needs liquidity, a working quote and table B live with the VINU token, so switching on always takes its own regeneration after table B is live; it aborts unless TieredDiscount #2's token is VINU; it records `pilot.ts`'s evidence holder, which every printed full-mode check pins with `PILOT_HOLDER`, and warns when that holder is the fork-funded fallback), `ownership` (only the canary and the EOA steps; no pilot pool needs liquidity) or `stop` (only OFF files for the pools that are on, on a separate path that reads only the Safe, the OFM's owner and default and the pilot overrides; it carries the EOA steps over unchanged and warns about everything else). Live, it also aborts on any contract the EOA owns outside the plan (deployer nonces and ownership events after the snapshot). Refuses to write unless the Safe matches its approved identity and every read and simulation passes, and refuses a different Safe or pool selection than the committed packet unless `CONFIRM_SELECTION_CHANGE=yes`; replaces only the files it owns (exact names). Another Safe needs `TARGET_SAFE`, `EXPECT_OWNERS` and `EXPECT_THRESHOLD`. |
| `reproduce.ts` | Bytecode reproduction; writes standard-JSON inputs to the gitignored `cache/owner-actions/verification/` |
| `explorer.ts` | Explorer verification status of every contract (HTTP GET only). Exits 1 if an exact reproduction isn't fully verified. |
| `check.ts pilot <on\|off\|mixed> <A\|B\|any>` \| `check.ts canary` \| `check.ts td2` \| `check.ts pools` \| `check.ts ownership <pre\|progress\|post>` | Pre- and post-action checks against a stated expected state (`mixed` reads `PILOT_EXPECT=<pool>:on\|off,...`; `any` leaves the table unpinned and takes the expected fees from the live table; a drained pool expected off skips only the quotes; `PILOT_ROUTING_ONLY=no` (start packets) or unset is full mode; `PILOT_ROUTING_ONLY=yes`, which stop and ownership packets print, requires only the overrides, the OFM default, the OFM fee of each pool expected off and a named table with the VINU token, and reports the rest; the non-holder's expected fee follows its live balance; `ownership` also fails on any contract the EOA owns outside the plan, found live; with a pool expected on, the holder is chosen as in `pilot.ts` for the checked table, and the check fails if a pinned `PILOT_HOLDER` reaches no tier while a live address does (`PILOT_HOLDER=''` means no pin, and `HOLDER` counts only while `PILOT_HOLDER` is unset); `PILOT_ACTIVATE=<pools>` (the gate and the check before each ON file) requires each pool about to be switched on to have liquidity, a holder that qualifies under table B, and quotes with the pilot switched on by state override that show the discount (the holder gets more out than with the pilot off, at the same block; each account's output follows its expected fee), and `PILOT_ACTIVATE=''`, which every other printed pilot check carries, activates nothing; every pilot check reads all state at one block; `td2` (the check before every `updateInfo` file) requires TieredDiscount #2 to be owned by the target Safe and to hold exactly table A with the VINU token; `pools` checks every pool of the nine pinned factories, enumerated live (the scan must return each factory's pool count, its nonce minus 1, with no pool twice, and every pool of the pinned `known-pools.json` baseline; a Controller offering `createStandardPool` must default to the OFM for the current factory and to `0x0` for a legacy one): a current-factory pool routes through the OFM with override `0x0` (TieredDiscount #2 only on an approved pilot pool, and on none with `PILOT_TD2_UNREFERENCED=yes`, which the gate and the check before a table-B file print; every other printed pools check carries `PILOT_TD2_UNREFERENCED=no`), and a legacy pool never references TieredDiscount #2 or carries an OFM override). Exits 1 on failure. |
| `packet.ts` | Renders `PACKET.md` from the files `migration.ts` wrote, with the checks for the recorded state and the check to run after each Safe file, in Git Bash and PowerShell form (the PowerShell lines stop at the first failure) and carrying the environment the packet was generated with; per file, the approvals still needed, whether the VinuSafe UI can execute it, and the gas limit to use. Throws instead of rendering a recorded result that is missing |
| `audit.ts` | Decodes every calldata in the JSON files, checks it is the exact action the plan allows on that target, and simulates it (from the current owner, from the Safe after migration, the post-transfer state for pending transfers, and from an unrelated address that must be refused with `Ownable: caller is not the owner`); checks the EOA steps against `MIGRATION_ORDER`, each `pending` flag against its owner at generation and its live owner; checks the `vinusafe/` files are exactly the generated set and the set the live state requires (derived from the Safe's canary history, TieredDiscount #2's table and references and the pilot overrides), in nonce order, each doing exactly what its name says for the batch's pool selection and `PILOT_INTENT`, with `inputInfo` matching the calldata; recomputes every Safe file's `safeTxHash` on chain and off chain (EIP-712) and simulates its `approveHash` + `execTransaction` (a UI executor must exist; without approvals it must revert `GS025`); fails an ON or OFF file unless the OFM default is NoDiscount, a table-B file while anything routes through TieredDiscount #2, an ON file without table B live and the VINU token, any `stateAfter` or recorded pilot state (table, pools on, foreign overrides) that differs from the state derived from live reads, and every `updateInfo` file (`01`, `01alt`, `01b`) unless TieredDiscount #2 holds exactly table A with the VINU token; checks every address and link in the docs (shortened forms only against pinned sources; an address with no code, nonce, native or VINU balance fails unless documented as empty), and that `PACKET.md` is exactly what `packet.ts` renders from the audited files and shows no `**FAILED**`; what it shows and prints is reconciled with this run (the Safe's threshold, owners and nonce, verified live; the command environment; each file's recorded signing path and gas; the canary, the ownership counts and the evidence holder), and a start or ownership batch fails on a foreign override. A stop batch gets a scoped audit (its Safe files, which must switch off exactly the selected pools that are on, reading only those pools' overrides and never TieredDiscount #2, and `PACKET.md`). Writes `audit.json`; exits 1 on failure. |

Run them with `npx ts-node --transpile-only scripts/owner-actions/<script>.ts`, in
the order survey → pilot → migration → packet → audit, because each reads the files the
previous one wrote. Re-run
`survey.ts` and the later scripts immediately before acting: the Safe nonce,
balances and pool state move.

## Final-phase signing runbook

Run this at the final phase, on a fresh checkout of `main`, right before each
signing session. It uses read-only calls only; the owner signs. Commands are for
Git Bash; the regenerated `PACKET.md` prints the same commands in PowerShell form,
each line stopping the sequence at the first failure. Stop at the first command
that exits non-zero.

**1. Regenerate the packet against live state.**

```bash
npm ci
R="npx ts-node --transpile-only scripts/owner-actions"
$R/survey.ts && $R/pilot.ts && PILOT_INTENT=start $R/migration.ts && $R/packet.ts && PILOT_INTENT=start $R/audit.ts
```

If a pilot pool has gone dry, `pilot.ts` and `PILOT_INTENT=start` stop, by
design: ON needs a live pool. The ownership transfer never depends on the
pilot pools. Either sign only the migration first, with
`$R/survey.ts && PILOT_INTENT=ownership $R/migration.ts && $R/packet.ts && PILOT_INTENT=ownership $R/audit.ts`
(the canary and the EOA steps; `survey.ts` refreshes the snapshot and
`migration.ts` also finds contracts created or received since it, but
`pilot.ts` is skipped), or let the owner narrow the pilot to the pool that
still trades (`PILOT_POOLS=…` below).

For a different Safe or a single pilot pool, prefix every command with
`TARGET_SAFE=… EXPECT_OWNERS=… EXPECT_THRESHOLD=…` and/or `PILOT_POOLS=…`. Add
`CONFIRM_SELECTION_CHANGE=yes` once to `migration.ts`, because it refuses a
selection that differs from the committed packet. From then on, use the
commands the regenerated `PACKET.md` prints, which carry that environment
(quoted and normalized).

**2. Gates before the first signature.** Each must exit 0:

```bash
$R/check.ts ownership pre
PILOT_TD2_UNREFERENCED=yes $R/check.ts pools
$R/check.ts pilot off A
```

The pools gate is strict while the packet carries a file that sets table B
(`01` or `01b`): nothing may route through TieredDiscount #2, approved pilot
pools included. The packet prints `PILOT_TD2_UNREFERENCED=no` when it carries
none.

For the ownership-only packet, the last gate is the routing-only pilot check
for the recorded state, `PILOT_ROUTING_ONLY=yes $R/check.ts pilot off A` when
no pilot pool is on (`pilot mixed A` or `pilot on A` when an approved pilot pool
is already on TieredDiscount #2; use the exact command the packet prints): it still requires the
overrides, the OFM default, the undiscounted fee of each pool expected off, table A and the
VINU token, but
a drained pool or a reverting quote does not block the migration. The
regenerated `PACKET.md` prints the gates for its intent; use those. It prints
them as a second block, after the regenerate-and-audit chain, and that block's
first command confirms `safe-tx-batch.json` is exactly the batch the packet was
rendered from (it compares the SHA-256 of its JSON): gates copied from any
other packet stop there. Every gate names every variable `check.ts` reads: its
own `TARGET_SAFE` and `PILOT_POOLS` (empty unless the check selects pools or
the packet recorded a selection); every pools check its `PILOT_TD2_UNREFERENCED`
(`yes` or `no`); and every pilot check its own `PILOT_ROUTING_ONLY` (`no` in a
start packet, `yes` otherwise), the pools it checks in `PILOT_POOLS`, `PILOT_ACTIVATE` (empty unless the
check activates pools) and holder (`PILOT_HOLDER`, printed empty when the
packet pins none, with `HOLDER`; ownership and stop packets pin and record no
holder, and their routing-only pilot checks only report the holder they find,
never gate on it). So variables left in the shell from other work cannot change what a gate
checks. The endpoints are pinned in code (`lib.ts`: `https://rpc.vinuchain.org`;
`explorer.ts`: `https://mainnet.vinuexplorer.org/api/v2`), so
`VINUSWAP_RPC_URL`, `EXPLORER_API` or any other shell variable cannot point a
script at another endpoint. The PowerShell blocks stop at the first failure,
including a command that cannot start, and each line clears its own variables
in a `finally`, so a failed line leaves none set. If a Safe owner approved a file after it was
generated, `audit.ts` fails with `approvals changed since generation`:
regenerate with step 1 and confirm the file's nonce and `safeTxHash` are
unchanged (only the approvals and the executor move).

**3. Expected simulation results.** Compare the regenerated `audit.json` and
`PACKET.md` with this table. Stop on any difference other than the values that
move (nonce, hashes, gas, balances).

| Check | Expected | Reference (generated at block 15,722,160; `audit.json` records the block it ran at) |
|---|---|---|
| `audit.ts` | last line `all checks passed`, exit 0; `audit.json` → `failures` 0 | 0 failures, 25 payloads, 2 Safe files |
| `PACKET.md` | exactly what `packet.ts` renders, and no `**FAILED**` anywhere (`audit.ts` fails on either) | identical; none |
| `migration.ts` warnings | none, except the expected ones below; `safe-tx-batch.json` → `state.env` is the selection you meant | `[]`, `{}` |
| Part 1 targets | the 17 contracts of `plan-constants.ts` `MIGRATION_ORDER`, in that order, from `0x12BD0b15D5010De455DCe7944265Fe1D35a84023`, value 0 | 17 pending |
| Part 1 calldata | `0xf2fde38b000000000000000000000000a529d46d97c9be7b93f44a9a0ca4672c4591b93a` for every step (for another Safe: `0xf2fde38b`, then the target from `safe-tx-batch.json` → `targetSafe.address` left-padded to 32 bytes) | same |
| Part 1 simulations | per step: (a) the EOA's `eth_call` succeeds; (b) with the owner slot set to the Safe, `owner()` reads the Safe; (c) the Safe passes `onlyOwner`; (d) the EOA and a stranger are refused with `Ownable: caller is not the owner` | all pass; 487,444 gas in total |
| Safe files | see "Files per state and selection" below; one nonce each from the live Safe nonce, except `01` and `01alt`, which share it | `01`, `01alt`: nonces 22, 22 |
| `safeTxHash` | equal to the Safe's `getTransactionHash` and to the off-chain EIP-712 hash | e.g. `01`: `0x9e4fae0b53b653082c5b60dbd9d256cb958406d95c50d72f9d35e452009e4cd9` |
| Signing path | `approveHash` from the owners still needed succeeds; `execTransaction` from an owner who has not approved returns `true` (the VinuSafe UI shows Execute only to such an owner); with every approval zeroed it reverts `GS025`; the inner call from a stranger is refused by `onlyOwner` | all pass |
| Gas limit to use | printed per file in `PACKET.md` | `01` 127,000; `01alt` 109,000. ON files exist only once table B is live, and OFF files only in a stop packet: each is measured when its packet is generated (an ON file measured 80,128, limit 97,000, in the `a9c33a7` reference) |

Files per state and selection (`PILOT_INTENT=start` unless the row says
otherwise). ON files are generated only while table B is live: a Safe file runs
at a fixed nonce after whatever takes the earlier nonces, so an ON file queued
behind `01` or `01b` would run under table A if `01alt`, or any other
transaction, took that nonce. Switching the pilot on therefore always takes its
own regeneration after table B is live.

| State and selection | Files |
|---|---|
| canary not yet executed (start or `PILOT_INTENT=ownership`, any pool selection) | 2: `01`, `01alt` (same nonce); no ON file yet |
| canary not yet executed, and an approved pilot pool's override already routes through TieredDiscount #2 | `PILOT_INTENT=ownership`: `01alt` only, with a warning; no `01b` and no ON file. A start aborts (see "Blocked table B" below) |
| after `01` (table B live) | the ON files: 2 (`02`, `03`), or 1 with `PILOT_POOLS=<one pool>` |
| after `01alt` (table A) | 1: `01b` (table B); after it executes, regenerate for the ON files |
| `PILOT_INTENT=ownership` after the canary | none |
| after `01alt`, and an approved pilot pool's override routes through TieredDiscount #2 | a start aborts; `PILOT_INTENT=ownership` gives none (see "Blocked table B" below) |
| any state `check.ts pools` refuses (the OFM default, a legacy pool's feeManager or any legacy OFM override, another pool's OFM override, the current Controller's default, a `createStandardPool` Controller's default for a legacy factory, a pinned-baseline pool missing from the scan, a scan that does not match a factory's nonce) | start and ownership generation abort (see "Blocked table B" below) |
| part-way through a start (one pool on) | the remaining ON file |
| `PILOT_INTENT=stop` | one OFF file per selected pool that is on (the only way to get OFF files) |

Expected warnings, and only these: `selection changed with CONFIRM_SELECTION_CHANGE=yes`
on the one run that changes the selection (a second run without
`CONFIRM_SELECTION_CHANGE` must print none); `target Safe … is not the
owner-approved VinuSafe` on every run for another Safe the owner approved; the
TieredDiscount #2 reference warning in the rows above that name it; `no live holder qualifies under table B` when the evidence uses the fork-funded fallback (the ON files are still generated; activating then is [#19](https://github.com/VinuChain/VinuSwap-Backend/issues/19)'s decision); and, in a
stop only, a foreign override on a pilot pool (no OFF file for it), an OFM the
Safe does not own, or an OFM default that is
not NoDiscount. `audit.ts` fails the stop files in the last two cases.

**Blocked table B.** If an approved pilot pool's override already routes
through TieredDiscount #2 before table B is set, table B would change that fee,
so the pilot cannot start. While TieredDiscount #2 holds table A (before the
canary, or after the table-A canary `01alt`), `PILOT_INTENT=start` aborts: the
approved pilot runs only under table B, and table B would change that fee; and
`audit.ts` fails such a start batch too. Use
`PILOT_INTENT=ownership` instead: before the canary it carries only `01alt`
(with the routing-only gates), after it nothing. Switching that pool off is a
separate owner decision: `PILOT_INTENT=stop` works only once the Safe owns the
OverridableFeeManager (EOA step 2, after the canary); before that, the OFM's
owner (the deployer EOA) sends
`setFeeManagerOverride(pool, 0x0000000000000000000000000000000000000000)`
itself; regenerate after it, and
`01b` and the ON files return. Any state `check.ts pools` refuses (a
legacy pool's feeManager on TieredDiscount #2 or any legacy OFM override,
another pool's OFM override, the current Controller's default, a
`createStandardPool` Controller's default for a legacy factory, a pool of the
`known-pools.json` baseline missing from the scan, or a scan that does not
match a factory's nonce) aborts start and
ownership generation, and `audit.ts` fails on it: `migration.ts`, `audit.ts`
and `check.ts pools` share the same rules (`plan-constants.ts` `poolGate`), and
no packet could pass that gate. An OFM default other than NoDiscount (TieredDiscount #2 included) aborts
every start and ownership generation, before or after the canary: every gate
requires NoDiscount, and OFF would fall back to that default. The OFM's owner
must first send `setDefaultFeeManager(0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be)`.

**4. Migration.** In [multisig-migration.md](multisig-migration.md) section 4 order:

Every pilot check below is the exact command the regenerated `PACKET.md`
prints, in the canary file's "Check after it executes" row. An ownership packet
prints it with `PILOT_ROUTING_ONLY=yes`, so a drained pool or a reverting quote
never halts the migration; a start packet prints the full check, pinned to the
evidence holder.

1. EOA step 1, then `$R/check.ts ownership progress`.
2. The canary in the VinuSafe UI: `01` (table B), or `01alt` (keeps table A).
   Right before "Execute", run that file's "Check before it executes" command
   (`check.ts td2`, and for `01` also `PILOT_TD2_UNREFERENCED=yes check.ts
   pools`; stop if it fails). Check `ExecutionSuccess` with the file's hash,
   then run that file's "Check after it executes" command, exactly as the packet
   prints it: `pilot off B` after `01`; after `01alt`, `pilot off A`, or
   `pilot mixed A` / `pilot on A` when an approved pilot pool is already on
   TieredDiscount #2 (the recorded state).
3. Right after the canary executes, run `$R/check.ts canary`. **It must pass before EOA transfer step 2.**
4. Steps 2–17, with `$R/check.ts ownership progress` after each. After step 2,
   also run `PILOT_TD2_UNREFERENCED=no $R/check.ts pools` and the same canary check command again
   (`PACKET.md` Part 1 prints both, with the canary's table).
5. `$R/check.ts ownership post`.

**5. Pilot ON** ([#19](https://github.com/VinuChain/VinuSwap-Backend/issues/19)).
Regenerate again with step 1, because the nonces have moved. Run the gates the
regenerated `PACKET.md` prints (`ownership post`, `canary`, `pools` and the
pilot check). After `01` (table B live) the packet holds the ON files `02` and
`03`. The pilot runs on table B only: after `01alt`, the regenerated packet holds
only `01b` (table B); execute it, check with its "Check after it executes"
command (`pilot off B`), then regenerate once more for the ON files. Execute the
ON files, running the "Check before it executes" command `PACKET.md` prints for
each right before "Execute" (the pool still has liquidity, the holder qualifies,
the quotes with the pilot switched on show the discount), and the "Check after
it executes" command after it. `01b`, like the canary files, carries a check
before it executes: `check.ts td2` (owned by the Safe, table A, the VINU
token), then `PILOT_TD2_UNREFERENCED=yes check.ts pools` (nothing may route
through TieredDiscount #2 when its table changes).

To resume after a session that stopped part-way (for example `02` executed and
`03` not), regenerate with step 1: `migration.ts` reads which pools are on and
emits only the remaining files, from the live nonce. Run the regenerated
packet's own gates (for one pool on, a `pilot mixed` check with
`PILOT_EXPECT`), not the ones above.

**6. Stop.** Run
`PILOT_INTENT=stop $R/migration.ts && $R/packet.ts && PILOT_INTENT=stop $R/audit.ts`,
skipping `survey.ts` and `pilot.ts`. The stop path reads only the Safe, the
OFM's owner and default and the pilot overrides, so nothing unrelated
(inventory, factories, a drained pool, a reverting quote) can block it, and
`audit.ts` audits only its Safe files and `PACKET.md`. Its only gate before the
first OFF file is the pilot check the stop packet prints, with
`PILOT_ROUTING_ONLY=yes` (for example `PILOT_ROUTING_ONLY=yes $R/check.ts pilot on any`
with both pools on); `check.ts ownership` and `check.ts pools` are printed as
informational only. A selected pool with a foreign override (not the pilot's)
gets no OFF file and a warning, and the stop packet's pilot checks leave it out
(their `PILOT_POOLS` names only the pools the stop switches off), so it never
blocks the other pool's OFF. Execute the OFF files with the check after each.
The last OFF file's "Check after it executes" command is the final check: it
carries the stop's `PILOT_POOLS`, so it passes with the other pool left running
or on a foreign override, where an unscoped `pilot off any` would fail.
`$R/check.ts pools` is informational here: it stays red while a foreign
override remains (an approved pilot pool left on is accepted). To
stop one pool and keep the other running, set `PILOT_POOLS=<that pool>` (with
`CONFIRM_SELECTION_CHANGE=yes` once); `check.ts pools` accepts an approved
pilot pool that is still on.

Never send `renounceOwnership()`, `Controller.transferFactoryOwnership(...)` or
`factory.setOwner(...)`. Never use `0x4bF24314202c196f663e39862455558909FCaC76`,
which has the same owners but a threshold of 1. Never let every Safe owner
approve a transaction: the VinuSafe UI then offers no one Execute.
