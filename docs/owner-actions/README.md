# Owner actions (VinuSwap 100x makeover, phase 0)

These are read-only findings and prepared, **unsigned** owner transactions for
VinuSwap on VinuChain (chain 207). Nothing in this folder has been signed, sent
or submitted to an explorer.

| Doc | What |
|---|---|
| [discount-pilot.md](discount-pilot.md) / [.json](discount-pilot.json) | VINU fee-discount pilot on two pools: live fee-manager state, both TieredDiscount tier tables, impact estimate, toggle calldata and post-checks |
| [multisig-migration.md](multisig-migration.md) / [safe-tx-batch.json](safe-tx-batch.json) / [vinusafe/](vinusafe/) | Moving every EOA-owned contract to VinuSafe `0xA529…B93a`: inventory, ordered steps, VinuSafe UI transaction files |
| [verification.md](verification.md) / [verification/](verification/) | Which commit reproduces each deployed runtime, plus standard-JSON inputs |
| [state-snapshot.json](state-snapshot.json), [migration-inventory.json](migration-inventory.json) | Raw survey data behind the docs |

Scripts live in `scripts/owner-actions/`. Each one reads through a provider that
refuses non-read RPC methods.

| Script | Does |
|---|---|
| `survey.ts` | Writes the snapshot: owners, Safes, fee managers, pools, 90 days of swaps. About 5 minutes. |
| `pilot.ts` | Writes the pilot JSON, simulations and calldata |
| `migration.ts` | Writes the inventory, the batch and `vinusafe/*.json`. Set `TARGET_SAFE=` to change the Safe. |
| `reproduce.ts` | Bytecode reproduction and standard-JSON inputs |
| `check.ts pilot` \| `check.ts ownership` | Pre- and post-action checks. Exits 1 on failure. |

Run them with `npx ts-node --transpile-only scripts/owner-actions/<script>.ts`, in
the order survey → pilot → migration, because each reads the snapshot. Re-run
`survey.ts` and the later scripts immediately before acting: the Safe nonce,
balances and pool state move.
