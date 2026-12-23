# Owner actions (VinuSwap 100x makeover, phase 0)

These are read-only findings and prepared, **unsigned** owner transactions for
VinuSwap on VinuChain (chain 207). No transaction in this folder has been signed
or sent. The one outward action taken is source verification on the explorer,
approved by the owner: the seven contracts that reproduce exactly are now fully
verified (see verification.md).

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
| [verification.md](verification.md) / [verification/](verification/) | Which commit reproduces each deployed runtime, the keccak of each standard-JSON input, and explorer verification status |
| [state-snapshot.json](state-snapshot.json), [migration-inventory.json](migration-inventory.json) | Survey data behind the docs (swaps aggregated per pool and `tx.origin`) |
| [audit.json](audit.json) | Every calldata decoded and simulated, every Safe file's nonce and `safeTxHash`, every address and link checked |

Scripts live in `scripts/owner-actions/`. Each one reads through a provider that
refuses non-read RPC methods. Owner-approved values are pinned in code, not
re-derived from the chain: the target Safe's identity in `safe-constants.ts`,
the pilot pools and both tier tables in `pilot-constants.ts`, and the 17-step
migration order, the canary payloads, the nine factory → Controller pairs and
the exact names of the generated Safe files in `plan-constants.ts`.

| Script | Does |
|---|---|
| `survey.ts` | Writes the snapshot: owners, Safes, fee managers, pools, 90 days of swaps. Several minutes. |
| `pilot.ts` | Writes the pilot JSON, simulations, per-tier gas overhead (against a pilot-off baseline, whatever the live state) and calldata. Stops if a pilot pool has no liquidity or a quote reverts; simulates toggles from the OFM's live owner. `PILOT_HOLDER` picks the VINU holder (default: the largest live balance among recent traders). Not needed to stop the pilot. |
| `migration.ts` | Writes the inventory, the batch and `vinusafe/*.json` for the pending actions, with nonces from the live Safe nonce. Detects the canary and later table updates from the Safe's own `ExecutionSuccess` logs. `PILOT_INTENT=start` (default; each ON file needs liquidity and a working quote, and table B, so after the table-A canary it first emits `01b`), `ownership` (only the canary and the EOA steps; no pilot pool needs liquidity) or `stop` (only OFF files for the pools that are on; reads only what OFF needs, and every unrelated problem is a warning). Refuses to write unless the Safe matches its approved identity and every read and simulation passes, and refuses a different Safe or pool selection than the committed packet unless `CONFIRM_SELECTION_CHANGE=yes`; replaces only the files it owns (exact names). Another Safe needs `TARGET_SAFE`, `EXPECT_OWNERS` and `EXPECT_THRESHOLD`. |
| `reproduce.ts` | Bytecode reproduction; writes standard-JSON inputs to the gitignored `cache/owner-actions/verification/` |
| `explorer.ts` | Explorer verification status of every contract (HTTP GET only). Exits 1 if an exact reproduction isn't fully verified. |
| `check.ts pilot <on\|off\|mixed> <A\|B\|any>` \| `check.ts canary` \| `check.ts pools` \| `check.ts ownership <pre\|progress\|post>` | Pre- and post-action checks against a stated expected state (`mixed` reads `PILOT_EXPECT=<pool>:on\|off,...`; `any` leaves the table unpinned and takes the expected fees from the live table; a drained pool expected off skips only the quotes; `PILOT_STOPPING=yes`, which a stop packet prints, makes liquidity and quotes informational for every pool; `pools` checks every current-factory pool, enumerated live, and allows TieredDiscount #2 only on an approved pilot pool). Exits 1 on failure. |
| `packet.ts` | Renders `PACKET.md` from the files `migration.ts` wrote, with the checks for the recorded state and the check to run after each Safe file, in Git Bash and PowerShell form (the PowerShell lines stop at the first failure) and carrying the environment the packet was generated with; per file, the approvals still needed, whether the VinuSafe UI can execute it, and the gas limit to use. Throws instead of rendering a recorded result that is missing |
| `audit.ts` | Decodes every calldata in the JSON files, checks it is the exact action the plan allows on that target, and simulates it (from the current owner, from the Safe after migration, the post-transfer state for pending transfers, and from an unrelated address that must be refused with `Ownable: caller is not the owner`); checks the EOA steps against `MIGRATION_ORDER`; checks the `vinusafe/` files are exactly the generated set, in nonce order, each doing exactly what its name says for the batch's pool selection and `PILOT_INTENT`, with `inputInfo` matching the calldata; recomputes every Safe file's `safeTxHash` on chain and off chain (EIP-712) and simulates its `approveHash` + `execTransaction` (a UI executor must exist; without approvals it must revert `GS025`); checks every address and link in the docs (shortened forms only against pinned sources), and that `PACKET.md` renders no `**FAILED**`. Writes `audit.json`; exits 1 on failure. |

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
`PILOT_INTENT=ownership $R/migration.ts && $R/packet.ts && PILOT_INTENT=ownership $R/audit.ts`
(the canary and the EOA steps, no `survey.ts` or `pilot.ts`), or let the owner
narrow the pilot to the pool that still trades (`PILOT_POOLS=…` below).

For a different Safe or a single pilot pool, prefix every command with
`TARGET_SAFE=… EXPECT_OWNERS=… EXPECT_THRESHOLD=…` and/or `PILOT_POOLS=…`. Add
`CONFIRM_SELECTION_CHANGE=yes` once to `migration.ts`, because it refuses a
selection that differs from the committed packet. From then on, use the
commands the regenerated `PACKET.md` prints, which carry that environment
(quoted and normalized).

**2. Gates before the first signature.** Each must exit 0:

```bash
$R/check.ts ownership pre
$R/check.ts pools
$R/check.ts pilot off A
```

**3. Expected simulation results.** Compare the regenerated `audit.json` and
`PACKET.md` with this table. Stop on any difference other than the values that
move (nonce, hashes, gas, balances).

| Check | Expected | Reference (block 15,711,499) |
|---|---|---|
| `audit.ts` | last line `all checks passed`, exit 0; `audit.json` → `failures` 0 | 0 failures, 25 payloads, 6 Safe files |
| `PACKET.md` | no `**FAILED**` anywhere (`audit.ts` fails on one) | none |
| `migration.ts` warnings | none, except the expected ones below; `safe-tx-batch.json` → `state.env` is the selection you meant | `[]`, `{}` |
| Part 1 targets | the 17 contracts of `plan-constants.ts` `MIGRATION_ORDER`, in that order, from `0x12BD0b15D5010De455DCe7944265Fe1D35a84023`, value 0 | 17 pending |
| Part 1 calldata | `0xf2fde38b000000000000000000000000a529d46d97c9be7b93f44a9a0ca4672c4591b93a` for every step | same |
| Part 1 simulations | per step: (a) the EOA's `eth_call` succeeds; (b) with the owner slot set to the Safe, `owner()` reads the Safe; (c) the Safe passes `onlyOwner`; (d) the EOA and a stranger are refused with `Ownable: caller is not the owner` | all pass; 487,444 gas in total |
| Safe files | see "Files per selection" below; one nonce each from the live Safe nonce, except `01` and `01alt`, which share it | nonces 22, 22, 23, 24, 25, 26 |
| `safeTxHash` | equal to the Safe's `getTransactionHash` and to the off-chain EIP-712 hash | e.g. `01`: `0x9e4fae0b53b653082c5b60dbd9d256cb958406d95c50d72f9d35e452009e4cd9` |
| Signing path | `approveHash` from the owners still needed succeeds; `execTransaction` from an owner who has not approved returns `true` (the VinuSafe UI shows Execute only to such an owner); with every approval zeroed it reverts `GS025`; the inner call from a stranger is refused by `onlyOwner` | all pass |
| Gas limit to use | printed per file in `PACKET.md` | `01` 127,000; `01alt` 109,000; ON 97,000; OFF 76,000 |

Files per selection (`PILOT_INTENT=start`, canary not yet executed):

| Selection | Files |
|---|---|
| both pilot pools (default) | 6: `01`, `01alt` (same nonce), `02`, `03` (ON), `90`, `91` (OFF) |
| `PILOT_POOLS=<one pool>` | 4: `01`, `01alt` (same nonce), `02` (ON), `90` (OFF) |
| `PILOT_INTENT=ownership` | 2: `01`, `01alt` (same nonce) |
| anything already routes through TieredDiscount #2 | 1: `01alt`, with a warning; no ON file |
| after the table-A canary (`01alt`), start | `01b` (table B), then the ON and OFF files |
| `PILOT_INTENT=stop` | one OFF file per pool that is on |

Expected warnings, and only these: `selection changed with CONFIRM_SELECTION_CHANGE=yes`
on the one run that changes the selection (a second run without
`CONFIRM_SELECTION_CHANGE` must print none); `target Safe … is not the
owner-approved VinuSafe` on every run for another Safe the owner approved; and
the TieredDiscount #2 reference warning in the 1-file case above.

**4. Migration.** In [multisig-migration.md](multisig-migration.md) section 4 order:

1. EOA step 1, then `$R/check.ts ownership progress`.
2. The canary in the VinuSafe UI: `01` (table B), or `01alt` (keeps table A).
   Check `ExecutionSuccess` with the file's hash, then `$R/check.ts pilot off B`
   after `01`, or `$R/check.ts pilot off A` after `01alt`.
3. **`$R/check.ts canary` must pass before step 2.**
4. Steps 2–17, with `$R/check.ts ownership progress` after each. After step 2,
   also run `$R/check.ts pools` and the same `pilot off B` (after `01`) or
   `pilot off A` (after `01alt`).
5. `$R/check.ts ownership post`.

**5. Pilot ON** ([#19](https://github.com/VinuChain/VinuSwap-Backend/issues/19)).
Regenerate again with step 1, because the nonces have moved. Run the gates
`ownership post`, `canary`, `pools` and `pilot off B` (or `pilot off A` after
`01alt`). The pilot runs on table B only: after `01alt`, the regenerated packet
starts with `01b` (table B); execute it first and check `pilot off B`. Then
execute the ON files, running the "Check after it executes" command `PACKET.md`
prints for each.

**6. Stop.** Run
`PILOT_INTENT=stop $R/migration.ts && $R/packet.ts && PILOT_INTENT=stop $R/audit.ts`,
skipping `survey.ts` and `pilot.ts`. This works with a drained pool: the stop
packet's checks all carry `PILOT_STOPPING=yes` (routing only; liquidity and
quotes informational). Before the first OFF file, run the pilot check the stop
packet prints (for example `PILOT_STOPPING=yes $R/check.ts pilot on B` with both
pools on); execute the
OFF files with the check after each; then
`PILOT_STOPPING=yes $R/check.ts pilot off any` and `$R/check.ts pools`. To stop
one pool and keep the other running, set `PILOT_POOLS=<that pool>` (with
`CONFIRM_SELECTION_CHANGE=yes` once); `check.ts pools` accepts an approved pilot
pool that is still on.

Never send `renounceOwnership()`, `Controller.transferFactoryOwnership(...)` or
`factory.setOwner(...)`. Never use `0x4bF24314202c196f663e39862455558909FCaC76`,
which has the same owners but a threshold of 1. Never let every Safe owner
approve a transaction: the VinuSafe UI then offers no one Execute.
