# Owner actions (VinuSwap 100x makeover, phase 0)

These are read-only findings and prepared, **unsigned** owner transactions for
VinuSwap on VinuChain (chain 207). No transaction in this folder has been signed
or sent. The one outward action taken is source verification on the explorer,
approved by the owner: the seven contracts that reproduce exactly are now fully
verified (see verification.md).

| Doc | What |
|---|---|
| **[PACKET.md](PACKET.md)** | **The owner's ready-to-sign packet**: every EOA and Safe transaction with decoded calldata, its simulations from the real sending addresses, nonce and `safeTxHash`, and the exact VinuSafe UI steps |
| [discount-pilot.md](discount-pilot.md) / [.json](discount-pilot.json) | VINU fee-discount pilot on two pools: live fee-manager state, both TieredDiscount tier tables, impact estimate, toggle calldata and post-checks |
| [multisig-migration.md](multisig-migration.md) / [safe-tx-batch.json](safe-tx-batch.json) / [vinusafe/](vinusafe/) | Moving every EOA-owned contract to VinuSafe `0xA529…B93a`: inventory, ordered steps, VinuSafe UI transaction files |
| [verification.md](verification.md) / [verification/](verification/) | Which commit reproduces each deployed runtime, the keccak of each standard-JSON input, and explorer verification status |
| [state-snapshot.json](state-snapshot.json), [migration-inventory.json](migration-inventory.json) | Survey data behind the docs (swaps aggregated per pool and `tx.origin`) |
| [audit.json](audit.json) | Every calldata decoded and simulated, every Safe file's nonce and `safeTxHash`, every address and link checked |

Scripts live in `scripts/owner-actions/`. Each one reads through a provider that
refuses non-read RPC methods. Owner-approved values are pinned in code, not
re-derived from the chain: the target Safe's identity in `safe-constants.ts`,
the pilot pools and both tier tables in `pilot-constants.ts`, and the 17-step
migration order and the canary payloads in `plan-constants.ts`.

| Script | Does |
|---|---|
| `survey.ts` | Writes the snapshot: owners, Safes, fee managers, pools, 90 days of swaps. Several minutes. |
| `pilot.ts` | Writes the pilot JSON, simulations, per-tier gas overhead and calldata. Stops if a pilot pool has no liquidity or a quote reverts; simulates toggles from the OFM's live owner. `PILOT_HOLDER` picks the VINU holder (default: the largest live balance among recent traders). |
| `migration.ts` | Writes the inventory, the batch and `vinusafe/*.json` for the pending actions, with nonces from the live Safe nonce. Detects the canary from the Safe's own `ExecutionSuccess` log. `PILOT_INTENT=start` (default) or `stop` (only OFF files for the pools that are on). Refuses to write unless the Safe matches its approved identity and every read and simulation passes; replaces only the files it owns. Another Safe needs `TARGET_SAFE`, `EXPECT_OWNERS` and `EXPECT_THRESHOLD`. |
| `reproduce.ts` | Bytecode reproduction; writes standard-JSON inputs to the gitignored `cache/owner-actions/verification/` |
| `explorer.ts` | Explorer verification status of every contract (HTTP GET only). Exits 1 if an exact reproduction isn't fully verified. |
| `check.ts pilot <on\|off\|mixed> <A\|B>` \| `check.ts canary` \| `check.ts ownership <pre\|progress\|post>` | Pre- and post-action checks against a stated expected state (`mixed` reads `PILOT_EXPECT=<pool>:on\|off,...`). Exits 1 on failure. |
| `packet.ts` | Renders `PACKET.md` from the files `migration.ts` wrote, with the checks for the recorded state and the check to run after each Safe file |
| `audit.ts` | Decodes every calldata in the JSON files, checks it is the exact action the plan allows on that target, and simulates it (from the current owner, from the Safe after migration, the post-transfer state for pending transfers, and from an unrelated address that must revert); recomputes every Safe file's `safeTxHash` on chain and off chain (EIP-712) and simulates its `approveHash` + `execTransaction`; checks every address and link in the docs. Writes `audit.json`; exits 1 on failure. |

Run them with `npx ts-node --transpile-only scripts/owner-actions/<script>.ts`, in
the order survey → pilot → migration → packet → audit, because each reads the files the
previous one wrote. Re-run
`survey.ts` and the later scripts immediately before acting: the Safe nonce,
balances and pool state move.
