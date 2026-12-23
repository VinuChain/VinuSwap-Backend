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
the pilot pools and both tier tables in `pilot-constants.ts`.

| Script | Does |
|---|---|
| `survey.ts` | Writes the snapshot: owners, Safes, fee managers, pools, 90 days of swaps. Several minutes. |
| `pilot.ts` | Writes the pilot JSON, simulations and calldata |
| `migration.ts` | Writes the inventory, the batch and `vinusafe/*.json` for the pending actions, with nonces from the live Safe nonce. Refuses to write unless the Safe matches its approved identity and every simulation passes. Another Safe needs `TARGET_SAFE`, `EXPECT_OWNERS` and `EXPECT_THRESHOLD`. |
| `reproduce.ts` | Bytecode reproduction; writes standard-JSON inputs to the gitignored `cache/owner-actions/verification/` |
| `explorer.ts` | Explorer verification status of every contract (HTTP GET only). Exits 1 if an exact reproduction isn't fully verified. |
| `check.ts pilot <on\|off> <A\|B>` \| `check.ts ownership <pre\|progress\|post>` | Pre- and post-action checks against a stated expected state. Exits 1 on failure. |
| `packet.ts` | Renders `PACKET.md` from the files `migration.ts` wrote |
| `audit.ts` | Decodes and simulates every calldata in the JSON files (from the current owner, from the Safe after migration, and from an unrelated address that must be refused), recomputes every Safe file's `safeTxHash` and simulates its `approveHash` + `execTransaction`, checks every address and link in the docs. Writes `audit.json`; exits 1 on failure. |

Run them with `npx ts-node --transpile-only scripts/owner-actions/<script>.ts`, in
the order survey → pilot → migration → packet → audit, because each reads the files the
previous one wrote. Re-run
`survey.ts` and the later scripts immediately before acting: the Safe nonce,
balances and pool state move.
